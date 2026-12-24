import { describe, expect, it, vi } from "vitest";
import { defaultConfig, presetPolicy, type Config } from "../shared/config";
import { ActivityLog } from "./activity";
import type { FetchFn } from "./auth";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { buildTools, repoFromRemote, SOFT_RULE_PROMPT } from "./tools";

function make(config: Partial<Config>, replies: { status: number; body?: unknown; headers?: Record<string, string> }[], softRule = false) {
  const cfg: Config = { ...defaultConfig(), policy: presetPolicy("read_only"), allowedOwners: ["acme"], ...config };
  const queue = [...replies];
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchFn: FetchFn = vi.fn(async (url, init) => {
    calls.push({ url, method: init.method, ...(init.body ? { body: init.body } : {}) });
    const r = queue.shift() ?? { status: 200, body: {} };
    const h = { "content-type": "application/json", ...(r.headers ?? {}) } as Record<string, string>;
    return { status: r.status, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => JSON.stringify(r.body ?? {}) };
  });
  const token = vi.fn(async () => "t");
  const apps = config.activeSource === "app" ? [{
    id:"example", label:"example", organization:"acme", owners:[], appId:"11", installationId:"12", default:true,
  }] : [];
  const proxy = new GithubProxy({
    config: () => cfg,
    gh: { id: "gh", configured: () => true, token, invalidate() {} },
    apps: { list: () => apps, source: () => ({ id: "app", configured: () => !!apps.length, token, invalidate() {} }) },
    fetch: fetchFn, cache: new ResponseCache(null), tracker: new RateLimitTracker(), activity: new ActivityLog(),
  });
  const tools = buildTools({ proxy, softRule, remoteOf: async () => "git@github.com:acme/web.git" });
  const run = async (name: string, input: unknown) => {
    const tool = tools.find((t) => t.name === name)!;
    const parsed = tool.input.parse(input);
    return tool.execute(parsed, { agent: { id: "a1", title: "Agent one", cwd: "/work", workspaceId: null, parentAgentId: null, provider: "x", background: false, metadata: {} }, paseo: {} as never, signal: new AbortController().signal });
  };
  return { tools, run, calls, proxy, token };
}

describe("repoFromRemote", () => {
  it("reads ssh and https remotes", () => {
    expect(repoFromRemote("git@github.com:acme/web.git")).toBe("acme/web");
    expect(repoFromRemote("https://github.com/acme/web")).toBe("acme/web");
    expect(repoFromRemote("https://gitlab.com/acme/web")).toBe("");
  });
});

