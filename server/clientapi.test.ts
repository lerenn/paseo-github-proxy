import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { parseEvent } from "./events";
import { ScriptWatches } from "./watch";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultConfig, presetPolicy, type AppEntry, type Config } from "../shared/config";
import { ActivityLog } from "./activity";
import type { FetchFn, TokenSource } from "./auth";
import { ResponseCache } from "./cache";
import { ClientApi, ClientApiServer, clientApiUrl, clientEnv, gitCredentialsAvailable, NO_TOKEN_PLACEHOLDER } from "./clientapi";
import { DEFERRED_START_PATH } from "./deferred-start";
import { GitCredentials } from "./gitcred";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { WebhookReceiver, WebhookServer } from "./webhook";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const acme: AppEntry = { id: "acme", organization: "acme", label: "", appId: "11", installationId: "77", owners: [], default: true };

type Reply = { status: number; headers?: Record<string, string>; body?: unknown };

function setup(opts: { preset?: "read_only" | "pr_workflow" | "full"; token?: string; serviceToken?: string; replies?: Reply[]; owners?: string[]; denyRead?: string; workflowRepos?: string[]; workflowMode?: Config["workflowWriteMode"] } = {}) {
  let now = 1_000_000;
  const config: Config = { ...defaultConfig(), policy: presetPolicy(opts.preset ?? "read_only", opts.denyRead ? [{ id: "r1", effect: "deny", repos: [opts.denyRead], actions: ["read", "generic_api_read"], reason: "secret repo" }] : []), allowedOwners: opts.owners ?? ["acme"] };
  const queue = [...(opts.replies ?? [])];
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fetchFn: FetchFn = vi.fn(async (url, init) => {
    calls.push({ url, ...init });
    const r = queue.shift() ?? { status: 200, body: {} };
    const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { status: r.status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => (r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body)) };
  });
  const token = (): TokenSource => ({ id: "app", configured: () => true, token: async () => "tok-app", invalidate: () => undefined });
  const activity = new ActivityLog(100, () => now);
  const proxy = new GithubProxy({ config: () => config, gh: { ...token(), id: "gh" }, apps: { list: () => [acme], source: () => token() }, fetch: fetchFn, cache: new ResponseCache(null), tracker: new RateLimitTracker(() => now), activity, clock: () => now });
  const git = new GitCredentials({ proxy, workflowWriteFilter: () => ({ workflowWriteMode: opts.workflowMode ?? "denylist", workflowWriteRepositories: opts.workflowRepos ?? [] }), apps: () => [acme], credentials: () => ({ appId: "11", installationId: "77", privateKey }), fetch: fetchFn, clock: () => now });
  const watches = new ScriptWatches(proxy, () => true);
  const api = new ClientApi({ proxy, git, watches, token: () => opts.token ?? "", deferredStartToken: () => opts.serviceToken ?? "", clock: () => now });
  const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}, remoteAddress = "127.0.0.1") =>
    api.handle({ method, url, headers: { host: "127.0.0.1:8788", ...headers }, body: Buffer.from(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)), remoteAddress });
  return { api, call, calls, activity, git, watches, advance: (ms: number) => (now += ms) };
}
const json = { "content-type": "application/json" };

