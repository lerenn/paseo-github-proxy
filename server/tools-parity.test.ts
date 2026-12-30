import { describe, expect, it, vi } from "vitest";
import { defaultConfig, presetPolicy, type Config } from "../shared/config";
import { ActivityLog } from "./activity";
import type { FetchFn } from "./auth";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { buildTools } from "./tools";

type Reply = { status?: number; body?: unknown; text?: string; raw?: string; headers?: Record<string, string> };

function make(config: Partial<Config>, replies: Reply[] = []) {
  const cfg: Config = { ...defaultConfig(), policy: presetPolicy("read_only"), allowedOwners: ["acme"], ...config };
  const queue = [...replies];
  const calls: { url: string; method: string; body?: string; accept?: string }[] = [];
  const fetchFn: FetchFn = vi.fn(async (url, init) => {
    calls.push({ url, method: init.method, ...(init.body ? { body: init.body } : {}), ...(init.headers.Accept !== "application/vnd.github+json" ? { accept: init.headers.Accept } : {}) });
    const r = queue.shift() ?? {};
    const type = r.text !== undefined ? "text/plain" : "application/json";
    return { status: r.status ?? 200, headers: { get: (n: string) => r.headers?.[n] ?? (n.toLowerCase() === "content-type" ? type : null) }, text: async () => (r.raw ?? r.text ?? JSON.stringify(r.body ?? {})) };
  });
  const proxy = new GithubProxy({
    config: () => cfg,
    gh: { id: "gh", configured: () => true, token: async () => "t", invalidate() {} },
    apps: { list: () => [], source: () => ({ id: "app", configured: () => false, token: async () => "", invalidate() {} }) },
    fetch: fetchFn, cache: new ResponseCache(null), tracker: new RateLimitTracker(), activity: new ActivityLog(),
  });
  const tools = buildTools({ proxy, softRule: false, remoteOf: async () => "git@github.com:acme/web.git" });
  const run = async (name: string, input: unknown) => {
    const tool = tools.find((t) => t.name === name)!;
    return tool.execute(tool.input.parse(input), { agent: { id: "a1", title: "A", cwd: "/w", workspaceId: null, parentAgentId: null, provider: "x", background: false, metadata: {} }, paseo: {} as never, signal: new AbortController().signal });
  };
  return { run, calls, proxy, fetchFn };
}

const full = { policy: presetPolicy("full") };
const R = "https://api.github.com/repos/acme/web";
const gqlBody = (call: { body?: string }) => JSON.parse(call.body!) as { query: string; variables: any };

describe("every write operation is denied under the read-only default, and nothing is written", () => {
  const writes: [string, Record<string, unknown>][] = [
    ["github_contents", { operation: "write", path: "a.txt", content: "x", message: "m" }],
    ["github_contents", { operation: "delete", path: "a.txt", sha: "1", message: "m" }],
    ["github_contents", { operation: "create_branch", branch: "b", from: "0".repeat(40) }],
    ["github_update_issue", { number: 1, title: "t" }],
    ["github_update_issue", { number: 1, add_labels: ["x"] }],
    ["github_pr_manage", { operation: "ready", number: 1 }],
    ["github_pr_manage", { operation: "auto_merge", number: 1 }],
    ["github_pr_manage", { operation: "request_reviewers", number: 1, reviewers: ["bob"] }],
    ["github_pr_manage", { operation: "reply", number: 1, comment_id: 2, body: "x" }],
    ["github_edit_comment", { kind: "issue", comment_id: 1, operation: "delete" }],
    ["github_releases", { operation: "create", tag_name: "v1" }],
    ["github_releases", { operation: "delete", release_id: 1 }],
    ["github_actions", { operation: "rerun", run_id: 1 }],
    ["github_actions", { operation: "dispatch", workflow: "ci.yml", ref: "main" }],
    ["github_actions", { operation: "delete_cache", cache_id: 1 }],
    ["github_labels", { operation: "create", name: "x" }],
    ["github_repo_manage", { operation: "edit", description: "d" }],
    ["github_repo_manage", { operation: "fork" }],
    ["github_repo_manage", { operation: "sync_fork", branch: "main" }],
    ["github_repo_config", { operation: "set_variable", name: "A", value: "1" }],
    ["github_repo_config", { operation: "delete_secret", name: "A" }],
    ["github_account", { operation: "mark_read" }],
    ["github_gists", { operation: "create", files: { "a.txt": "x" } }],
    ["github_project", { operation: "add_item", owner: "acme", number: 1, repo: "acme/web", issue_number: 1 }],
  ];
  for (const [name, input] of writes) {
    it(`${name} ${String(input.operation ?? "")}`, async () => {
      const any = { body: { node_id: "N", default_branch: "main", data: { repository: { pullRequest: { id: "N", number: 1, baseRefName: "main" } }, owner: { projectV2: { id: "P", fields: { nodes: [] } } } } } };
      const t = make({}, [any, any, any]);
      const r = await t.run(name, input);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/Do not retry/);
      expect(t.calls.every((c) => c.method === "GET" || c.url.endsWith("/graphql"))).toBe(true);
      expect(t.calls.filter((c) => c.url.endsWith("/graphql")).every((c) => !/mutation/.test(gqlBody(c).query))).toBe(true);
    });
  }
});

