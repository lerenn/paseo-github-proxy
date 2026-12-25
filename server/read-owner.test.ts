import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createProxy, type ProxyOwner, type ReadInput, type ReadPort, type ReadScope } from "../index.server";
import { defaultConfig, presetPolicy } from "../shared/config";
import { ActivityLog } from "./activity";
import type { FetchFn } from "./auth";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { createRuntime } from "./runtime";
import { MAX_CHARS } from "./toolkit";

vi.mock("./runtime", () => ({ createRuntime: vi.fn(), nodeFetch: vi.fn() }));

const input: ReadInput = { kind: "rest", method: "GET", path: "/repos/example/widgets/pulls/7", params: {} };
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const id = "a".repeat(32);
const request = hash(JSON.stringify(input));

function setup() {
  const scope: ReadScope = {
    caller: "reader",
    generation: "one",
    appId: "10",
    installationId: "20",
    expires: Date.now() + 60_000,
  };
  const binding = { scope, id, tool: "github_api" as const, request };
  let port!: ReadPort;
  const remove = vi.fn();
  const owner = {
    committed: vi.fn(() => binding),
    current: vi.fn(() => true),
    witness: vi.fn(() => true),
    refuse: vi.fn(),
    bind: vi.fn((value: ReadPort) => {
      port = value;
      return remove;
    }),
  } satisfies ProxyOwner;
  const body = Buffer.from(JSON.stringify({ value: "π".repeat(MAX_CHARS + 1) }));
  const headers = new Headers({ "content-type": "application/json", "content-length": String(body.length) });
  const control = { body, status: 200, original: true, afterFirst: () => {}, afterToken: () => {} };
  const text = vi.fn(async () => {
    throw Error("Unexpected text conversion");
  });
  const fetch = vi.fn<FetchFn>(async () => ({
    status: control.status,
    headers,
    text,
    originalBytes: () => (control.original ? chunks() : null),
  }));
  async function* chunks() {
    // Split a multibyte character to exercise byte measurement before decoding.
    yield control.body.subarray(0, 11);
    control.afterFirst();
    if (control.body.length > 11) yield control.body.subarray(11);
  }
  const cli = vi.fn((): never => {
    throw Error("Unexpected fallback");
  });
  const entry = {
    id: "example",
    appId: scope.appId,
    installationId: scope.installationId,
    owners: ["example"],
    default: true,
    organization: "",
    label: "",
  };
  const token = vi.fn(async () => {
    control.afterToken();
    return "unused";
  });
  const source = { id: "app" as const, configured: () => true, invalidate: cli, token };
  const apps = { list: () => [entry], source: () => source };
  const config = {
    ...defaultConfig(),
    allowedOwners: ["example"],
    activeSource: "app" as const,
    policy: presetPolicy("read_only"),
    fallbackOnRateLimit: true,
  };
  const cache = new ResponseCache(null);
  const activity = new ActivityLog();
  const proxy = new GithubProxy({
    config: () => config,
    apps,
    cache,
    activity,
    fetch,
    tracker: new RateLimitTracker(),
    gh: { id: "gh", configured: cli, token: cli, invalidate: cli },
  });
  const dispose = vi.fn();
  const hooks = new Map<string, Function>();
  const server = {
    handle: vi.fn(),
    addHook(name: string, handler: Function) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  };
  const runtime = {
    proxy,
    apps,
    lifetime: new AbortController(),
    dispose,
    store: { get: () => config },
    capturePaseo: vi.fn(),
    ensureHelper: vi.fn(),
    webhooks: { apply: vi.fn() },
    clientApi: { apply: vi.fn() },
  };
  vi.mocked(createRuntime)
    .mockClear()
    .mockReturnValue(runtime as never);
  const stop = createProxy(owner)(server as never);
  const invoke = () => port.invoke("github_api", scope, input);
  return {
    owner,
    scope,
    binding,
    port,
    invoke,
    remove,
    stop,
    hooks,
    dispose,
    fetch,
    text,
    body,
    headers,
    control,
    cli,
    token,
    config,
    cache,
    activity,
    entry,
  };
}