describe("REST through the pipeline", () => {
  it("serves a read, forwards the query, ETag and Link, and caches it", async () => {
    const t = setup({ replies: [{ status: 200, headers: { ...json, etag: '"e1"', link: '<https://api.github.com/x?page=2>; rel="next"' }, body: [{ number: 1 }] }] });
    const r = await t.call("GET", "/v1/rest/repos/acme/web/pulls?state=open&per_page=5", undefined, { accept: "application/vnd.github+json" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual([{ number: 1 }]);
    expect(r.headers.etag).toBe('"e1"');
    expect(r.headers.link).toContain('rel="next"');
    expect(t.calls[0]!.url).toBe("https://api.github.com/repos/acme/web/pulls?state=open&per_page=5");
    expect(t.calls[0]!.headers.Authorization).toBe("Bearer tok-app");
    const again = await t.call("GET", "/v1/rest/repos/acme/web/pulls?state=open&per_page=5", undefined, { "if-none-match": '"e1"' });
    expect(again.status).toBe(304);
    expect(again.headers["x-proxy-cache"]).toBe("cache_hit");
    expect(t.calls).toHaveLength(1);
    expect(t.activity.list()[0]).toMatchObject({ agentId: "client", repo: "acme/web" });
  });

  it("denies a write under a read-only policy, naming the rule and action, without calling GitHub", async () => {
    const t = setup();
    const r = await t.call("POST", "/v1/rest/repos/acme/web/issues/3/comments", { body: "hi" });
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toMatchObject({ error: "policy_denied", action: "comment", rule: "default policy" });
    expect(JSON.parse(r.body).message).toMatch(/default policy.*Do not retry/s);
    expect(t.calls).toHaveLength(0);
    expect(t.activity.list()[0]).toMatchObject({ status: "denied" });
  });

  it("sends an allowed write with its JSON body", async () => {
    const t = setup({ preset: "full", replies: [{ status: 201, headers: json, body: { id: 9 } }] });
    const r = await t.call("POST", "/v1/rest/repos/acme/web/issues/3/comments", { body: "hi" });
    expect(r.status).toBe(201);
    expect(t.calls[0]).toMatchObject({ method: "POST", url: "https://api.github.com/repos/acme/web/issues/3/comments", body: JSON.stringify({ body: "hi" }) });
  });

  it("refuses an owner outside the allowlist", async () => {
    const t = setup({ preset: "full" });
    const r = await t.call("GET", "/v1/rest/repos/evil/x");
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body).message).toMatch(/not in the allowed owners/);
    expect(t.calls).toHaveLength(0);
  });

  it("passes GitHub's own error body and status through", async () => {
    const t = setup({ replies: [{ status: 404, headers: json, body: { message: "Not Found", documentation_url: "x" } }] });
    const r = await t.call("GET", "/v1/rest/repos/acme/missing");
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body)).toMatchObject({ message: "Not Found" });
  });

  it("rejects a non-JSON write body and unsupported methods", async () => {
    const t = setup({ preset: "full" });
    expect((await t.call("POST", "/v1/rest/repos/acme/web/issues", "not json")).status).toBe(400);
    expect((await t.call("TRACE", "/v1/rest/repos/acme/web")).status).toBe(405);
  });
});

describe("GraphQL through the pipeline", () => {
  it("runs a query with X-Proxy-Repo and denies a mutation under read-only", async () => {
    const t = setup({ replies: [{ status: 200, headers: json, body: { data: { repository: { id: "R" } } } }] });
    const ok = await t.call("POST", "/v1/graphql", { query: "query { repository(owner:\"acme\", name:\"web\") { id } }" }, { "x-proxy-repo": "acme/web" });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).data.repository.id).toBe("R");
    expect(t.calls[0]!.url).toBe("https://api.github.com/graphql");
    const denied = await t.call("POST", "/v1/graphql", { query: "mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { clientMutationId } }" }, { "x-proxy-repo": "acme/web" });
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body)).toMatchObject({ error: "policy_denied", action: "generic_api_write" });
    expect(t.calls).toHaveLength(1);
  });

  it("needs a JSON body with a query", async () => {
    const t = setup();
    expect((await t.call("POST", "/v1/graphql", { variables: {} })).status).toBe(400);
    expect((await t.call("GET", "/v1/graphql")).status).toBe(405);
  });
});