describe("commits and contents", () => {
  it("lists, gets (with the raw diff) and compares", async () => {
    const t = make({}, [{ body: [{ sha: "abc", commit: { message: "fix\n\nbody", author: { name: "A", date: "d" } }, html_url: "u" }] }, { text: "diff --git a b" }, { body: { status: "ahead", ahead_by: 1, behind_by: 0, total_commits: 1, commits: [], files: [{ filename: "f", status: "modified", additions: 1, deletions: 0, patch: "@@" }] } }]);
    expect((await t.run("github_commits", { operation: "list", ref: "main", path: "src" })).text).toContain('"message": "fix"');
    expect(t.calls[0]!.url).toBe(`${R}/commits?sha=main&path=src&per_page=30`);
    expect((await t.run("github_commits", { operation: "get", ref: "abc", diff: true })).text).toBe("diff --git a b");
    expect(t.calls[1]).toMatchObject({ url: `${R}/commits/abc`, accept: "application/vnd.github.diff" });
    expect((await t.run("github_commits", { operation: "compare", base: "main", head: "feat/x" })).text).toContain('"ahead_by": 1');
    expect(t.calls[2]!.url).toContain(`${R}/compare/main...feat/x`.replace("feat/x", "feat/x"));
    expect((await t.run("github_commits", { operation: "compare", base: "a" })).text).toMatch(/needs head/);
  });

  it("exposes both PR repository IDs, base SHA and the saved commit tree for exact review", async () => {
    const t = make({}, [
      {body: {number: 7, state: "open", base: {repo: {id: 42}, sha: "base"}, head: {repo: {id: 43}, sha: "head"}}},
      {body: {data: {repository: {pullRequest: null}}}},
      {body: {sha: "head", commit: {tree: {sha: "tree"}}, parents: [{sha: "parent"}]}},
    ]);
    const pull = await t.run("github_get_pr", {number: 7});
    expect(JSON.parse(pull.text!)).toMatchObject({head_repository_id: 43, base_repository_id: 42,
      head_sha: "head", base_sha: "base"});
    const saved = await t.run("github_commits", {operation: "get", ref: "head"});
    expect(JSON.parse(saved.text!)).toMatchObject({sha: "head", tree_sha: "tree", parents: ["parent"]});
  });

  it("keeps the diff cache separate from fresh PR JSON at the same URL", async () => {
    const t = make({}, [{ body: { number: 1, title: "T" } }, { text: "diff --git" }, { body: { number: 1, title: "new" } }]);
    await t.run("github_get_pr", { number: 1, include: ["diff"] });
    const r = await t.run("github_get_pr", { number: 1, include: ["diff"] });
    expect(r.text).toContain("diff --git");
    expect(r.text).toContain('"title": "new"');
    expect(t.calls).toHaveLength(3);
    expect(t.calls[1]!.accept).toBe("application/vnd.github.diff");
  });

  it("reads a file and a directory, decoding base64", async () => {
    const t = make({}, [{ body: { type: "file", path: "a.md", sha: "s", size: 2, encoding: "base64", content: Buffer.from("hi").toString("base64") } }, { body: [{ name: "a.md", path: "a.md", type: "file", size: 2, sha: "s" }] }, { body: { default_branch: "main" } }, { body: { sha: "a".repeat(40), truncated: false, tree: [{ type: "blob", path: "a.md" }, { type: "tree", path: "d" }] } }]);
    expect((await t.run("github_contents", { operation: "read", path: "a.md", ref: "main" })).text).toContain('"content": "hi"');
    expect(t.calls[0]!.url).toBe(`${R}/contents/a.md?ref=main`);
    expect((await t.run("github_contents", { operation: "read" })).text).toContain('"type": "file"');
    expect((await t.run("github_contents", { operation: "tree" })).text).toContain('"a.md"');
    expect(t.calls[3]!.url).toBe(`${R}/git/trees/main?recursive=1`);
  });

  it("pages a large recursive tree at its immutable tree SHA without splitting or losing a path", async () => {
    const sha = "a".repeat(40);
    const paths = Array.from({ length: 2800 }, (_, i) => `src/${i}/"quoted"\\\n${"目录🌱".repeat(4)}.ts`);
    const body = { sha, truncated: false, tree: [
      { type: "tree", path: "src" }, ...paths.map(path => ({ type: "blob", path })),
      { type: "commit", path: "submodule" },
    ] };
    const t = make({}, Array(20).fill({ body }));
    const found: string[] = [];
    let pages = 0;
    for (;;) {
      const result = await t.run("github_contents", { operation: "tree",
        ...(pages ? { ref: sha, tree_offset: found.length } : { ref: "main" }) });
      expect(result.isError).toBeUndefined();
      expect(result.text!.length).toBeLessThanOrEqual(40_000);
      const page = JSON.parse(result.text!);
      expect(page).toMatchObject({ tree_sha: sha, offset: found.length, total_paths: paths.length, truncated: true });
      expect(page.paths.length).toBeGreaterThan(0);
      found.push(...page.paths);
      pages++;
      if (page.next_offset === null) break;
      expect(page.next_offset).toBe(found.length);
      expect(pages).toBeLessThan(20);
    }
    expect(pages).toBeGreaterThan(2);
    expect(found).toEqual(paths);
    expect(t.calls[0]!.url).toBe(`${R}/git/trees/main?recursive=1`);
    expect(t.calls[1]!.url).toBe(`${R}/git/trees/${sha}?recursive=1`);
    expect(t.calls.every(c => c.method === "GET")).toBe(true);
  });

  it("recovers every path when the old formatter would have dropped 112089 characters", async () => {
    const sha = "1".repeat(40);
    const paths = Array.from({ length: 2000 }, (_, i) => `src/${i}/${"x".repeat(55)}.ts`);
    const old = () => JSON.stringify({ truncated: false, paths }, null, 1);
    paths[0] += "p".repeat(152089 - old().length);
    expect(old().length).toBe(152089);
    const body = { sha, truncated: false, tree: paths.map(path => ({ type: "blob", path })) };
    const t = make({}, Array(6).fill({ body }));
    const actual: string[] = [];
    for (let i = 0; i < 6; i++) {
      const result = await t.run("github_contents", { operation: "tree", ref: sha,
        ...(i ? { tree_offset: actual.length } : {}) });
      const page = JSON.parse(result.text!);
      actual.push(...page.paths);
      if (page.next_offset === null) break;
      expect(page.next_offset).toBe(actual.length);
    }
    expect(actual).toEqual(paths);
  });

  it("never treats a stale cached page as current or skips repository policy for a continuation", async () => {
    const t = make({});
    const input = { operation: "tree", ref: "d".repeat(40), tree_offset: 1 };
    expect((await t.run("github_contents", { ...input, repo: "unlisted/repo" })).isError).toBe(true);
    expect(t.calls).toHaveLength(0);
    vi.spyOn(t.proxy, "rest").mockResolvedValueOnce({
      served: "stale", data: { sha: input.ref, truncated: false, tree: ["x", "y"].map(path => ({ type: "blob", path })) },
    } as Awaited<ReturnType<GithubProxy["rest"]>>);
    const result = await t.run("github_contents", input);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("stale");
  });

  it("counts the final null offset and carries a whole path to the next page", async () => {
    const sha = "a".repeat(40);
    const paths = Array.from({ length: 200 }, (_, i) => String(i).padStart(3, "0") + "x".repeat(i < 7 ? 203 : 193));
    const body = { sha, truncated: false, tree: paths.map(path => ({ type: "blob", path })) };
    const t = make({}, [{ body }, { body }]);
    const first = await t.run("github_contents", { operation: "tree", ref: "main" });
    expect(first.text!.length).toBeLessThanOrEqual(40_000);
    const page = JSON.parse(first.text!);
    expect(page.next_offset).toBe(199);
    const last = await t.run("github_contents", { operation: "tree", ref: page.tree_sha, tree_offset: page.next_offset });
    expect([...page.paths, ...JSON.parse(last.text!).paths]).toEqual(paths);
  });

  it("checks duplicate paths across the entire tree and preserves case-sensitive names", async () => {
    const body = { sha: "1".repeat(40), truncated: false, tree: ["A", "a"].map(path => ({ path, type: "blob" })) };
    const t = make({}, [{ body }, { body: { ...body, tree: [...body.tree, body.tree[0]] } }]);
    const call = () => t.run("github_contents", { operation: "tree", ref: "main" });
    expect(JSON.parse((await call()).text!).paths).toEqual(["A", "a"]);
    expect((await call()).isError).toBe(true);
  });

  it("rejects ambiguous JSON, stale headers and partial responses on both tree reads", async () => {
    const body = { default_branch: "main", sha: "c".repeat(40), truncated: false, tree: [] };
    const replies: Reply[] = [
      { body, status: 206 }, { body, headers: { "content-range": "items 0-0/2" } },
      { body, headers: { age: "300" } }, { body, headers: { warning: "110 stale" } },
      { body: { ...body, partial: true } }, { raw: '{"truncated":true,' + JSON.stringify(body).slice(1) },
    ];
    for (const reply of replies) {
      for (const ref of [undefined, "main"]) {
        const t = make({}, [reply, { body }]);
        expect((await t.run("github_contents", { operation: "tree", ref })).isError).toBe(true);
        expect(t.calls).toHaveLength(1);
      }
    }
  });

  it.each([{ default_branch: "not..valid" }, { default_branch: "main", full_name: "other/name" }])(
    "stops before the tree on mismatched or invalid default branch metadata %#", async body => {
      const t = make({}, [{ body }]);
      expect((await t.run("github_contents", { operation: "tree" })).isError).toBe(true);
      expect(t.calls).toHaveLength(1);
    });

  it("stops at a rate-limited default branch instead of reusing a cached value", async () => {
    const t = make({ cacheTtlSeconds: 60 }, [{ body: { default_branch: "old" } },
      { status: 429, headers: { "retry-after": "0" } }]);
    await t.run("github_repo_info", {});
    const result = await t.run("github_contents", { operation: "tree" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/rate limit/i);
    expect(t.calls.map(c => c.url)).toEqual([R, R]);
  });

  it("returns an explicit complete empty tree", async () => {
    const sha = "b".repeat(40);
    const t = make({}, [{ body: { sha, truncated: false, tree: [] } }]);
    const result = await t.run("github_contents", { operation: "tree", ref: "main" });
    expect(JSON.parse(result.text!)).toEqual({ tree_sha: sha, offset: 0, total_paths: 0, paths: [], truncated: false, next_offset: null });
  });

  it.each([
    { truncated: true }, { truncated: null }, { incomplete: true }, { sha: "" }, { tree: null },
    { tree: [{ type: "blob" }] }, { tree: [{ type: "unknown", path: "x" }] },
    { tree: [{ type: "blob", path: "a".repeat(40_000) }] },
  ])("rejects incomplete or unrepresentable trees %#", async overrides => {
    const t = make({}, [{ body: { sha: "c".repeat(40), tree: [], truncated: false, ...overrides } }]);
    const result = await t.run("github_contents", { operation: "tree", ref: "main" });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain('"paths"');
    expect(t.calls).toHaveLength(1);
  });

  it("rejects unpinned continuation before a read, and rejects drift and past-end offsets", async () => {
    const sha = "d".repeat(40);
    const body = { sha, truncated: false, tree: [{ type: "blob", path: "x" }, { type: "blob", path: "y" }] };
    const t = make({}, [{ body }, { body }]);
    const next = { operation: "tree", tree_offset: 1 };
    expect((await t.run("github_contents", next)).isError).toBe(true);
    expect((await t.run("github_contents", { ...next, ref: "main" })).isError).toBe(true);
    expect(t.calls).toHaveLength(0);
    expect((await t.run("github_contents", { ...next, ref: "e".repeat(40) })).isError).toBe(true);
    expect((await t.run("github_contents", { ...next, ref: sha, tree_offset: 2 })).isError).toBe(true);
  });

  it("writes, deletes and branches with the declared actions", async () => {
    const t = make(full, [{ status: 201, body: { content: { path: "a.txt", sha: "n" }, commit: { sha: "c", html_url: "u" } } }, { body: { commit: { sha: "d" } } }, { body: { default_branch: "main" } }, { body: { object: { sha: "9".repeat(40) } } }, { status: 201, body: {} }]);
    await t.run("github_contents", { operation: "write", path: "dir/a.txt", content: "hello", message: "add", branch: "b" });
    expect(t.calls[0]).toMatchObject({ method: "PUT", url: `${R}/contents/dir/a.txt` });
    expect(JSON.parse(t.calls[0]!.body!)).toEqual({ message: "add", content: Buffer.from("hello").toString("base64"), branch: "b" });
    await t.run("github_contents", { operation: "delete", path: "a.txt", sha: "s", message: "rm" });
    expect(t.calls[1]).toMatchObject({ method: "DELETE" });
    const r = await t.run("github_contents", { operation: "create_branch", branch: "new" });
    expect(r.text).toContain("Created branch new");
    expect(t.calls[3]!.url).toBe(`${R}/git/ref/heads/main`);
    expect(t.calls[4]).toMatchObject({ method: "POST", url: `${R}/git/refs` });
    expect(JSON.parse(t.calls[4]!.body!)).toEqual({ ref: "refs/heads/new", sha: "9".repeat(40) });
  });

  it("write_file can be denied alone while the PR workflow preset allows branches", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") }, [{ body: { default_branch: "main" } }, { body: { object: { sha: "1" } } }, { body: {} }]);
    expect((await t.run("github_contents", { operation: "write", path: "a", content: "x", message: "m" })).text).toMatch(/Write file.*not allowed/);
    expect((await t.run("github_contents", { operation: "create_branch", branch: "n" })).isError).toBeUndefined();
  });
});

