import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { defaultConfig, presetPolicy } from "../shared/config";
import { ActivityLog } from "./activity";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import type { EvidenceBinding, EvidenceController, EvidenceRead } from "./evidence-session";
import contribute, { contributeWithEvidence } from "../index.server";
import { createRuntime } from "./runtime";

vi.mock("./runtime", () => ({ createRuntime: vi.fn(), nodeFetch: vi.fn() }));

const caller = { owner: "owner", workspace: "workspace" };
const input = { run: "sample", epoch: 1 };
const pin = { repo: "example/project", number: 7, head: "a".repeat(40), base: "b".repeat(40) };
const source = { id: "fixture", appId: "1", installationId: "2", owners: ["example"], default: true, organization: "", label: "" };
const session = { agentId: caller.owner, workspaceId: caller.workspace, purpose: "interactive", env: {}, tools: [] };
const ctx = { signal: new AbortController().signal, agent: { id: caller.owner, workspaceId: caller.workspace } };

function fixture() {
  const grant: EvidenceBinding = {
    ...input, ...caller, project: "project", generation: "one", worker: "reviewer", attempt: 1, step: "review",
    policy: "policy", grant: "grant", gates: "gates", watches: "watches", assignment: "assignment", pins: [pin],
    authorized: true, held: false, revoked: false, expires: Date.now() + 60000,
    app: createHash("sha256").update(JSON.stringify([source.id, source.appId, source.installationId])).digest("hex"),
  };
  const cli = vi.fn((): never => { throw Error("No fallback"); });
  const apps = [structuredClone(source)];
  const control = { available: true, afterToken: () => {}, beforeCommit: () => {}, denied: false };
  const fetch = vi.fn(async (url: string) => ({
    status: control.denied ? 403 : 200, headers: { get: () => null },
    text: async () => JSON.stringify({
      number: pin.number, state: "open", merged_at: null, draft: false, user: { login: "author" }, body: "",
      head: { sha: pin.head, ref: "topic" }, base: { sha: pin.base, ref: "main", repo: { full_name: new URL(url).pathname.split("/").slice(2, 4).join("/") } }, mergeable: true,
    }),
  }));
  const config = { ...defaultConfig(), allowedOwners: ["example"], activeSource: "app" as const, policy: presetPolicy("read_only") };
  const proxy = new GithubProxy({
    config: () => config, cache: new ResponseCache(null), tracker: new RateLimitTracker(), activity: new ActivityLog(),
    gh: { id: "gh", configured: cli, token: cli, invalidate: cli },
    apps: { list: () => apps, source: () => ({ id: "app", configured: () => control.available, invalidate: cli,
      token: async () => { await Promise.resolve(); control.afterToken(); return "fixture"; } }) }, fetch,
  });
  const dispose = vi.fn();
  const hooks = new Map<string, Function>();
  const server = {
    addHook: (name: string, handler: Function) => {
      if (hooks.has(name)) throw Error("duplicate hook");
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle: vi.fn(),
  };
  const runtime = { proxy, dispose, publisher: {}, lifetime: new AbortController(), store: { get: () => config }, ensureHelper: vi.fn(), capturePaseo: vi.fn(),
    webhooks: { apply: vi.fn() }, clientApi: { apply: vi.fn() } };
  vi.mocked(createRuntime).mockReturnValue(runtime as never);
  const commit = vi.fn(() => "verified");
  const hold = vi.fn();
  const attempt = {
    current: () => grant, hold,
    prepare: async (read: EvidenceRead) => {
      const row = await read({ ...pin, view: "identity" }, () => {});
      expect(JSON.parse(row).complete).toBe(true);
      control.beforeCommit();
      return commit;
    },
  };
  const controller: EvidenceController = { attached: () => true, begin: () => attempt };
  async function get(request = session) {
    const next = await hooks.get("agent.open.before")!({ request });
    return next?.tools.filter((t: { name: string }) => t.name === "github_pr_evidence") ?? [];
  }
  const install = () => contributeWithEvidence(server as never, controller);
  return { config, apps, hooks, install, server, dispose, cli, control, fetch, commit, hold, controller, attempt, grant, get };
}

describe("optional evidence controller", () => {
  it.each([false, true])("retains the publisher exactly once with controller=%s", async enabled => {
    const f = fixture();
    const unload = enabled ? f.install() : contribute(f.server as never);
    const opened = await f.hooks.get("agent.open.before")!({ request: session });
    const names = opened.tools.map((tool: { name: string }) => tool.name);
    expect(names.filter((name: string) => name === "github_publish_commit")).toHaveLength(1);
    expect(names.filter((name: string) => name === "github_pr_evidence")).toHaveLength(enabled ? 1 : 0);
    unload();
    expect(f.hooks.size).toBe(0);
    expect(f.dispose).toHaveBeenCalledTimes(1);
  });

  it("is off on the default entry, even with caller metadata", async () => {
    const f = fixture();
    const unload = contribute(f.server as never);
    expect(typeof unload).toBe("function");
    expect(await f.get(Object.assign({}, session, { metadata: { controller: true } }))).toEqual([]);
    unload();
    expect(f.hooks.size).toBe(0);
    expect(f.dispose).toHaveBeenCalledOnce();
  });
  it("uses the owner proxy, detaches synchronously and rejects stale attachments", async () => {
    const f = fixture();
    for (let i = 0; i < 2; i++) {
      const unload = f.install();
      expect(typeof unload).toBe("function");
      const [tool] = await f.get();
      expect(await f.get({ ...session, tools: [tool] as never })).toHaveLength(1);
      expect(await tool.execute(input, ctx)).toEqual({ text: "verified" });
      unload(); unload();
      expect(f.hooks.size).toBe(0);
      expect((await tool.execute(input, ctx)).isError).toBe(true);
    }
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.commit).toHaveBeenCalledTimes(2);
    expect(f.dispose).toHaveBeenCalledTimes(2);
    expect(f.cli).not.toHaveBeenCalled();
  });
  it.each(["owner", "worker", "workspace", "generation", "grant", "policy", "gates", "watches", "assignment",
    "app", "attempt", "step", "epoch", "project", "run", "held", "revoked", "authorized", "expires", "pins"])
  ("checks %s again after a wait", async key => {
    const f = fixture();
    f.install();
    const [tool] = await f.get();
    f.control.afterToken = () => { Object.assign(f.grant, { [key]: undefined }); };
    expect((await tool.execute(input, ctx)).isError).toBe(true);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.cli).not.toHaveBeenCalled();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.hold).toHaveBeenCalledOnce();
  });
  it.each(["expiry", "held", "unload", "assignment", "denial"])("stops before commit on %s", async key => {
    const f = fixture();
    const unload = f.install();
    const [tool] = await f.get();
    f.control.denied = key === "denial";
    f.control.beforeCommit = () => {
      if (key === "unload") unload();
      else Object.assign(f.grant, key === "expiry" ? { expires: 1 } : key === "held" ? { held: true } : { assignment: "changed" });
    };
    expect((await tool.execute(input, ctx)).isError).toBe(true);
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.hold).toHaveBeenCalledOnce();
    expect(f.cli).not.toHaveBeenCalled();
  });
  it.each(["unchanged", "unrelated", "owner", "policy", "source", "removed", "remapped", "unavailable", "first repo"])
  ("rechecks Proxy access after the final response with the host still authorized (%s)", async change => {
    const f = fixture();
    const multi = ["first repo", "unrelated"].includes(change);
    if (multi) f.grant.pins.push({ ...pin, repo: "example/other" });
    const before = structuredClone(f.grant);
    f.attempt.prepare = async read => {
      for (const target of f.grant.pins) await read({ ...target, view: "identity" }, () => {});
      await Promise.resolve();
      if (change === "owner") f.config.allowedOwners = [];
      if (change === "policy") f.config.policy.defaultAllow = [];
      if (change === "source") Object.assign(f.config, { activeSource: "gh" });
      if (change === "removed") f.apps.pop();
      if (change === "remapped") f.apps[0]!.installationId = "9";
      if (change === "unavailable") f.control.available = false;
      if (multi) f.config.policy.rules.push({ id: "change", repos: [change === "first repo" ? pin.repo : "example/unrelated"],
        actions: ["read"], effect: "deny", reason: "" });
      return f.commit;
    };
    f.install();
    const [tool] = await f.get();
    const result = await tool.execute(input, ctx);
    const valid = ["unchanged", "unrelated"].includes(change);
    expect(f.grant).toEqual(before);
    expect(f.fetch).toHaveBeenCalledTimes(multi ? 2 : 1);
    expect(f.cli).not.toHaveBeenCalled();
    expect(f.commit).toHaveBeenCalledTimes(valid ? 1 : 0);
    expect(f.hold).toHaveBeenCalledTimes(valid ? 0 : 1);
    expect(!result.isError).toBe(valid);
  });
  it("rejects foreign callers and pins and cannot turn a refusal into a successful commit", async () => {
    const f = fixture();
    f.install();
    const [tool] = await f.get();
    expect((await tool.execute(input, { ...ctx, agent: { ...ctx.agent, id: "other" } })).isError).toBe(true);
    f.attempt.prepare = async read => {
      for (const number of [8, 7]) await read({ ...pin, number, view: "identity" }, () => {}).catch(() => undefined);
      return f.commit;
    };
    expect((await tool.execute(input, ctx)).isError).toBe(true);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.hold).toHaveBeenCalledOnce();
    expect(f.cli).not.toHaveBeenCalled();
  });
});