describe("bearer token", () => {
  it("is required when set, and compared exactly", async () => {
    const t = setup({ token: "s3cret", replies: [{ status: 200, headers: json, body: {} }] });
    expect((await t.call("GET", "/v1/rest/repos/acme/web")).status).toBe(401);
    expect((await t.call("GET", "/v1/rest/repos/acme/web", undefined, { authorization: "Bearer nope" })).status).toBe(401);
    expect((await t.call("GET", "/v1/rest/repos/acme/web", undefined, { authorization: "Bearer s3cret" })).status).toBe(200);
    expect(t.api.counters.unauthorized).toBe(2);
    // a token set means any peer may call, as long as it presents the token
    expect((await t.call("GET", "/v1/auth/status", undefined, { authorization: "Bearer s3cret" }, "10.0.0.5")).status).toBe(200);
  });

  it("is optional when unset, for this machine only and never for a browser", async () => {
    const t = setup({ replies: [{ status: 200, headers: json, body: {} }] });
    expect((await t.call("GET", "/v1/rest/repos/acme/web")).status).toBe(200);
    expect((await t.call("GET", "/v1/rest/repos/acme/web", undefined, {}, "10.0.0.5")).status).toBe(403);
    expect((await t.call("GET", "/v1/rest/repos/acme/web", undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect((await t.call("GET", "/v1/rest/repos/acme/web", undefined, { host: "rebind.evil.example:8788" })).status).toBe(403);
  });

  it("answers /healthz without one and shows the shim its principal", async () => {
    const t = setup({ token: "s3cret" });
    expect((await t.call("GET", "/healthz")).status).toBe(200);
    expect(JSON.parse((await t.call("GET", "/v1/auth/status", undefined, { authorization: "Bearer s3cret" })).body).name).toBeTruthy();
  });
});

describe("routes", () => {
  it("does not serve the webhook path or unknown routes, and rejects legacy watch URLs", async () => {
    const t = setup();
    expect((await t.call("POST", "/webhook", "{}")).status).toBe(404);
    expect((await t.call("GET", "/v1/repos/acme/web/pulls/1/bundle")).status).toBe(404);
    expect((await t.call("GET", "/v1/watch/repos/acme/web/pulls/1")).status).toBe(501);
  });
});

describe("git credentials", () => {
  const tokenReply = (token = "ghs_tok", hours = 1): Reply => ({ status: 201, headers: json, body: { token, expires_at: new Date(1_000_000 + hours * 3_600_000).toISOString() } });

  it("answers only https://github.com/<owner>/<repo>", async () => {
    const t = setup({ replies: [tokenReply()] });
    for (const attrs of [
      { protocol: "http", host: "github.com", path: "acme/web.git" },
      { protocol: "https", host: "gitlab.com", path: "acme/web.git" },
      { protocol: "https", host: "github.com" },
      { protocol: "https", host: "github.com", path: "acme" },
      { protocol: "https", host: "github.com", path: "acme/web/extra" },
    ]) {
      const r = await t.call("POST", "/v1/git-credential", attrs);
      expect(r.status, JSON.stringify(attrs)).toBe(404);
      expect(JSON.parse(r.body).error).toBe("not_served");
    }
    expect(t.calls).toHaveLength(0);
    const ok = await t.call("POST", "/v1/git-credential", { protocol: "https", host: "GitHub.com", path: "acme/web.git" });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ username: "x-access-token", password: "ghs_tok", repository: "acme/web", access: "read" });
  });

  it("refuses an owner that is not allowed and a repo whose read is denied", async () => {
    const t = setup({ preset: "full", owners: ["other"] });
    const r = await t.call("POST", "/v1/git-credential", { protocol: "https", host: "github.com", path: "acme/web.git" });
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body).message).toMatch(/not in the allowed owners/);
    expect(t.calls).toHaveLength(0);

    const rule = setup({ preset: "full", denyRead: "acme/secret" });
    const d = await rule.call("POST", "/v1/git-credential", { protocol: "https", host: "github.com", path: "acme/secret.git" });
    expect(d.status).toBe(403);
    expect(JSON.parse(d.body)).toMatchObject({ error: "policy_denied", rule: "rule #1", action: "read" });
    expect(rule.calls).toHaveLength(0);
  });

  it("requests a read-only, one-repository token under a read-only policy", async () => {
    const t = setup({ replies: [tokenReply()] });
    const r = await t.call("POST", "/v1/git-credential", { protocol: "https", host: "github.com", path: "acme/web.git" });
    expect(JSON.parse(r.body).access).toBe("read");
    expect(t.calls[0]!.url).toBe("https://api.github.com/app/installations/77/access_tokens");
    expect(JSON.parse(t.calls[0]!.body!)).toEqual({ repositories: ["web"], permissions: { contents: "read", metadata: "read" } });
    expect(t.calls[0]!.headers.Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("requests a write token only where the policy allows write_file and create_branch", async () => {
    const full = setup({ preset: "full", replies: [tokenReply("ghs_w")] });
    const w = await full.call("POST", "/v1/git-credential", { protocol: "https", host: "github.com", path: "acme/web" });
    expect(JSON.parse(w.body).access).toBe("write");
    expect(JSON.parse(full.calls[0]!.body!).permissions).toEqual({ contents: "write", metadata: "read" });
    // PR workflow allows create_branch but not write_file: a read token
    const pr = setup({ preset: "pr_workflow", replies: [tokenReply()] });
    const r = await pr.call("POST", "/v1/git-credential", { protocol: "https", host: "github.com", path: "acme/web" });
    expect(JSON.parse(r.body).access).toBe("read");
  });

  it("requires an explicit workflow scope and an exact repository opt-in", async () => {
    const t = setup({ preset: "full", workflowMode: "allowlist", workflowRepos: ["acme/web"], replies: [tokenReply("ordinary"), tokenReply("workflow")] });
    const path = "/v1/git-credential";
    const attrs = { protocol: "https", host: "github.com", path: "Acme/WEB.git" };
    const workflow = { ...attrs, access: "workflow-write" };
    expect(JSON.parse((await t.call("POST", path, attrs)).body).access).toBe("write");
    expect(JSON.parse((await t.call("POST", path, workflow)).body).access).toBe("workflow-write");
    expect(JSON.parse(t.calls[0]!.body!).permissions).toEqual({ contents: "write", metadata: "read" });
    expect(JSON.parse(t.calls[1]!.body!)).toEqual({ repositories: ["WEB"], permissions: { contents: "write", metadata: "read", workflows: "write" } });
    expect(JSON.parse((await t.call("POST", path, attrs)).body).password).toBe("ordinary");
    const denied = await t.call("POST", path, { ...workflow, path: "acme/web-extra" });
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body).message).toContain("workflow write allowlist excludes");
    expect(t.calls).toHaveLength(2);
  });

  it("allows explicit workflow writes by default and blocks exact denylist entries", async () => {
    const path = "/v1/git/token";
    const body = { repository: "acme/web", access: "workflow-write" };
    const defaultFilter = setup({ preset: "full", replies: [tokenReply()] });
    expect((await defaultFilter.call("POST", path, body)).status).toBe(200);
    expect(JSON.parse(defaultFilter.calls[0]!.body!).permissions.workflows).toBe("write");

    const listed = setup({ preset: "full", workflowRepos: ["acme/web"], replies: [tokenReply(), tokenReply()] });
    const denied = await listed.call("POST", path, body);
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body).message).toContain("workflow write denylist excludes");
    expect(listed.calls).toHaveLength(0);
    expect((await listed.call("POST", path, { ...body, access: "write" })).status).toBe(200);
    expect((await listed.call("POST", path, { ...body, repository: "acme/web-extra" })).status).toBe(200);

    const closed = setup({ preset: "full", workflowMode: "allowlist" });
    expect((await closed.call("POST", path, body)).status).toBe(403);
  });

  it("enforces the normal policy and reports a missing App workflow grant", async () => {
    const body = { repository: "acme/web", access: "workflow-write" };
    const denied = setup({ workflowMode: "allowlist", workflowRepos: ["acme/web"] });
    expect((await denied.call("POST", "/v1/git/token", body)).status).toBe(403);
    expect(denied.calls).toHaveLength(0);
    const upstream = setup({ preset: "full", workflowMode: "allowlist", workflowRepos: ["acme/web"], replies: [{ status: 422 }] });
    const response = await upstream.call("POST", "/v1/git/token", body);
    expect(response.status).toBe(502);
    expect(JSON.parse(response.body).message).toContain("Workflows: Read and write");
  });

  it("the old /v1/git/token honors the access asked for, never more than the policy", async () => {
    const t = setup({ replies: [tokenReply()] });
    const denied = await t.call("POST", "/v1/git/token", { repository: "acme/web", access: "write" });
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.body)).toMatchObject({ error: "policy_denied", action: "write_file" });
    expect(t.calls).toHaveLength(0);
    const read = await t.call("POST", "/v1/git/token", { repository: "acme/web" });
    expect(JSON.parse(read.body)).toMatchObject({ token: "ghs_tok", access: "read", repository: "acme/web" });
    const full = setup({ preset: "full", replies: [tokenReply()] });
    const asRead = await full.call("POST", "/v1/git/token", { repository: "acme/web", access: "read" });
    expect(JSON.parse(asRead.body).access).toBe("read");
    expect(JSON.parse(full.calls[0]!.body!).permissions.contents).toBe("read");
  });

  it("caches a token per repo and access until five minutes before it expires", async () => {
    const t = setup({ replies: [tokenReply("a"), tokenReply("b"), tokenReply("c")] });
    const ask = async (repo = "web") => JSON.parse((await t.call("POST", "/v1/git-credential", { protocol: "https", host: "github.com", path: `acme/${repo}.git` })).body).password;
    expect(await ask()).toBe("a");
    expect(await ask()).toBe("a");
    expect(await ask("api")).toBe("b"); // another repository, another token
    t.advance(54 * 60_000); // 6 minutes left: still reused
    expect(await ask()).toBe("a");
    t.advance(2 * 60_000); // 4 minutes left: renewed
    expect(await ask()).toBe("c");
    expect(t.calls).toHaveLength(3);
  });

  it("never logs or reports a token, and explains a refused permission", async () => {
    const t = setup({ replies: [{ status: 422, body: { message: "The permissions requested are not granted to this installation." } }] });
    const r = await t.call("POST", "/v1/git-credential", { protocol: "https", host: "github.com", path: "acme/web.git" });
    expect(r.status).toBe(502);
    expect(r.body).toMatch(/does not have the permission/);
    expect(JSON.stringify(t.activity.list())).not.toMatch(/ghs_|BEGIN/);
    expect(t.activity.list().some((e) => e.tool === "git credential" && e.action === "read")).toBe(true);
  });
});