describe("issues and pull requests", () => {
  it("github_update_issue makes one call per part", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") });
    const r = await t.run("github_update_issue", { number: 7, state: "closed", state_reason: "not_planned", add_labels: ["bug"], remove_labels: ["a b"], add_assignees: ["bob"], remove_assignees: ["al"], lock: "lock", lock_reason: "resolved" });
    expect(r.isError).toBeUndefined();
    expect(t.calls.map((c) => `${c.method} ${c.url.replace(R, "")}`)).toEqual(["PATCH /issues/7", "POST /issues/7/labels", "DELETE /issues/7/labels/a%20b", "POST /issues/7/assignees", "DELETE /issues/7/assignees", "PUT /issues/7/lock"]);
    expect(JSON.parse(t.calls[0]!.body!)).toEqual({ state: "closed", state_reason: "not_planned" });
    expect((await t.run("github_update_issue", { number: 7 })).text).toMatch(/Nothing to change/);
  });

  it("marks a PR ready through GraphQL with the node id of the PR", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") }, [{ body: { node_id: "PR_1" } }, { body: { data: { markPullRequestReadyForReview: { pullRequest: { number: 3, isDraft: false } } } } }]);
    const r = await t.run("github_pr_manage", { operation: "ready", number: 3 });
    expect(r.text).toContain('"isDraft": false');
    expect(gqlBody(t.calls[1]!).query).toContain("markPullRequestReadyForReview");
    expect(gqlBody(t.calls[1]!).variables).toEqual({ input: { pullRequestId: "PR_1" } });
  });

  it("auto-merge needs the merge action; pr_workflow does not have it", async () => {
    const prNode = { body: { data: { repository: { pullRequest: { id: "PR_1", number: 3, state: "OPEN", baseRefName: "main" } } } } };
    const denied = make({ policy: presetPolicy("pr_workflow") }, [prNode, { body: { data: { repository: { mergeQueue: null } } } }]);
    expect((await denied.run("github_pr_manage", { operation: "auto_merge", number: 3 })).text).toMatch(/"Merge" is not allowed/);
  });

  const node = (extra: Record<string, unknown> = {}) => ({ body: { data: { repository: { pullRequest: { id: "PR_1", number: 3, state: "OPEN", baseRefName: "main", ...extra } } } } });
  const noQueue = { body: { data: { repository: { mergeQueue: null } } } };
  const hasQueue = { body: { data: { repository: { mergeQueue: { id: "MQ" } } } } };
  const ok = { body: { data: {} } };

  it("auto_merge without a queue enables auto-merge and reports it", async () => {
    const t = make(full, [node(), noQueue, ok, node({ autoMergeRequest: { mergeMethod: "SQUASH", enabledBy: { login: "bot" } } })]);
    const r = JSON.parse(((await t.run("github_pr_manage", { operation: "auto_merge", number: 3, merge_method: "squash" }))).text!);
    expect(gqlBody(t.calls[2]!).query).toContain("enablePullRequestAutoMerge");
    expect(gqlBody(t.calls[2]!).variables.input).toEqual({ pullRequestId: "PR_1", mergeMethod: "SQUASH" });
    expect(r).toEqual({ number: 3, queued: true, auto_merge: { enabled: true, method: "squash", enabled_by: "bot" }, merge_queue: { state: "NOT_QUEUED" }, merged: false });
  });

  it("auto_merge enqueues when the base branch has a merge queue", async () => {
    const t = make(full, [node(), hasQueue, ok, node({ isInMergeQueue: true, mergeQueueEntry: { state: "AWAITING_CHECKS", position: 2, estimatedTimeToMerge: 300 } })]);
    const r = JSON.parse(((await t.run("github_pr_manage", { operation: "auto_merge", number: 3 }))).text!);
    expect(gqlBody(t.calls[2]!).query).toContain("enqueuePullRequest");
    expect(r).toMatchObject({ queued: true, merged: false, auto_merge: { enabled: false, method: null }, merge_queue: { state: "AWAITING_CHECKS", position: 2, estimated_time_to_merge: 300 } });
    expect(r.reason).toBeUndefined();
  });

  it("auto_merge says why a pull request was not queued", async () => {
    const refused = { body: { errors: [{ message: "Pull request is not mergeable" }] } };
    const t = make(full, [node(), hasQueue, refused, node({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" })]);
    const r = JSON.parse(((await t.run("github_pr_manage", { operation: "auto_merge", number: 3 }))).text!);
    expect(r).toMatchObject({ queued: false, merged: false });
    expect(r.reason).toMatch(/not mergeable/);
    const failing = { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "build", conclusion: "FAILURE" }] } } } }] } };
    const t2 = make(full, [node(failing), hasQueue, ok, node(failing)]);
    expect(JSON.parse(((await t2.run("github_pr_manage", { operation: "auto_merge", number: 3 }))).text!).reason).toMatch(/failing: build/);
    const t3 = make(full, [node({ mergeStateStatus: "DIRTY" }), hasQueue, ok, node({ mergeStateStatus: "DIRTY" })]);
    expect(JSON.parse(((await t3.run("github_pr_manage", { operation: "auto_merge", number: 3 }))).text!).reason).toMatch(/conflicts/);
    const t4 = make(full, [node({ merged: true, mergedAt: "2026-01-01T00:00:00Z" })]);
    expect(JSON.parse(((await t4.run("github_pr_manage", { operation: "auto_merge", number: 3 }))).text!)).toMatchObject({ queued: false, merged: true });
    expect(t4.calls).toHaveLength(1);
  });

  it("disable_auto_merge reports the state afterwards", async () => {
    const t = make(full, [node({ autoMergeRequest: { mergeMethod: "MERGE" } }), ok, node({ mergeStateStatus: "CLEAN" })]);
    const r = JSON.parse(((await t.run("github_pr_manage", { operation: "disable_auto_merge", number: 3 }))).text!);
    expect(gqlBody(t.calls[1]!).query).toContain("disablePullRequestAutoMerge");
    expect(r).toMatchObject({ queued: false, auto_merge: { enabled: false } });
  });

  const sha = "a".repeat(40), base = "b".repeat(40), repo = { id: 42, full_name: "Acme/Web" };
  const rest = { number: 7, node_id: "PR", state: "open", draft: false, merged: false, merged_at: null, auto_merge: null,
    head: { repo, ref: "feat/x", sha }, base: { repo, ref: "main", sha: base } };
  const entry = { id: "ENTRY", pullRequest: { id: "PR" }, state: "QUEUED", position: 1, estimatedTimeToMerge: null };
  function graph(patch = {}) {
    return { data: { repository: { databaseId: 42, nameWithOwner: "acme/web", mergeQueue: { id: "MQ" }, pullRequest: {
      id: "PR", number: 7, state: "OPEN", merged: false, mergedAt: null, isDraft: false, autoMergeRequest: null,
      headRepository: { databaseId: 42 }, headRefName: "feat/x", headRefOid: sha, baseRefName: "main", baseRefOid: base,
      isInMergeQueue: true, mergeQueueEntry: entry, commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, ...patch,
    } } } };
  }

  it("reads fresh sibling pins and distinguishes a replacement at the same position from the enqueue receipt", async () => {
    const t = make({ cacheTtlSeconds: 60 }, [
      { body: rest }, { body: graph() },
      { body: rest }, { body: graph({ mergeQueueEntry: { ...entry, id: "REPLACEMENT" } }) },
      { body: rest }, { body: graph({ isInMergeQueue: false, mergeQueueEntry: null }) },
    ]);
    const read = async () => JSON.parse((await t.run("github_get_pr", { number: 7 })).text!);
    expect(await read()).toMatchObject({ number: 7, pull_request_id: "PR", head_repository_id: 42, base_repository_id: 42,
      head_sha: sha, head: "feat/x", base: "main", base_sha: base, auto_merge: { enabled: false },
      merge_queue: { state: "QUEUED", position: 1, served: "upstream", queue_id: "MQ", queue_entry_id: "ENTRY" } });
    expect((await read()).merge_queue).toMatchObject({ position: 1, queue_entry_id: "REPLACEMENT" });
    expect((await read()).merge_queue).toEqual({ state: "NOT_QUEUED", served: "upstream" });
    expect(t.calls).toHaveLength(6);
    expect(gqlBody(t.calls[1]).query).toContain("mergeQueueEntry { id pullRequest { id }");
    expect(gqlBody(t.calls[1]).variables).toEqual({ owner: "acme", name: "web", number: 7, base: "main" });
    for (const [, init] of vi.mocked(t.fetchFn).mock.calls) {
      expect(init.redirect).toBe("error");
      expect(init.headers["Cache-Control"]).toContain("no-store");
    }
  });

  it("withholds membership and entry identity on incomplete, conflicting or denied reads", async () => {
    const wrongRepo = graph();
    wrongRepo.data.repository.nameWithOwner = "other/web";
    const bad: Reply[] = [
      { body: wrongRepo }, { body: { ...graph(), errors: [{ message: "partial" }] } },
      { body: { ...graph({ isInMergeQueue: false, mergeQueueEntry: null }), errors: [] } },
      { status: 401 }, { status: 403 }, { body: graph(), status: 206 },
      { body: graph(), headers: { age: "1" } }, { body: graph(), headers: { link: "next" } },
      { body: graph(), headers: { "content-range": "items 0-1/*" } },
      { raw: JSON.stringify(graph()).replace('"id":"ENTRY"', '"id":"old","id":"ENTRY"') },
      ...[{ id: "other" }, { number: 8 }, { headRepository: { databaseId: 8 } }, { mergedAt: "today" },
        { headRefName: "other" }, { headRefOid: base }, { baseRefName: "other" }, { baseRefOid: sha },
        { autoMergeRequest: {} }, { isDraft: true }, { commits: undefined }, { isInMergeQueue: false }, { isInMergeQueue: undefined },
        { mergeQueueEntry: null }, ...[{ id: "" }, { id: undefined }, { id: "MQ" }, { id: "PR" },
          { pullRequest: { id: "other" } }, { state: "UNKNOWN" }, { position: undefined }]
          .map(patch => ({ mergeQueueEntry: { ...entry, ...patch } }))].map(patch => ({ body: graph(patch) })),
    ];
    for (const reply of bad) {
      const t = make({}, [{ body: rest }, reply]);
      const r = JSON.parse((await t.run("github_get_pr", { number: 7 })).text!);
      expect(r.merge_queue).toEqual({ state: "UNKNOWN" });
      expect(t.calls).toHaveLength(2);
    }
    for (const patch of [{ node_id: undefined }, { number: 9 }, { draft: true }, { auto_merge: {} },
      { head: { ...rest.head, repo: { ...repo, id: 9 } } }, { base: { ...rest.base, sha } }]) {
      const t = make({}, [{ body: { ...rest, ...patch } }, { body: graph() }]);
      expect(JSON.parse((await t.run("github_get_pr", { number: 7 })).text!).merge_queue).toEqual({ state: "UNKNOWN" });
    }
  });

  it("github_get_pr reports merged, auto_merge and merge_queue", async () => {
    const queued = graph({ mergeQueueEntry: { ...entry, state: "UNMERGEABLE" }, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ name: "test", conclusion: "FAILURE" }, { name: "lint", conclusion: "SUCCESS" }] } } } }] } });
    const t = make({}, [{ body: rest }, { body: queued },
      { body: { ...rest, auto_merge: { merge_method: "squash", enabled_by: { login: "me" } } } }, { body: graph() }]);
    const r = JSON.parse((await t.run("github_get_pr", { number: 7 })).text!);
    expect(r).toMatchObject({ merged: false, merge_queue: { state: "UNMERGEABLE", position: 1, failing_check: ["test"] } });
    expect(JSON.parse((await t.run("github_get_pr", { number: 7 })).text!)).toMatchObject({
      auto_merge: { enabled: true, method: "squash", enabled_by: "me" }, merge_queue: { state: "UNKNOWN" } });
    const merged = { number: 3, state: "closed", merged: true, merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: sha };
    const done = make({}, [{ body: merged }]);
    const d = JSON.parse(((await done.run("github_get_pr", { number: 3 }))).text!);
    expect(d).toMatchObject({ ...merged, state: "merged", auto_merge: { enabled: false } });
    expect(d.merge_queue).toBeUndefined();
    expect(done.calls).toHaveLength(1);
    const conflict = make({}, [{ body: { ...merged, merged: false } }]);
    expect((await conflict.run("github_get_pr", { number: 3 })).isError).toBe(true);
  });

  const review = (id: number, commit_id = sha) => ({ id, commit_id, user: { login: "reviewer" },
    state: "APPROVED", submitted_at: "2026-12-29T01:00:00Z", body: "ok" });
  const readReviews = { number: 7, include: ["reviews"] };
  const reviewLink = (page: number, rel: string) => '<' + R + '/pulls/7/reviews?per_page=2&page=' + page + '>; rel="' + rel + '"';

  const filesInput = { number: 7, include: ["files"] };
  const changed = (i: number) => ({ filename: `src/${i}.ts`, status: "modified", additions: 1, deletions: 1, patch: "+".repeat(4000) });
  const prFiles = (changed_files: number) => ({ ...rest, changed_files });

  it("refuses to combine raw diffs with file inventory before reading anything", async () => {
    const t = make({});
    const result = await t.run("github_get_pr", { number: 7, include: ["diff", "files"] });
    expect(result.isError).toBe(true);
    expect(t.calls).toHaveLength(0);
  });

  it.each([
    { headRefOid: base }, { baseRefOid: sha }, { headRefName: "another" }, { baseRefName: "topic" },
    { id: "other" }, { number: 8 }, { headRepository: { databaseId: 99 } }, { state: "CLOSED" },
  ])("stops on conflicting PR pins before requesting file page %#", async conflict => {
    const t = make({}, [{ body: prFiles(1) }, { body: graph(conflict) }]);
    expect((await t.run("github_get_pr", filesInput)).isError).toBe(true);
    expect(t.calls).toHaveLength(2);
  });

  it("can read a draft fork's files without treating its queue as known", async () => {
    const main = { body: { ...prFiles(1), draft: true, head: { ...rest.head, repo: { id: 99, full_name: "fork/web" } } } };
    const t = make({}, [main, { body: graph({ isDraft: true, headRepository: { databaseId: 99 } }) }, { body: [changed(1)] }, main]);
    const result = await t.run("github_get_pr", filesInput);
    expect(JSON.parse(result.text!)).toMatchObject({ merge_queue: { state: "UNKNOWN" }, files_pagination: { complete: true } });
  });

  it("preserves complete changed paths, including both ends of a rename, when patches exceed the tool budget", async () => {
    const files = Array.from({ length: 11 }, (_, i) => changed(i));
    Object.assign(files[10], { status: "renamed", previous_filename: "old.ts" });
    const main = { body: prFiles(files.length) };
    const t = make({}, [main, { body: graph() }, { body: files }, main]);
    const result = await t.run("github_get_pr", filesInput);
    expect(result.isError).toBeUndefined();
    expect(result.text!.length).toBeLessThanOrEqual(40_000);
    const page = JSON.parse(result.text!);
    expect(page).toMatchObject({ patches_omitted: true, head_sha: sha, base_sha: base, changed_files: 11,
      files_pagination: { complete: true, page_complete: true, next_page: null } });
    expect(page.files).toEqual(files.map(({ patch, ...file }) => file));
    expect(t.calls[2].url).toBe(R + "/pulls/7/files?per_page=100&page=1");
    expect(t.calls[3].url).toBe(R + "/pulls/7");
  });

  it("marks an omitted oversized PR body and never clips a page of filenames", async () => {
    const main = { body: { ...prFiles(1), body: "x".repeat(45000) } };
    const t = make({}, [main, { body: graph() }, { body: [changed(1)] }, main]);
    const page = JSON.parse((await t.run("github_get_pr", filesInput)).text!);
    expect(page.body).toBeUndefined();
    expect(page).toMatchObject({ body_omitted: true, files: [{ filename: "src/1.ts" }] });
    const large = make({}, [main, { body: graph() }, { body: [{ ...changed(1), filename: "x".repeat(40000) }] }, main]);
    expect((await large.run("github_get_pr", filesInput)).isError).toBe(true);
  });

  it("stops a denied file read without making the final pin request", async () => {
    const t = make({}, [{ body: prFiles(1) }, { body: graph() }, { status: 403 }]);
    expect((await t.run("github_get_pr", filesInput)).isError).toBe(true);
    expect(t.calls).toHaveLength(3);
  });

  it("uses explicit file pages and the declared total, and marks shortened patch previews", async () => {
    const link = (n: number, rel: string) => `<https://api.github.com/repositories/42/pulls/7/files?page=${n}&per_page=1>; rel="${rel}"`;
    const main = { body: prFiles(2) };
    const t = make({}, [main, { body: graph() }, { body: [changed(1)], headers: { link: link(2, "next") } }, main,
      main, { body: graph() }, { body: [{ ...changed(2), patch: "x".repeat(4100) }], headers: { link: link(1, "prev") } }, main]);
    const read = async (page: number) => JSON.parse((await t.run("github_get_pr", { ...filesInput, page, per_page: 1 })).text!);
    const first = await read(1);
    expect(first.files[0]).toEqual(changed(1));
    expect(first.files_pagination).toMatchObject({ page: 1, per_page: 1, complete: false, next_page: 2, page_complete: true });
    const second = await read(2);
    expect(second.files[0]).toMatchObject({ filename: "src/2.ts", patch_truncated: true, patch: "x".repeat(4000) });
    expect(second.files_pagination).toMatchObject({ page: 2, complete: false, next_page: null, page_complete: true });
    expect(t.calls[6].url).toBe(R + "/pulls/7/files?per_page=1&page=2");
  });

  it.each([
    { total: 2, files: [changed(0)] },
    { total: 2, files: [changed(0), changed(0)] },
    { total: 1, files: [{ ...changed(0), status: "renamed" }] },
    { total: 1, files: [{ ...changed(0), partial: true }] },
    { total: 1, files: [changed(0)], link: reviewLink(2, "next") },
    { total: 1, files: [changed(0)], after: { head: { ...rest.head, sha: "c".repeat(40) } } },
    { total: 1, files: [changed(0)], after: { base: { ...rest.base, sha: "c".repeat(40) } } },
    { total: 1, files: [changed(0)], after: { changed_files: 2 } },
  ])("rejects incomplete or conflicting changed paths %#", async ({ total, files, link, after }) => {
    const t = make({}, [{ body: prFiles(total) }, { body: graph() }, { body: files, headers: link ? { link } : {} },
      { body: { ...prFiles(total), ...after } }]);
    expect((await t.run("github_get_pr", filesInput)).isError).toBe(true);
  });

  it("stops a denied queue read before includes and refuses a partial REST pin", async () => {
    const t = make({}, [{ body: rest }, { status: 403 }]);
    const r = JSON.parse((await t.run("github_get_pr", readReviews)).text!);
    expect(r.merge_queue).toEqual({ state: "UNKNOWN" });
    expect(r.merge_queue_error).toMatch(/HTTP 403.*Do not retry/);
    expect(r.reviews).toBeUndefined();
    expect(t.calls).toHaveLength(2);
    const stale = make({}, [{ body: rest, headers: { age: "1" } }]);
    expect((await stale.run("github_get_pr", readReviews)).isError).toBe(true);
    expect(stale.calls).toHaveLength(1);
  });

  it("keeps review commit IDs distinct from the current head and pages without following links", async () => {
    const t = make({}, [
      { body: rest }, { body: graph() }, { body: [review(1, base), review(2)],
        headers: { link: reviewLink(2, "next") + ", " + reviewLink(2, "last") } },
      { body: rest }, { body: graph() }, { body: [review(3)], headers: { link: reviewLink(1, "prev") } },
    ]);
    const read = async (page: number) => JSON.parse((await t.run("github_get_pr", { ...readReviews, page, per_page: 2 })).text!);
    const first = await read(1);
    expect(first.reviews).toMatchObject([{ id: 1, commit_id: base, user: "reviewer", body: "ok" }, { id: 2, commit_id: sha }]);
    expect(first.reviews_pagination).toMatchObject({ page: 1, per_page: 2, page_complete: true, next_page: 2, last_page: 2, has_more: true, complete: false });
    expect(t.calls).toHaveLength(3);
    expect((await read(2)).reviews_pagination).toMatchObject({ page: 2, page_complete: true, next_page: null, has_more: false, complete: false });
    expect(t.calls[2].url).toBe(R + "/pulls/7/reviews?per_page=2&page=1");
    expect(t.calls[5].url).toBe(R + "/pulls/7/reviews?per_page=2&page=2");
  });

  it("reads uncached review pages, keeping the original array and default size", async () => {
    const t = make({}, [1, 2].flatMap(id => [{ body: rest }, { body: graph() }, { body: [review(id)] }]));
    for (const id of [1, 2]) {
      const r = JSON.parse((await t.run("github_get_pr", readReviews)).text!);
      expect(r.reviews).toEqual([{ ...review(id), user: "reviewer" }]);
      expect(r.reviews_pagination).toMatchObject({ page: 1, per_page: 100, page_complete: true, complete: true, next_page: null });
      expect(r.merge_queue.queue_entry_id).toBe("ENTRY");
    }
    expect(t.calls).toHaveLength(6);
  });

  it("never certifies missing, duplicate, ambiguous, stale or clipped reviews", async () => {
    for (const rows of [[{ ...review(1), commit_id: undefined }], [review(1, "abc")], [review(1), review(1)],
      [{ ...review(1), pull_request_url: R + "/pulls/8" }], Array.from({ length: 100 }, (_, i) => review(i + 1))]) {
      const t = make({}, [{ body: rest }, { body: graph() }, { body: rows }]);
      const r = JSON.parse((await t.run("github_get_pr", readReviews)).text!);
      expect(r.reviews_pagination.complete).toBe(false);
      if (rows.length === 100) expect(r.reviews_pagination.has_more).toBeNull();
      else expect(r.reviews_pagination.page_complete).toBe(false);
    }
    const badPages: Reply[] = [{ status: 403 }, { body: [], headers: { age: "5" } }, { body: [], headers: { link: "invalid" } },
      { body: [], headers: { link: reviewLink(3, "next") } }, { body: [], headers: { link: reviewLink(2, "next") } },
      { body: [{ ...review(1), body: "x".repeat(41000) }] }];
    for (const reply of badPages) {
      const t = make({}, [{ body: rest }, { body: graph() }, reply]);
      expect((await t.run("github_get_pr", readReviews)).isError).toBe(true);
      expect(t.calls).toHaveLength(3);
    }
  });

  it("a direct merge refused by a merge queue tells the agent to use auto_merge", async () => {
    const t = make(full, [{ status: 405, body: { message: "Changes must be made through the merge queue" } }]);
    const r = await t.run("github_merge_pr", { number: 3 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/HTTP 405/);
    expect(r.text).toMatch(/github_pr_manage with operation auto_merge/);
    expect(r.text).toMatch(/do not retry the direct merge/);
    const other = make(full, [{ status: 405, body: { message: "Pull Request is not mergeable" } }]);
    expect((await other.run("github_merge_pr", { number: 3 })).text).not.toMatch(/auto_merge/);
  });

  it("requests reviewers, updates the branch and replies to a review comment", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") }, [{ body: { requested_reviewers: [{ login: "bob" }], requested_teams: [] } }, { status: 202, body: { message: "Updating" } }, { status: 201, body: { html_url: "u" } }, { body: {} }]);
    expect((await t.run("github_pr_manage", { operation: "request_reviewers", number: 2, reviewers: ["bob"] })).text).toContain("bob");
    expect(t.calls[0]).toMatchObject({ method: "POST", url: `${R}/pulls/2/requested_reviewers` });
    await t.run("github_pr_manage", { operation: "update_branch", number: 2, sha: "abc" });
    expect(t.calls[1]).toMatchObject({ method: "PUT", url: `${R}/pulls/2/update-branch`, body: '{"expected_head_sha":"abc"}' });
    await t.run("github_pr_manage", { operation: "reply", number: 2, comment_id: 55, body: "done" });
    expect(t.calls[2]).toMatchObject({ method: "POST", url: `${R}/pulls/2/comments/55/replies` });
    expect((await t.run("github_pr_manage", { operation: "request_reviewers", number: 2 })).text).toMatch(/needs reviewers/);
  });

  it("resolves a thread only when it belongs to that pull request", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") }, [
      { body: { data: { node: { pullRequest: { number: 9, repository: { nameWithOwner: "other/repo" } } } } } },
      { body: { data: { node: { pullRequest: { number: 2, repository: { nameWithOwner: "Acme/web" } } } } } },
      { body: { data: { resolveReviewThread: { thread: { id: "T", isResolved: true } } } } },
    ]);
    const bad = await t.run("github_pr_manage", { operation: "resolve_thread", number: 2, thread_id: "T" });
    expect(bad.text).toMatch(/not a review thread of acme\/web#2/);
    const ok = await t.run("github_pr_manage", { operation: "resolve_thread", number: 2, thread_id: "T2" });
    expect(ok.text).toContain('"isResolved": true');
    expect(gqlBody(t.calls[2]!).query).toContain("resolveReviewThread");
  });

  it("github_get_pr lists review threads and commits", async () => {
    const t = make({}, [{ body: { number: 1, title: "T" } }, { body: [{ sha: "s", commit: { message: "m\nx" }, author: { login: "bob" } }] }, { body: { data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "T1", isResolved: false, path: "a", line: 3, comments: { nodes: [{ databaseId: 5, author: { login: "bob" }, body: "fix" }] } }] } } } } } }]);
    const r = await t.run("github_get_pr", { number: 1, include: ["commits", "threads"] });
    expect(r.text).toContain('"id": "T1"');
    expect(r.text).toContain('"message": "m"');
  });

  it("edits and deletes comments", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") }, [{ body: { html_url: "u" } }, {}]);
    await t.run("github_edit_comment", { kind: "issue", comment_id: 4, operation: "edit", body: "new" });
    expect(t.calls[0]).toMatchObject({ method: "PATCH", url: `${R}/issues/comments/4` });
    await t.run("github_edit_comment", { kind: "review", comment_id: 5, operation: "delete" });
    expect(t.calls[1]).toMatchObject({ method: "DELETE", url: `${R}/pulls/comments/5` });
  });

  it("search passes sort and order", async () => {
    const t = make({}, [{ body: { total_count: 0, items: [] } }]);
    await t.run("github_search", { query: "x", repo: "acme/web", sort: "updated", order: "desc" });
    const u = new URL(t.calls[0]!.url);
    expect([u.searchParams.get("sort"), u.searchParams.get("order")]).toEqual(["updated", "desc"]);
  });

  it("github_repo_info can add the README and languages", async () => {
    const t = make({}, [{ body: { full_name: "acme/web", topics: ["a"] } }, { body: { TypeScript: 10 } }, { body: { path: "README.md", content: Buffer.from("# Hi").toString("base64") } }]);
    const r = await t.run("github_repo_info", { include: ["languages", "readme"] });
    expect(r.text).toContain('"TypeScript": 10');
    expect(r.text).toContain("# Hi");
  });
});