describe("optional authenticated tool owner", () => {
  it("binds once across sessions on the existing runtime and stops synchronously", async () => {
    const s = setup();
    const open = s.hooks.get("agent.open.before")!;
    for (const forbidRawGithub of [false, true]) {
      s.config.forbidRawGithub = forbidRawGithub;
      const result = await open({ request: { purpose: "interactive", env: {}, tools: [] } });
      const tools = result.tools.filter((t: { name: string }) => t.name === "github_api");
      expect(tools).toHaveLength(1);
      expect(tools[0].input.parse(input)).toEqual(input);
      expect(tools[0].description.includes("Use this instead")).toBe(forbidRawGithub);
      expect(result.tools.some((t: { name: string }) => t.name === "github_pr_evidence")).toBe(false);
    }
    expect(createRuntime).toHaveBeenCalledOnce();
    expect(s.owner.bind).toHaveBeenCalledOnce();
    s.stop();
    s.stop();
    expect(s.port.signal.aborted).toBe(true);
    expect(s.remove).toHaveBeenCalledOnce();
    expect(s.dispose).toHaveBeenCalledOnce();
    await expect(s.invoke()).rejects.toThrow("refused");
    expect(s.fetch).not.toHaveBeenCalled();
  });

  it("returns exact pre-clip bytes with a witnessed receipt and rejects concurrent reuse", async () => {
    const s = setup();
    const result = s.invoke();
    await expect(s.port.github_api(s.scope, input)).rejects.toThrow("refused");
    const { bytes, receipt } = await result;
    expect(Buffer.from(bytes).equals(s.body)).toBe(true);
    expect(receipt).toEqual({
      ...s.scope,
      id,
      request,
      tool: "github_api",
      status: 200,
      sha256: hash(s.body),
      appOnly: true,
      complete: true,
      fresh: true,
      unpaginated: true,
      preClip: true,
    });
    expect(s.owner.witness).toHaveBeenCalledExactlyOnceWith(s.binding, receipt);
    expect(s.token).toHaveBeenCalledExactlyOnceWith(true);
    expect(s.fetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com" + input.path,
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: expect.objectContaining({ "Accept-Encoding": "identity", "Cache-Control": "no-store, no-cache" }),
      }),
    );
    expect(s.text).not.toHaveBeenCalled();
    expect(s.cache.size).toBe(0);
    expect(s.activity.list()[0]).toMatchObject({
      agentId: "client:reader",
      tool: "github_api",
      action: "generic_api_read",
    });
    s.stop();
  });

  it("keeps the convenience method on the same transport and accepts complete chunked bodies", async () => {
    const s = setup();
    s.headers.delete("content-length");
    s.headers.set("transfer-encoding", "chunked");
    await expect(s.port.github_api(s.scope, input)).resolves.toMatchObject({ receipt: { sha256: hash(s.body) } });
    expect(s.fetch).toHaveBeenCalledOnce();
    s.stop();
  });

  it("never dispatches other tools, implicit input, writes or mismatched bindings", async () => {
    const s = setup();
    for (const name of ["github_policy", "github_pr_evidence", "unregistered"]) {
      await expect(s.port.invoke(name, s.scope, input)).rejects.toThrow("refused");
    }
    for (const change of [
      { method: "POST" },
      { method: undefined },
      { kind: "graphql" },
      { body: {} },
      { path: "/user" },
      { path: input.path + "?x=y" },
      { params: { page: 2 } },
    ]) {
      await expect(s.port.github_api(s.scope, { ...input, ...change } as ReadInput)).rejects.toThrow("refused");
    }
    for (const change of [{ caller: "other" }, { expires: 1 }, { generation: "two" }]) {
      await expect(s.port.github_api({ ...s.scope, ...change }, input)).rejects.toThrow("refused");
    }
    expect(s.token).not.toHaveBeenCalled();
    expect(s.fetch).not.toHaveBeenCalled();
    s.stop();
  });

  it.each(["policy", "assignment", "installation", "after token", "during body", "during witness", "witness refused"])(
    "holds the read on a change to %s",
    async (phase) => {
      const s = setup();
      const revoke = () => {
        s.owner.current.mockReturnValue(false);
      };
      if (phase === "policy") s.config.allowedOwners = [];
      if (phase === "assignment") revoke();
      if (phase === "installation") s.entry.installationId = "30";
      if (phase === "after token") s.control.afterToken = revoke;
      if (phase === "during body") s.control.afterFirst = revoke;
      if (phase === "during witness")
        s.owner.witness.mockImplementation(() => {
          revoke();
          return true;
        });
      if (phase === "witness refused") s.owner.witness.mockReturnValue(false);
      await expect(s.invoke()).rejects.toThrow("refused");
      await expect(s.invoke()).rejects.toThrow("refused");
      expect(s.owner.refuse).toHaveBeenCalledExactlyOnceWith(s.binding);
      expect(s.fetch).toHaveBeenCalledTimes(
        ["during body", "during witness", "witness refused"].includes(phase) ? 1 : 0,
      );
      expect(s.cache.size).toBe(0);
      s.stop();
    },
  );

  it.each(["401", "403", "206", "range", "short", "stale", "link", "redirect", "duplicate", "clipped", "interrupted"])(
    "refuses %s without caching, witnessing, retrying or falling back",
    async (failure) => {
      const s = setup();
      if (/^\d+$/.test(failure)) s.control.status = Number(failure);
      if (failure === "range") s.headers.set("content-range", "bytes 0-5/10");
      if (failure === "short") s.headers.set("content-length", String(s.body.length + 1));
      if (failure === "stale") s.headers.set("age", "42");
      if (failure === "link") s.headers.set("link", "next");
      if (failure === "redirect") s.control.original = false;
      if (failure === "interrupted")
        s.control.afterFirst = () => {
          throw Error("interrupted");
        };
      if (failure === "duplicate" || failure === "clipped") {
        s.control.body = Buffer.from(failure === "duplicate" ? '{"a":{"x":1,"\\u0078":2}}' : '{"a":"… truncated (3)"}');
        s.headers.set("content-length", String(s.control.body.length));
      }
      await expect(s.invoke()).rejects.toThrow("refused");
      expect(s.fetch).toHaveBeenCalledOnce();
      expect(s.cli).not.toHaveBeenCalled();
      expect(s.owner.witness).not.toHaveBeenCalled();
      expect(s.owner.refuse).toHaveBeenCalledOnce();
      expect(s.cache.size).toBe(0);
      s.stop();
    },
  );
});