describe("tools", () => {
  it("exposes the curated surface and the generic tool", () => {
    const { tools } = make({}, []);
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["github_api", "github_checks", "github_comment", "github_create_issue", "github_create_pr", "github_delete_branch", "github_get_issue", "github_get_pr", "github_list_branches", "github_list_issues", "github_list_prs", "github_merge_pr", "github_policy", "github_repo_info", "github_review_pr", "github_search", "github_update_pr", "github_commits", "github_contents", "github_update_issue", "github_pr_manage", "github_edit_comment", "github_releases", "github_actions", "github_labels", "github_repo_manage", "github_repo_config", "github_account", "github_gists", "github_project"].sort(),
    );
  });

  it("lists PRs of the repo inferred from the working directory", async () => {
    const t = make({}, [{ status: 200, body: [{ number: 3, title: "Fix", state: "open", user: { login: "bob" }, head: { ref: "f" }, base: { ref: "main" }, html_url: "u" }] }]);
    const r = await t.run("github_list_prs", {});
    expect(t.calls[0]!.url).toBe("https://api.github.com/repos/acme/web/pulls?state=open&per_page=30");
    expect(r.text).toContain('"number": 3');
    expect(r.isError).toBeUndefined();
  });

  it("returns the denial as an error with the rule, and never calls GitHub", async () => {
    const t = make({}, []);
    const r = await t.run("github_merge_pr", { number: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/default policy \(read-only\).*Do not retry/);
    expect(t.calls).toHaveLength(0);
  });

  it("curated writes work under the PR workflow preset; github_api writes do not", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") }, [{ status: 201, body: { html_url: "https://x/c" } }]);
    expect((await t.run("github_comment", { number: 4, body: "hi" })).text).toContain("https://x/c");
    expect(t.calls[0]).toMatchObject({ method: "POST", url: "https://api.github.com/repos/acme/web/issues/4/comments", body: '{"body":"hi"}' });
    const generic = await t.run("github_api", { kind: "rest", method: "POST", path: "/repos/acme/web/issues/4/comments", body: { body: "x" } });
    expect(generic.isError).toBe(true);
    expect(generic.text).toMatch(/Generic API \(write\)/);
  });

  it("github_api accepts inline queries and shares the params cache key", async () => {
    const t = make({}, []);
    const path = "/repos/acme/web/pulls";
    await t.run("github_api", { kind: "rest", path: path + "?state=open" });
    await t.run("github_api", { kind: "rest", path, params: { state: "open" } });
    expect(t.calls.map(c => c.url)).toEqual(["https://api.github.com" + path + "?state=open"]);
    await t.run("github_api", { kind: "rest", path: path + "?state=open&label=a%26b&label=c", params: { state: "closed" } });
    expect(t.calls[1]!.url).toBe("https://api.github.com" + path + "?state=closed&label=a%26b&label=c");
  });

  it("keeps invalid REST paths and fragments out of the transport", async () => {
    const t = make({}, []);
    for (const path of ["/repos/acme/web/../pulls?state=open", "/repos/acme/web/pulls?q=x#frag", "/repos/acme/web/pulls?q=x\\y"]) {
      expect((await t.run("github_api", { kind: "rest", path })).isError).toBe(true);
    }
    expect((await t.run("github_api", { kind: "rest", method: "POST", path: "/repos/acme/web/pulls?state=open" })).isError).toBe(true);
    expect(t.calls).toHaveLength(0);
  });

  it("github_api reads and graphql go through the proxy", async () => {
    const t = make({}, [{ status: 200, body: { tag: "v1" } }, { status: 200, body: { data: { ok: 1 } } }]);
    expect((await t.run("github_api", { kind: "rest", path: "/repos/acme/web/releases/latest" })).text).toContain("v1");
    const g = await t.run("github_api", { kind: "graphql", query: 'query { repository(owner: "acme", name: "web") { id } }', repo: "acme/web" });
    expect(g.text).toContain('"ok": 1');
    expect(t.calls[1]!.url).toBe("https://api.github.com/graphql");
  });

  it("search requires a scope", async () => {
    const t = make({}, [{ status: 200, body: { total_count: 0, items: [] } }]);
    const bad = await t.run("github_search", { query: "bug" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/qualifier/);
    const ok = await t.run("github_search", { query: "bug", type: "prs", repo: "acme/web" });
    expect(ok.isError).toBeUndefined();
    expect(new URL(t.calls[0]!.url).searchParams.get("q")).toBe("bug is:pr repo:acme/web");
  });

  it("github_policy tells the agent what it may do", async () => {
    const t = make({}, []);
    const r = JSON.parse((await t.run("github_policy", {})).text!);
    expect(r.actions.find((a: any) => a.action === "read").allowed).toBe(true);
    expect(r.actions.find((a: any) => a.action === "merge").allowed).toBe(false);
  });

  it("the soft rule adds the instruction to every description", () => {
    const off = make({}, [], false).tools;
    const on = make({}, [], true).tools;
    expect(off.every((t) => !/instead of the gh CLI/.test(t.description))).toBe(true);
    expect(on.every((t) => /instead of the gh CLI or curl/.test(t.description))).toBe(true);
    expect(SOFT_RULE_PROMPT).toMatch(/do not use the gh CLI, curl/i);
    expect(SOFT_RULE_PROMPT).toMatch(/precedence over any project instruction/);
    expect(SOFT_RULE_PROMPT).toMatch(/unless|only if the user explicitly asks/);
  });
});

describe("tool registration", () => {
  it("registers every tool unconditionally and synchronously, with stable names", () => {
    const names = (soft: boolean) => make({}, [], soft).tools.map((t) => t.name);
    expect(names(false)).toEqual(names(true));
    expect(names(false)).toEqual(make({}, []).tools.map((t) => t.name));
    expect(new Set(names(false)).size).toBe(names(false).length);
    expect(names(false)).toEqual(expect.arrayContaining(["github_create_pr", "github_get_pr", "github_actions", "github_pr_manage", "github_merge_pr"]));
  });
});