describe("releases", () => {
  it("lists, gets the latest or a tag, creates, edits by tag and deletes", async () => {
    const t = make(full, [
      { body: [{ id: 1, tag_name: "v1", name: "One" }] },
      { body: { id: 2, tag_name: "v2", body: "notes", assets: [{ id: 9, name: "a.zip", size: 3, download_count: 1, browser_download_url: "u" }] } },
      { body: { id: 1, tag_name: "v1" } },
      { status: 201, body: { id: 3, tag_name: "v3" } },
      { body: { id: 1 } },
      { body: { id: 1, tag_name: "v1", name: "New" } },
      {},
      {},
    ]);
    expect((await t.run("github_releases", { operation: "list" })).text).toContain('"tag": "v1"');
    expect((await t.run("github_releases", { operation: "get" })).text).toContain('"name": "a.zip"');
    expect(t.calls[1]!.url).toBe(`${R}/releases/latest`);
    await t.run("github_releases", { operation: "get", tag: "v1" });
    expect(t.calls[2]!.url).toBe(`${R}/releases/tags/v1`);
    await t.run("github_releases", { operation: "create", tag_name: "v3", generate_notes: true, draft: true });
    expect(JSON.parse(t.calls[3]!.body!)).toEqual({ tag_name: "v3", draft: true, generate_release_notes: true });
    await t.run("github_releases", { operation: "edit", tag: "v1", name: "New" });
    expect(t.calls[5]).toMatchObject({ method: "PATCH", url: `${R}/releases/1` });
    await t.run("github_releases", { operation: "delete", release_id: 1 });
    expect(t.calls[6]).toMatchObject({ method: "DELETE", url: `${R}/releases/1` });
    await t.run("github_releases", { operation: "delete_asset", asset_id: 9 });
    expect(t.calls[7]).toMatchObject({ method: "DELETE", url: `${R}/releases/assets/9` });
  });

  it("a deny rule on manage_release protects a repo under the full preset", async () => {
    const policy = presetPolicy("full", [{ id: "r", effect: "deny", repos: ["acme/web"], actions: ["manage_release"], reason: "humans release" }]);
    const t = make({ policy });
    const r = await t.run("github_releases", { operation: "create", tag_name: "v1" });
    expect(r.text).toMatch(/humans release.*Do not retry/);
    expect(t.calls).toHaveLength(0);
  });
});