describe("listeners", () => {
  const servers: { stop(): Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.stop()));
  });

  it("refuses a non-loopback bind without a token, and starts it with one", async () => {
    const t = setup();
    let tokenSet = false;
    const server = new ClientApiServer(t.api, () => tokenSet, () => ({ found: true, error: "" }));
    servers.push(server);
    await server.apply({ enabled: true, port: 0, bind: "0.0.0.0", injectEnv: true });
    expect(server.status()).toMatchObject({ listening: false, loopback: false });
    expect(server.status().error).toMatch(/without a token/);
    tokenSet = true;
    await server.apply({ enabled: true, port: 0, bind: "0.0.0.0", injectEnv: true });
    expect(server.status().listening).toBe(true);
  });

  it("flushes readiness over HTTP before the matching event ends the response", async () => {
    const t = setup({ preset: "pr_workflow" });
    const server = new ClientApiServer(t.api, () => false, () => ({ found: true, error: "" }));
    servers.push(server);
    await server.apply({ ...defaultConfig().clientApi, enabled: true, port: 0 });
    const response = await fetch(`http://127.0.0.1:${server.address()}/v1/watch/events`, {
      method: "POST",
      body: JSON.stringify({ filters: [{ repo: "acme/web", events: ["push"], branch: "main" }] }),
    });
    const reader = response.body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("data: ready\n\n");
    t.watches.dispatch(parseEvent("push", { repository: { full_name: "acme/web" }, ref: "refs/heads/main" })!.wake!);
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("data: wake\n\n");
    expect((await reader.read()).done).toBe(true);
  });

  it("is off by default, loopback by default, and serves REST over a real socket", async () => {
    const parsed = defaultConfig().clientApi;
    expect(parsed).toEqual({ enabled: false, port: 8788, bind: "127.0.0.1", injectEnv: true });
    const t = setup({ replies: [{ status: 200, headers: json, body: { ok: 1 } }] });
    const server = new ClientApiServer(t.api, () => false, () => ({ found: true, error: "" }));
    servers.push(server);
    await server.apply({ ...parsed, enabled: true, port: 0 });
    const port = server.address()!;
    const res = await fetch(`http://127.0.0.1:${port}/v1/rest/repos/acme/web`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: 1 });
    expect((await fetch(`http://127.0.0.1:${port}/webhook`, { method: "POST", body: "{}" })).status).toBe(404);
    await server.apply({ ...parsed, enabled: false });
    expect(server.status().listening).toBe(false);
  });

  it("the webhook listener does not serve /v1/*", async () => {
    const receiver = new WebhookReceiver({ secrets: () => [], apps: () => [], onEvent: () => undefined });
    const hooks = new WebhookServer(receiver, () => 0);
    servers.push(hooks);
    await hooks.apply({ enabled: true, port: 0, bind: "127.0.0.1" });
    const port = hooks.address()!;
    for (const path of ["/v1/rest/repos/acme/web", "/v1/graphql", "/v1/git-credential", "/v1/auth/status"]) {
      expect((await fetch(`http://127.0.0.1:${port}${path}`, { method: path === "/v1/rest/repos/acme/web" ? "GET" : "POST", body: path === "/v1/rest/repos/acme/web" ? undefined : "{}" })).status, path).toBe(404);
    }
  });
});