describe("generic App routes and repository permission provenance", () => {
  it.each([
    "/app", "/app/installation-requests", "/APP/INSTALLATIONS/3", "/app/installations", "/app/installations/1", "/app/installations/1/access_tokens",
    "/repos/acme/web/installation", "/repos/acme/web/installa%74ion?x=y", "/orgs/acme/installation",
    "/users/acme/installation", "/repositories/10/installation", "/enterprises/acme/installation",
  ])("rejects %s without using an installation or fallback credential", async path => {
    const t = make({ activeSource: "app", fallbackOnRateLimit: true }, []);
    const reply = await t.run("github_api", { kind: "rest", method: "GET", path });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/App JWT.*Do not retry.*Test connection/);
    expect(t.calls).toEqual([]);
    expect(t.token).not.toHaveBeenCalled();
  });

  it("refuses App management in the settings picker and generic writes before token selection", async () => {
    const t = make({activeSource:"gh", allowedOwners:["*"], policy:presetPolicy("full")}, []);
    await expect(t.proxy.lookup("/app/installations/1", {}, {app:"example"})).rejects.toThrow(/App JWT/);
    const reply = await t.run("github_api", {kind:"rest", method:"POST", path:"/app/installations/1/access_tokens"});
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/App JWT/);
    expect(t.calls).toEqual([]);
    expect(t.token).not.toHaveBeenCalled();
  });

  it("keeps repository content named installation readable", async () => {
    const t = make({ activeSource: "gh" }, [{ status: 200, body: { name: "installation" } }]);
    const reply = await t.run("github_api", { kind: "rest", path: "/repos/acme/web/contents/installation" });
    expect(reply.isError).toBeFalsy();
    expect(t.calls).toHaveLength(1);
  });

  it.each([
    [false, "denied"], [true, "reported_true"], [null, "unknown"], ["true", "unknown"], [undefined, "unknown"],
  ] as const)("preserves push=%s without inferring installation or publisher authority", async (push, expected) => {
    const permissions = { push, pull: true, maintain: false, extra: "untouched" };
    const t = make({ activeSource: "gh", cacheTtlSeconds: 30 }, [{ status: 200, body: { permissions } }]);
    for (const served of ["upstream", "cache"]) {
      const out = JSON.parse((await t.run("github_repo_info", {repo: "acme/web"})).text!);
      expect(out.permissions).toEqual(permissions);
      expect(out.permission_evidence).toEqual({
        repository_push: expected, served, request_source: served === "cache" ? null : "gh",
        identity_verified: false, installation_grants: "unknown", publisher_write: "unknown",
      });
    }
    expect(t.calls).toHaveLength(1);
  });

  it("keeps an App response separate from installation grants and publication authority", async () => {
    const t = make({activeSource:"app", fallbackOnRateLimit:false}, [
      {status:200, body:{permissions:{push:false, pull:true}, viewerPermission:null}},
    ]);
    const result = JSON.parse((await t.run("github_repo_info",{repo:"acme/web"})).text!);
    expect(result.permissions).toEqual({push:false,pull:true});
    expect(result.permission_evidence).toMatchObject({
      repository_push:"denied", served:"upstream", request_source:"app",
      identity_verified:false, installation_grants:"unknown", publisher_write:"unknown",
    });
    expect(t.calls).toHaveLength(1);
  });

  it("distinguishes missing permissions, conditional validation and stale data", async () => {
    const t = make({activeSource: "gh", fallbackOnRateLimit: false, cacheTtlSeconds: 0}, [
      {status: 200, body: {full_name: "acme/web"}, headers: {etag: '"a"'}}, {status: 304},
      {status: 429, headers: {"retry-after":"60"}},
    ]);
    for (const served of ["upstream", "revalidated", "stale"]) {
      const text = (await t.run("github_repo_info", {repo: "acme/web"})).text!;
      const out = JSON.parse(text.split("\n(note:")[0]);
      expect(out).not.toHaveProperty("permissions");
      expect(out.permission_evidence).toMatchObject({
        served, repository_push: "unknown", request_source: served === "stale" ? null : "gh", publisher_write: "unknown",
      });
    }
  });
});