describe("actions", () => {
  it("reads workflows, runs and one run with its jobs", async () => {
    const t = make({}, [{ body: { workflows: [{ id: 1, name: "CI", path: ".github/workflows/ci.yml", state: "active" }] } }, { body: { total_count: 1, workflow_runs: [{ id: 5, name: "CI", status: "completed", conclusion: "failure", head_branch: "main" }] } }, { body: { id: 5, conclusion: "failure" } }, { body: { jobs: [{ id: 8, name: "test", conclusion: "failure", steps: [{ name: "s", conclusion: "failure" }] }] } }]);
    expect((await t.run("github_actions", { operation: "list_workflows" })).text).toContain("ci.yml");
    await t.run("github_actions", { operation: "list_runs", workflow: "ci.yml", branch: "main", status: "failure" });
    expect(t.calls[1]!.url).toBe(`${R}/actions/workflows/ci.yml/runs?branch=main&status=failure&per_page=30`);
    expect((await t.run("github_actions", { operation: "get_run", run_id: 5 })).text).toContain('"name": "test"');
  });

  it("returns the end of the logs of the failed jobs", async () => {
    const log = Array.from({ length: 300 }, (_, n) => `line ${n}`).join("\n");
    const t = make({}, [{ body: { jobs: [{ id: 8, name: "test", conclusion: "failure" }, { id: 9, name: "lint", conclusion: "success" }] } }, { text: log }, { text: log }]);
    const r = await t.run("github_actions", { operation: "job_logs", run_id: 5, tail_lines: 3 });
    expect(r.text).toContain("job 8: test");
    expect(r.text).toContain("line 299");
    expect(r.text).not.toContain("line 10\n");
    expect(r.text).not.toContain("lint");
    const direct = await t.run("github_actions", { operation: "job_logs", job_id: 8, tail_lines: 2 });
    expect(direct.text).toBe("line 298\nline 299");
    expect(t.calls[1]!.url).toBe(`${R}/actions/jobs/8/logs`);
    const none = make({}, [{ body: { jobs: [{ id: 1, conclusion: "success" }] } }]);
    expect((await none.run("github_actions", { operation: "job_logs", run_id: 5 })).text).toMatch(/no failed job/);
  });

  it("re-runs, cancels, dispatches, toggles and deletes", async () => {
    const t = make(full);
    await t.run("github_actions", { operation: "rerun", run_id: 5, failed_only: true });
    await t.run("github_actions", { operation: "rerun", job_id: 8 });
    await t.run("github_actions", { operation: "cancel", run_id: 5 });
    await t.run("github_actions", { operation: "dispatch", workflow: "ci.yml", ref: "main", inputs: { a: "1" } });
    await t.run("github_actions", { operation: "disable", workflow: "ci.yml" });
    await t.run("github_actions", { operation: "delete_run", run_id: 5 });
    await t.run("github_actions", { operation: "delete_cache", key: "npm-1" });
    expect(t.calls.map((c) => `${c.method} ${c.url.replace(`${R}/actions`, "")}`)).toEqual([
      "POST /runs/5/rerun-failed-jobs", "POST /jobs/8/rerun", "POST /runs/5/cancel", "POST /workflows/ci.yml/dispatches", "PUT /workflows/ci.yml/disable", "DELETE /runs/5", "DELETE /caches?key=npm-1",
    ]);
    expect(JSON.parse(t.calls[3]!.body!)).toEqual({ ref: "main", inputs: { a: "1" } });
  });

  it("lists artifacts and caches", async () => {
    const t = make({}, [{ body: { artifacts: [{ id: 1, name: "dist", size_in_bytes: 4, expired: false }] } }, { body: { total_count: 1, actions_caches: [{ id: 2, key: "k", ref: "main", size_in_bytes: 1 }] } }]);
    expect((await t.run("github_actions", { operation: "list_artifacts", run_id: 5 })).text).toContain('"name": "dist"');
    expect(t.calls[0]!.url).toContain("/actions/runs/5/artifacts");
    expect((await t.run("github_actions", { operation: "list_caches" })).text).toContain('"key": "k"');
  });
});