describe("environment injection", () => {
  const config = { enabled: true, port: 8788, bind: "127.0.0.1", injectEnv: true };
  it("sets the proxy URL, the token and the git configuration: reset, ours first, no fallbacks by default", () => {
    const env = clientEnv({ config, token: "tok", helperPath: "/data/git-credential-helper.mjs", nodePath: "/usr/lib/node/bin/node" });
    expect(env).toEqual({
      GH_PROXY_URL: "http://127.0.0.1:8788",
      GH_PROXY_TOKEN: "tok",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_1: "!'/usr/lib/node/bin/node' '/data/git-credential-helper.mjs'",
      GIT_CONFIG_KEY_2: "credential.https://github.com.useHttpPath",
      GIT_CONFIG_VALUE_2: "true",
    });
  });
  it("keeps the helpers git already had as fallbacks after ours, in order, without empties, duplicates or ours", () => {
    const ours = `!'node' '/data/h.mjs'`;
    const env = clientEnv({ config, token: "t", helperPath: "/data/h.mjs", fallbacks: ["!gh git-credential", "", "  ", ours, "!/usr/local/bin/gh auth git-credential", "!gh git-credential", "!node /data/h.mjs"] });
    const values = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => env[`GIT_CONFIG_VALUE_${i}`]);
    expect(values).toEqual(["", ours, "!gh git-credential", "!/usr/local/bin/gh auth git-credential", "true"]);
    expect(env.GIT_CONFIG_KEY_4).toBe("credential.https://github.com.useHttpPath");
  });
  it("also keeps the session's own github.com helper entries as fallbacks", () => {
    const env = clientEnv({ config, token: "t", helperPath: "/data/h.mjs", fallbacks: ["!a"], existing: { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.https://github.com.helper", GIT_CONFIG_VALUE_0: "!b", GIT_CONFIG_KEY_1: "x.y", GIT_CONFIG_VALUE_1: "z" } });
    expect(env.GIT_CONFIG_COUNT).toBe("7");
    expect([4, 5].map((i) => env[`GIT_CONFIG_VALUE_${i}`])).toEqual(["!a", "!b"]);
  });
  it("uses a placeholder token the shim accepts, continues existing git config and quotes the path", () => {
    const env = clientEnv({ config, token: "", helperPath: "/home/o'neil/x y.mjs", existing: { GIT_CONFIG_COUNT: "2" } });
    expect(env.GH_PROXY_TOKEN).toBe(NO_TOKEN_PLACEHOLDER);
    expect(env.GIT_CONFIG_COUNT).toBe("5");
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_2).toBe("");
    expect(env.GIT_CONFIG_VALUE_3).toBe(`!'node' '/home/o'\\''neil/x y.mjs'`);
    expect(env.GIT_CONFIG_KEY_4).toBe("credential.https://github.com.useHttpPath");
  });
  it("leaves existing GIT_CONFIG_COUNT untouched when git is skipped", () => {
    const env = clientEnv({ config, token: "t", helperPath: null, existing: { GIT_CONFIG_COUNT: "2" } });
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
  });
  it("git needs a GitHub App: none configured means git is skipped", () => {
    expect(gitCredentialsAvailable([])).toBe(false);
    expect(gitCredentialsAvailable([{ id: "a" }])).toBe(true);
  });
  it("skips git when the helper script is missing, and maps a wildcard bind to loopback", () => {
    const env = clientEnv({ config: { ...config, bind: "0.0.0.0" }, token: "", helperPath: null });
    expect(Object.keys(env).sort()).toEqual(["GH_PROXY_TOKEN", "GH_PROXY_URL"]);
    expect(env.GH_PROXY_URL).toBe("http://127.0.0.1:8788");
    expect(clientApiUrl({ bind: "::1", port: 9 })).toBe("http://[::1]:9");
  });
});

describe("Playbooks deferred-start service", () => {
  const serviceToken = "deferred_test_bearer_only_used_in_tests";
  const auth = { authorization: `Bearer ${serviceToken}` };
  const path = "/repos/acme/web/pulls/42";
  const sha = "a".repeat(40);

  it("uses the same policy and cache with a fixed identity", async () => {
    const t = setup({ serviceToken, replies: [{ status: 200, headers: json, body: { number: 42, body: "dependency" } }] });
    const first = await t.call("POST", DEFERRED_START_PATH, { path }, { ...auth, "x-paseo-agent": "spoofed" });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toEqual({ data: { number: 42, body: "dependency" }, nextPage: null });
    expect(t.calls[0]).toMatchObject({ method: "GET", url: `https://api.github.com${path}` });
    expect(t.activity.list()[0]).toMatchObject({ agentId: "service:playbooks-deferred-start", tool: "github_api" });
    expect(await t.call("POST", DEFERRED_START_PATH, { path }, auth)).toEqual(first);
    expect(t.calls).toHaveLength(1);
  });

  it("requires opt-in, a dedicated bearer and a loopback peer", async () => {
    expect((await setup().call("POST", DEFERRED_START_PATH, { path }, auth)).status).toBe(503);
    const t = setup({ serviceToken });
    expect((await t.call("POST", DEFERRED_START_PATH, { path })).status).toBe(401);
    expect((await t.call("POST", DEFERRED_START_PATH, { path }, auth, "192.0.2.1")).status).toBe(403);
    expect((await t.call("POST", DEFERRED_START_PATH, { path }, { ...auth, origin: "https://example.test" })).status).toBe(403);
    expect((await t.call("GET", `/v1/rest${path}`, undefined, auth)).status).toBe(401);
    expect((await t.call("GET", DEFERRED_START_PATH, { path }, auth)).status).toBe(405);
    expect(t.calls).toHaveLength(0);

    const collision = setup({ serviceToken, token: serviceToken });
    expect((await collision.call("POST", DEFERRED_START_PATH, { path }, auth)).status).toBe(503);
    expect((await collision.call("POST", "/v1/git/token", { repository: "acme/web" }, auth)).status).toBe(401);
    expect(collision.calls).toHaveLength(0);
  });

  it("allows only dependency reads with endpoint-specific filters", async () => {
    const t = setup({ serviceToken });
    for (const payload of [
      null,
      { path, method: "DELETE" },
      { path: "/repos/acme/web/issues/42" },
      { path: "/repos/acme/web/contents/a/../secret", params: { ref: sha } },
      { path: "/repos/acme/web/contents/a/%2e%2e/secret", params: { ref: sha } },
      { path: "/repos/acme/web/contents/modules/main.tf", params: { ref: "main" } },
      { path: `${path}?page=1` },
      { path: `${path}/files`, params: { page: 0 } },
      { path: "/repos/acme/web/actions/workflows/terraform.yml/runs" },
      { path: "/repos/acme/web/actions/workflows/terraform.yml/runs", params: { head_sha: sha, event: "pull_request" } },
    ]) {
      const result = await t.call("POST", DEFERRED_START_PATH, payload, auth);
      expect(result.status, JSON.stringify(payload)).toBe(400);
    }
    expect(t.calls).toHaveLength(0);
    const valid = [
      { path: "/repos/acme/web/contents/modules/main.tf", params: { ref: sha } },
      { path: `/repos/acme/web/commits/${sha.slice(0, 7)}/pulls` },
      { path: "/repos/acme/web/actions/workflows/terraform.yml/runs", params: { head_sha: sha, per_page: 15 } },
    ];
    for (const input of valid) expect((await t.call("POST", DEFERRED_START_PATH, input, auth)).status).toBe(200);
    expect(t.calls.map((call) => call.url)).toEqual([
      `https://api.github.com${valid[0]!.path}?ref=${sha}`,
      `https://api.github.com${valid[1]!.path}?page=1&per_page=100`,
      `https://api.github.com${valid[2]!.path}?head_sha=${sha}&event=push&page=1&per_page=15`,
    ]);
  });

  it("returns a page number without following the upstream link", async () => {
    const t = setup({ serviceToken, replies: [
      { status: 200, headers: { ...json, link: '<https://api.github.com/repositories/123/pulls/42/files?page=2>; rel="next"' }, body: [{ filename: "a" }] },
      { status: 200, headers: json, body: [{ filename: "b" }] },
    ] });
    const filesPath = `${path}/files`;
    const first = await t.call("POST", DEFERRED_START_PATH, { path: filesPath }, auth);
    expect(JSON.parse(first.body)).toEqual({ data: [{ filename: "a" }], nextPage: 2 });
    expect(t.calls).toHaveLength(1);
    const second = await t.call("POST", DEFERRED_START_PATH, { path: filesPath, params: { page: 2 } }, auth);
    expect(JSON.parse(second.body)).toEqual({ data: [{ filename: "b" }], nextPage: null });
    expect(t.calls[1]?.url).toBe(`https://api.github.com${filesPath}?page=2&per_page=100`);
  });

  it("distinguishes policy denial from an upstream failure", async () => {
    const denied = setup({ serviceToken, denyRead: "acme/web" });
    const rejected = await denied.call("POST", DEFERRED_START_PATH, { path }, auth);
    expect(rejected.status).toBe(403);
    expect(JSON.parse(rejected.body)).toMatchObject({ error: "policy_denied", rule: "rule #1" });
    expect(denied.calls).toHaveLength(0);
    const failed = setup({ serviceToken, replies: [{ status: 502, headers: json, body: { message: "Unavailable" } }] });
    const upstream = await failed.call("POST", DEFERRED_START_PATH, { path }, auth);
    expect(upstream.status).toBe(502);
    expect(JSON.parse(upstream.body)).toMatchObject({ error: "github_error" });
  });
});

describe("script event streams", () => {
  const path = "/v1/watch/events";
  const filter = { repo: "Acme/web", events: ["review_submitted"], pr: 7 };
  const body = { filters: [filter] };
  const review = (number: number) => parseEvent("pull_request_review", {
    repository: { full_name: "acme/web" }, action: "submitted", pull_request: { number },
    review: { body: "private comment", state: "approved" },
  })!.wake!;
  const response = () => Object.assign(new EventEmitter(), { write: vi.fn(() => true), end: vi.fn() });

  it("authenticates, validates, and authorizes the entire batch before subscribing", async () => {
    expect((await setup({ token: "secret" }).call("POST", path, body)).status).toBe(401);
    expect((await setup().call("POST", path, body)).status).toBe(403);
    const t = setup({ preset: "pr_workflow" });
    expect((await t.call("POST", path, { filters: [filter, { ...filter, repo: "other/project" }] })).status).toBe(403);
    for (const invalid of ["{", {}, { filters: [] }, { filters: [{ ...filter, events: ["bogus"] }] }, { filters: [{ ...filter, pr: -1 }] }]) {
      expect((await t.call("POST", path, invalid)).status).toBe(400);
    }
    expect(t.calls).toEqual([]);
  });

  it("emits only a ready marker and one matched wake, and forgets disconnected clients", async () => {
    const t = setup({ preset: "pr_workflow" });
    const reply = await t.call("POST", path, body);
    expect(reply.headers["content-type"]).toBe("text/event-stream");
    const a = response(), b = response();
    reply.stream!(a as unknown as ServerResponse);
    reply.stream!(b as unknown as ServerResponse);
    expect(a.write.mock.calls).toEqual([["data: ready\n\n"]]);
    b.emit("close");
    t.watches.dispatch(review(8));
    expect(a.end).not.toHaveBeenCalled();
    t.watches.dispatch(review(7));
    t.watches.dispatch(review(7));
    expect(a.end.mock.calls).toEqual([["data: wake\n\n"]]);
    expect(b.end).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
  });
});