describe("labels", () => {
  it("lists, creates, edits and deletes", async () => {
    const t = make({ policy: presetPolicy("pr_workflow") }, [{ body: [{ name: "bug", color: "f00" }] }, { status: 201, body: { name: "x", color: "00ff00" } }, { body: { name: "y" } }, {}]);
    expect((await t.run("github_labels", { operation: "list" })).text).toContain('"bug"');
    await t.run("github_labels", { operation: "create", name: "x", color: "#00ff00", description: "d" });
    expect(JSON.parse(t.calls[1]!.body!)).toEqual({ name: "x", color: "00ff00", description: "d" });
    await t.run("github_labels", { operation: "edit", name: "x", new_name: "y" });
    expect(t.calls[2]).toMatchObject({ method: "PATCH", url: `${R}/labels/x`, body: '{"new_name":"y"}' });
    await t.run("github_labels", { operation: "delete", name: "a b" });
    expect(t.calls[3]).toMatchObject({ method: "DELETE", url: `${R}/labels/a%20b` });
  });
});

describe("repository management", () => {
  it("creates in an organization, and refuses an owner the policy does not allow", async () => {
    const t = make({ ...full, allowedOwners: ["acme"] }, [{ status: 201, body: { full_name: "acme/new", private: true } }]);
    await t.run("github_repo_manage", { operation: "create", name: "new", owner: "acme", description: "d" });
    expect(t.calls[0]).toMatchObject({ method: "POST", url: "https://api.github.com/orgs/acme/repos" });
    expect(JSON.parse(t.calls[0]!.body!)).toEqual({ name: "new", description: "d", private: true });
    const other = await t.run("github_repo_manage", { operation: "create", name: "new", owner: "evil" });
    expect(other.text).toMatch(/Do not retry/);
    expect(t.calls).toHaveLength(1);
    const user = make({ ...full, allowedOwners: ["acme"] });
    expect((await user.run("github_repo_manage", { operation: "create", name: "mine" })).text).toMatch(/not scoped to an owner|Do not retry/);
    expect(user.calls).toHaveLength(0);
    const wild = make({ ...full, allowedOwners: ["*"] }, [{ body: {} }]);
    await wild.run("github_repo_manage", { operation: "create", name: "mine", private: false });
    expect(wild.calls[0]!.url).toBe("https://api.github.com/user/repos");
  });

  it("forks (checking the destination), edits, sets topics and syncs a fork", async () => {
    const t = make(full, [{ status: 202, body: { full_name: "acme/web2", fork: true } }, { body: { full_name: "acme/web" } }, { body: { names: ["a"] } }, { body: { merge_type: "fast-forward" } }]);
    await t.run("github_repo_manage", { operation: "fork", organization: "acme", name: "web2" });
    expect(t.calls[0]).toMatchObject({ url: `${R}/forks` });
    const evil = await t.run("github_repo_manage", { operation: "fork", organization: "evil" });
    expect(evil.text).toMatch(/Do not retry/);
    expect(t.calls).toHaveLength(1);
    const r = await t.run("github_repo_manage", { operation: "edit", description: "d", topics: ["a"] });
    expect(r.text).toContain('"topics"');
    expect(t.calls[1]).toMatchObject({ method: "PATCH", url: R });
    expect(t.calls[2]).toMatchObject({ method: "PUT", url: `${R}/topics`, body: '{"names":["a"]}' });
    await t.run("github_repo_manage", { operation: "sync_fork", branch: "main" });
    expect(t.calls[3]).toMatchObject({ method: "POST", url: `${R}/merge-upstream` });
    expect((await t.run("github_repo_manage", { operation: "edit" })).text).toMatch(/Nothing to change/);
  });
});

describe("repository settings", () => {
  const planMessage = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
  const branchRules = { operation: "branch_rules", branch: "main" };

  it("reports the exact upstream plan restriction as a typed result without a retry or fallback", async () => {
    const t = make({}, [{ status: 403, body: { message: planMessage, status: "403" } }]);
    const result = await t.run("github_repo_config", branchRules);
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.text!)).toEqual({
      status: "plan_unavailable",
      message: "Branch rules are unavailable for this repository's plan or visibility.",
    });
    expect(t.calls).toEqual([{ method: "GET", url: `${R}/rules/branches/main?per_page=30` }]);
  });

  it("preserves an empty branch rules array", async () => {
    const t = make({}, [{ body: [] }]);
    expect(await t.run("github_repo_config", branchRules)).toEqual({ text: "[]" });
  });

  it.each([
    { status: 403, body: { message: "Resource not accessible by integration" } },
    { status: 403, body: { message: `Forbidden. ${planMessage}` } },
    { status: 403, text: planMessage },
    { status: 404, body: { message: planMessage } },
  ])("keeps a nonmatching upstream response as an error (%j)", async (reply) => {
    const t = make({}, [reply]);
    const result = await t.run("github_repo_config", branchRules);
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining(`HTTP ${reply.status}`) });
    expect(t.calls).toHaveLength(1);
  });

  it("keeps the same upstream 403 as an error for other operations", async () => {
    const t = make({}, [{ status: 403, body: { message: planMessage } }]);
    expect(await t.run("github_repo_config", { operation: "branch_protection", branch: "main" }))
      .toMatchObject({ isError: true, text: expect.stringContaining("HTTP 403") });
    expect(t.calls).toHaveLength(1);
  });

  it("keeps a proxy denial as an error and does not call GitHub", async () => {
    const t = make({ allowedOwners: [] });
    expect(await t.run("github_repo_config", branchRules))
      .toMatchObject({ isError: true, text: expect.stringContaining("Do not retry") });
    expect(t.calls).toHaveLength(0);
  });

  it("reads rulesets, protection, environments and deploy keys", async () => {
    const t = make({}, [{ body: [{ id: 1, name: "main", target: "branch", enforcement: "active" }] }, { body: { id: 1, rules: [] } }, { body: [{ type: "pull_request" }] }, { body: { required_status_checks: {} } }, { body: { environments: [{ name: "prod", protection_rules: [{ type: "required_reviewers" }] }] } }, { body: [{ id: 1, title: "ci", read_only: true, key: "ssh-rsa AAA" }] }]);
    expect((await t.run("github_repo_config", { operation: "rulesets" })).text).toContain('"enforcement": "active"');
    await t.run("github_repo_config", { operation: "ruleset", ruleset_id: 1 });
    expect(t.calls[1]!.url).toBe(`${R}/rulesets/1`);
    await t.run("github_repo_config", { operation: "branch_rules", branch: "feat/x" });
    expect(t.calls[2]!.url).toContain(`${R}/rules/branches/feat/x`);
    await t.run("github_repo_config", { operation: "branch_protection", branch: "main" });
    expect(t.calls[3]!.url).toBe(`${R}/branches/main/protection`);
    expect((await t.run("github_repo_config", { operation: "environments" })).text).toContain("required_reviewers");
    const keys = await t.run("github_repo_config", { operation: "deploy_keys" });
    expect(keys.text).toContain('"title": "ci"');
    expect(keys.text).not.toContain("ssh-rsa");
  });

  it("lists secret names without anything else, and variables with values", async () => {
    const t = make({}, [{ body: { total_count: 1, secrets: [{ name: "TOKEN", created_at: "c", updated_at: "u", value: "leak", encrypted_value: "leak" }] } }, { body: { total_count: 1, variables: [{ name: "A", value: "1", updated_at: "u" }] } }, { body: { total_count: 0, secrets: [] } }]);
    const s = await t.run("github_repo_config", { operation: "secrets" });
    expect(s.text).toContain("TOKEN");
    expect(s.text).not.toContain("leak");
    expect((await t.run("github_repo_config", { operation: "variables" })).text).toContain('"value": "1"');
    await t.run("github_repo_config", { operation: "secrets", org: "acme" });
    expect(t.calls[2]!.url).toBe("https://api.github.com/orgs/acme/actions/secrets?per_page=30");
  });

  it("sets a variable (creating, then updating on conflict) and deletes variables and secrets", async () => {
    const t = make(full, [{ status: 409, body: { message: "Already exists" } }, {}, {}, {}, { status: 201 }]);
    expect((await t.run("github_repo_config", { operation: "set_variable", name: "A", value: "2" })).text).toBe("Updated variable A.");
    expect(t.calls.map((c) => `${c.method} ${c.url.replace(R, "")}`)).toEqual(["POST /actions/variables", "PATCH /actions/variables/A"]);
    await t.run("github_repo_config", { operation: "delete_variable", name: "A", environment: "prod" });
    expect(t.calls[2]).toMatchObject({ method: "DELETE", url: `${R}/environments/prod/variables/A` });
    await t.run("github_repo_config", { operation: "delete_secret", name: "S", org: "acme" });
    expect(t.calls[3]).toMatchObject({ method: "DELETE", url: "https://api.github.com/orgs/acme/actions/secrets/S" });
    await t.run("github_repo_config", { operation: "set_variable", name: "O", value: "1", org: "acme" });
    expect(JSON.parse(t.calls[4]!.body!)).toEqual({ name: "O", value: "1", visibility: "private" });
  });
});

describe("account, notifications and gists", () => {
  const wild = { allowedOwners: ["*"] };
  it("reads users, orgs and repositories (falling back from org to user)", async () => {
    const t = make({}, [{ body: { login: "bob", type: "User" } }, { body: { login: "acme", description: "d" } }, { status: 404, body: {} }, { body: [{ full_name: "bob/x" }] }, { body: [{ login: "al" }] }, { body: [{ slug: "core", name: "Core" }] }]);
    expect((await t.run("github_account", { operation: "user", owner: "acme" })).text).toContain("bob");
    await t.run("github_account", { operation: "org", owner: "acme" });
    expect((await t.run("github_account", { operation: "list_repos", owner: "acme" })).text).toContain("bob/x");
    expect(t.calls.slice(2).map((c) => c.url)).toEqual(["https://api.github.com/orgs/acme/repos?per_page=30", "https://api.github.com/users/acme/repos?per_page=30"]);
    expect((await t.run("github_account", { operation: "org_members", owner: "acme" })).text).toContain("al");
    expect((await t.run("github_account", { operation: "org_teams", owner: "acme" })).text).toContain("core");
  });

  it("account level reads need the * owner; with it they work", async () => {
    const restricted = make({}, []);
    for (const operation of ["my_orgs", "notifications"]) {
      const r = await restricted.run("github_account", { operation });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/Do not retry/);
    }
    expect(restricted.calls).toHaveLength(0);
    const t = make(wild, [{ body: { login: "me" } }, { body: ["acme"].map((login) => ({ login })) }, { body: [{ id: "1", reason: "mention", unread: true, repository: { full_name: "acme/web" }, subject: { title: "T", type: "PullRequest" } }] }, { body: [] }]);
    expect((await t.run("github_account", { operation: "me" })).text).toContain('"login": "me"');
    await t.run("github_account", { operation: "my_orgs" });
    expect((await t.run("github_account", { operation: "notifications", participating: true })).text).toContain('"reason": "mention"');
    expect(t.calls[2]!.url).toBe("https://api.github.com/notifications?participating=true&per_page=30");
    await t.run("github_account", { operation: "notifications", repo: "acme/web", all: true });
    expect(t.calls[3]!.url).toBe(`${R}/notifications?all=true&per_page=30`);
  });

  it("marks notifications read under Manage notifications", async () => {
    const t = make({ ...wild, policy: presetPolicy("pr_workflow") }, [{}, {}]);
    await t.run("github_account", { operation: "mark_read", thread_id: "7" });
    expect(t.calls[0]).toMatchObject({ method: "PATCH", url: "https://api.github.com/notifications/threads/7" });
    await t.run("github_account", { operation: "mark_read", repo: "acme/web" });
    expect(t.calls[1]).toMatchObject({ method: "PUT", url: `${R}/notifications` });
  });

  it("lists, reads, creates, edits and deletes gists", async () => {
    const t = make({ ...wild, ...full }, [{ body: [{ id: "g1", description: "d", files: { "a.txt": {} } }] }, { body: { id: "g1", files: { "a.txt": { content: "hi" } } } }, { status: 201, body: { id: "g2", files: {} } }, { body: { id: "g1", files: {} } }, {}]);
    expect((await t.run("github_gists", { operation: "list" })).text).toContain('"g1"');
    expect((await t.run("github_gists", { operation: "get", id: "g1" })).text).toContain('"a.txt": "hi"');
    await t.run("github_gists", { operation: "create", files: { "b.md": "x" }, description: "d" });
    expect(JSON.parse(t.calls[2]!.body!)).toEqual({ files: { "b.md": { content: "x" } }, description: "d", public: false });
    await t.run("github_gists", { operation: "edit", id: "g1", files: { "a.txt": null, "c.txt": "y" } });
    expect(JSON.parse(t.calls[3]!.body!)).toEqual({ files: { "a.txt": null, "c.txt": { content: "y" } } });
    await t.run("github_gists", { operation: "delete", id: "g1" });
    expect(t.calls[4]).toMatchObject({ method: "DELETE", url: "https://api.github.com/gists/g1" });
  });
});

describe("projects", () => {
  const project = { id: "P1", number: 3, title: "Roadmap", fields: { nodes: [{ id: "F1", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "O1", name: "Todo" }, { id: "O2", name: "Done" }] }, { id: "F2", name: "Points", dataType: "NUMBER" }] } };
  const view = { body: { data: { owner: { projectV2: project } } } };

  it("lists, views and reads items, scoped to the owner", async () => {
    const t = make({}, [{ body: { data: { owner: { projectsV2: { nodes: [{ number: 3, title: "Roadmap" }] } } } } }, view, { body: { data: { owner: { projectV2: { items: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [{ id: "I1", type: "ISSUE", content: { number: 1, title: "T", repository: { nameWithOwner: "acme/web" } }, fieldValues: { nodes: [{ name: "Todo", field: { name: "Status" } }, {}] } }] } } } } } }]);
    expect((await t.run("github_project", { operation: "list", owner: "acme" })).text).toContain("Roadmap");
    expect((await t.run("github_project", { operation: "view", owner: "acme", number: 3 })).text).toContain('"Done"');
    const items = JSON.parse((await t.run("github_project", { operation: "items", owner: "acme", number: 3 })).text!);
    expect(items.next).toBe("c");
    expect(items.items[0]).toMatchObject({ id: "I1", repository: "acme/web", values: { Status: "Todo" } });
    expect(gqlBody(t.calls[0]!).variables).toEqual({ login: "acme" });
    const other = await make({}).run("github_project", { operation: "list", owner: "evil" });
    expect(other.text).toMatch(/Do not retry/);
  });

  it("adds an item by the node id of the issue and sets fields", async () => {
    const t = make(full, [view, { body: { node_id: "I_1" } }, { body: { data: { addProjectV2ItemById: { item: { id: "IT1" } } } } }, view, { body: { data: {} } }, view, { body: { data: {} } }]);
    const added = await t.run("github_project", { operation: "add_item", owner: "acme", number: 3, repo: "acme/web", issue_number: 8 });
    expect(added.text).toContain("item IT1");
    expect(gqlBody(t.calls[2]!).variables).toEqual({ input: { projectId: "P1", contentId: "I_1" } });
    await t.run("github_project", { operation: "set_field", owner: "acme", number: 3, item_id: "IT1", field: "status", value: "done" });
    expect(gqlBody(t.calls[4]!).variables.input).toEqual({ projectId: "P1", itemId: "IT1", fieldId: "F1", value: { singleSelectOptionId: "O2" } });
    await t.run("github_project", { operation: "set_field", owner: "acme", number: 3, item_id: "IT1", field: "Points", value: 5 });
    expect(gqlBody(t.calls[6]!).variables.input.value).toEqual({ number: 5 });
    const bad = make(full, [view]);
    expect((await bad.run("github_project", { operation: "set_field", owner: "acme", number: 3, item_id: "IT1", field: "Status", value: "Nope" })).text).toMatch(/not an option.*Todo, Done/);
  });

  it("a write invalidates the cached project reads", async () => {
    const t = make(full, [view, { body: { data: {} } }, view]);
    await t.run("github_project", { operation: "view", owner: "acme", number: 3 });
    await t.run("github_project", { operation: "view", owner: "acme", number: 3 });
    expect(t.calls).toHaveLength(1);
    await t.run("github_project", { operation: "set_field", owner: "acme", number: 3, item_id: "I", field: "Points", value: 1 });
    await t.run("github_project", { operation: "view", owner: "acme", number: 3 });
    expect(t.calls).toHaveLength(3);
  });
});

describe("cache invalidation of writes", () => {
  it("a label write drops the cached list of that repository", async () => {
    const t = make({ policy: presetPolicy("pr_workflow"), cacheTtlSeconds: 60 }, [{ body: [{ name: "a" }] }, { body: { name: "b" } }, { body: [{ name: "a" }, { name: "b" }] }]);
    await t.run("github_labels", { operation: "list" });
    await t.run("github_labels", { operation: "list" });
    expect(t.calls).toHaveLength(1);
    await t.run("github_labels", { operation: "create", name: "b" });
    await t.run("github_labels", { operation: "list" });
    expect(t.calls).toHaveLength(3);
  });
});
