import { createHash } from "node:crypto";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { defaultConfig, presetPolicy } from "../shared/config";
import { ActivityLog } from "./activity";
import type { FetchFn } from "./auth";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { queueRead, reviewedQueue } from "./reviewed-queue";
import { createRuntime } from "./runtime";
import type { Call } from "./toolkit";
import { buildTools } from "./tools";

vi.mock("./runtime", () => ({ createRuntime: vi.fn(), nodeFetch: vi.fn() }));

const sha = "a".repeat(40);
const queue_binding = createHash("sha256").update(JSON.stringify(["app", "11", "12"])).digest("hex");
const pull = { repo: "acme/web", number: 7 };
const reviewed = { ...pull, reviewed_queue: true, include: ["reviews"] };
const enqueue = { operation: "enqueue", ...pull, base: "main", sha, queue_binding };
const dequeue = { ...enqueue, operation: "dequeue", queue_entry_id: "ENTRY" };
const repo = { id: 1, full_name: "Acme/Web" };
const rest = { number: 7, node_id: "PR", state: "open", draft: false, merged: false, merged_at: null, auto_merge: null,
  head: { repo, ref: "feature", sha }, base: { repo, ref: "main", sha: "b".repeat(40) } };

type Reply = { status: number; body: any; headers: Record<string, string>; raw?: string };
function fixture(change?: (step: number, reply: Reply) => void) {
  const config = defaultConfig();
  config.activeSource = "app";
  config.allowedOwners = ["acme"];
  config.policy.defaultAllow = ["read", "merge"];
  config.fallbackOnRateLimit = true;
  const app = { id: "app", appId: "11", installationId: "12", label: "", organization: "acme", owners: [], default: true };
  const cli = vi.fn(async () => "alternate");
  const token = vi.fn(async () => "active");
  const source = { id: "app" as const, configured: () => true, token, invalidate() {} };
  const apps = [app];
  const calls: { url: string; method: string; query: string; variables: any; redirect?: string; headers: Record<string, string> }[] = [];
  let queued = false;
  const fetch: FetchFn = async (url, init) => {
    const { query, variables } = init.body ? JSON.parse(init.body) : { query: "", variables: {} };
    calls.push({ url, method: init.method, query, variables, headers: init.headers, redirect: init.redirect });
    const clientMutationId = variables.input?.clientMutationId;
    let data;
    if (query.includes("enqueuePullRequest")) {
      queued = true;
      data = { enqueuePullRequest: { clientMutationId, mergeQueueEntry: { id: "ENTRY", pullRequest: { id: "PR" } } } };
    } else if (query.includes("dequeuePullRequest")) {
      queued = false;
      data = { dequeuePullRequest: { clientMutationId } };
    } else {
      data = { repository: { databaseId: 1, nameWithOwner: "Acme/Web", mergeQueue: { id: "MQ" }, pullRequest: {
        id: "PR", number: 7, state: "OPEN", isDraft: false, merged: false, mergedAt: null, autoMergeRequest: null,
        headRepository: { databaseId: 1 }, headRefName: "feature", headRefOid: sha, baseRefName: "main", baseRefOid: "b".repeat(40),
        isInMergeQueue: queued, mergeQueueEntry: queued ? { id: "ENTRY" } : null,
        ...(query.includes("PrQueue") ? {
          commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
          mergeQueueEntry: queued ? { id: "ENTRY", pullRequest: { id: "PR" }, state: "QUEUED", position: 1, estimatedTimeToMerge: null } : null,
        } : {}),
      } } };
    }
    const reply: Reply = { status: 200, body: { data }, headers: { "content-type": "application/json" } };
    if (init.method === "GET") reply.body = url.endsWith("/pulls/7") ? { ...rest } : [];
    change?.(calls.length, reply);
    return { status: reply.status, headers: { get: k => reply.headers[k] ?? null },
      text: async () => reply.raw ?? JSON.stringify(reply.body) };
  };
  const cache = new ResponseCache();
  const cached = vi.spyOn(cache, "get");
  const proxy = new GithubProxy({
    config: () => config, fetch, cache, tracker: new RateLimitTracker(), activity: new ActivityLog(),
    gh: { id: "gh", configured: () => true, token: cli, invalidate() {} },
    apps: { list: () => apps, source: () => source },
  });
  const lifetime = new AbortController(), controller = new AbortController();
  const tools = buildTools({ proxy, softRule: false, publisher: { lifetime: lifetime.signal, store: {} as never, now: Date.now } });
  const tool = tools.find(t => t.name === "github_pr_manage")!;
  const get = tools.find(t => t.name === "github_get_pr")!;
  const context = (id = "owner", workspaceId: string | null = "workspace") => ({
    agent: { id, workspaceId, provider: "test", title: null, parentAgentId: null, cwd: "/", background: false, metadata: {} },
    signal: controller.signal, paseo: {} as never,
  });
  const run = (args: unknown, id?: string, workspaceId?: string | null) => tool.execute(tool.input.parse(args), context(id, workspaceId));
  const read = (args: unknown = reviewed, ctx = context()) => get.execute(get.input.parse(args), ctx);
  const call = (tool: string): Call => ({ ctx: { agentId: "owner", agentTitle: "test", tool }, workspaceId: "workspace",
    lifetime: lifetime.signal, repo: async () => pull.repo });
  return { run, read, context, call, calls, config, app, apps, source, token, cli, cached, controller, lifetime, tool, proxy };
}

describe("reviewed merge queue operations", () => {
  it("advertises the atomic head check, readback and dequeue limit to the live tool consumer", () => {
    const { description } = fixture().tool;
    expect(description).toMatch(/queue_binding.*reviewed_queue=true/);
    expect(description).toMatch(/enqueue atomically.*expectedHeadOid/);
    expect(description).toMatch(/GitHub App installation.*No CLI or fallback/);
    expect(description).toMatch(/queue_entry_id.*post-mutation readback/);
    expect(description).toMatch(/PR ID only.*dequeue is not atomic/);
  });

  it("binds the PR, queue, reviews and both receipts to one explicit installation", async () => {
    const t = fixture((step, r) => {
      if (step === 3) r.body = [{ id: 8, user: { login: "reviewer" }, state: "APPROVED", commit_id: sha,
        submitted_at: "2026-12-29T01:00:00Z" }];
    });
    t.config.policy = presetPolicy("read_only");
    const read = JSON.parse((await t.read()).text!);
    expect(read).toMatchObject({ queue_binding, merge_queue: { state: "NOT_QUEUED" },
      reviews: [{ id: 8, commit_id: sha }], reviews_pagination: { complete: true } });
    expect(read.evidenceIdentity).toBeUndefined();
    expect(t.calls.map(c => c.method)).toEqual(["GET", "POST", "GET"]);
    expect(t.calls[2].url).toMatch(/\/pulls\/7\/reviews\?per_page=100&page=1$/);
    t.config.policy.defaultAllow = ["read", "merge"];
    const receipt = JSON.parse((await t.run({ ...enqueue, queue_binding: read.queue_binding })).text!);
    expect(receipt.queue_binding).toBe(queue_binding);
    expect(JSON.parse((await t.read()).text!)).toMatchObject({ queue_binding, merge_queue: { queue_entry_id: receipt.queue_entry_id } });
    expect(JSON.parse((await t.run({ ...dequeue, queue_binding: receipt.queue_binding })).text!)).toMatchObject({ queue_binding, queued: false });
    expect(t.calls).toHaveLength(12);
    expect(t.calls.every(c => c.redirect === "error" && c.headers["Cache-Control"].includes("no-store"))).toBe(true);
    expect(t.token).toHaveBeenCalledTimes(12);
    for (let n = 1; n <= 12; n++) expect(t.token).toHaveBeenNthCalledWith(n, true, { appId: "11", installationId: "12" });
    expect(t.cli).not.toHaveBeenCalled();
    expect(t.cached).not.toHaveBeenCalled();
  });

  it("rejects a same-key App or installation replacement before acquiring a writer token", async () => {
    for (const field of ["appId", "installationId"] as const) {
      const t = fixture();
      const first = JSON.parse((await t.read()).text!);
      t.app[field] = "99";
      expect((await t.run({ ...enqueue, queue_binding: first.queue_binding })).text).toMatch(/binding changed.*No mutation sent/);
      expect(t.token).toHaveBeenCalledTimes(3);
      const next = JSON.parse((await t.read()).text!);
      expect(next.queue_binding).toMatch(/^[a-f0-9]{64}$/);
      expect(next.queue_binding).not.toEqual(first.queue_binding);
      expect(t.calls).toHaveLength(6);
      expect(t.cli).not.toHaveBeenCalled();
    }
  });

  it("refuses unbound extras, CLI and default-only reads, including mixed review requests", async () => {
    const t = fixture();
    for (const extra of ["diff", "comments", "threads", "files", "commits"])
      expect((await t.read({ ...reviewed, include: ["reviews", extra] })).isError).toBe(true);
    t.app.organization = "";
    expect((await t.read()).isError).toBe(true);
    t.config.activeSource = "gh";
    expect((await t.read()).isError).toBe(true);
    expect(t.token).not.toHaveBeenCalled();
    expect(t.cli).not.toHaveBeenCalled();
    expect(t.calls).toHaveLength(0);
    expect(JSON.parse((await t.read(pull)).text!)).not.toHaveProperty("queue_binding");
    expect(t.cli).toHaveBeenCalledTimes(2);
  });

  it("stops at the first failed, cancelled or changed read with no fallback or retry", async () => {
    for (const stage of [1, 2, 3]) for (const failure of ["app", "401", "403", "429", "cleanup", "cancel", "workspace"]) {
      const t = fixture((step, r) => {
        if (step !== stage) return;
        if (failure === "app") t.app.installationId = "13";
        else if (failure === "cleanup") t.lifetime.abort();
        else if (failure === "cancel") t.controller.abort();
        else if (failure === "workspace") ctx.agent.workspaceId = "different";
        else r.status = Number(failure);
      });
      const ctx = t.context();
      expect(await t.read(reviewed, ctx)).toMatchObject({ isError: true, text: expect.stringContaining("Do not retry") });
      expect(t.calls).toHaveLength(stage);
      expect(t.cli).not.toHaveBeenCalled();
      expect(t.cached).not.toHaveBeenCalled();
    }
    const t = fixture((n, r) => { if (n === 2) r.body.data.repository.pullRequest.headRefOid = "f".repeat(40); });
    expect((await t.read()).isError).toBe(true);
    expect(t.calls).toHaveLength(2);
    const bad = fixture((n, r) => { if (n === 3) r.body = [{ id: 8 }]; });
    expect((await bad.read()).isError).toBe(true);
  });

  it("makes only the pinned REST GET and preserves the page link for reviewed checks", async () => {
    const link = '<https://fixture.invalid/?page=2>; rel="next"';
    const t = fixture((_, r) => { r.headers.link = link; });
    const call = t.call("github_checks");
    const path = `/repos/acme/web/commits/${sha}/statuses`;
    const get = queueRead(t.proxy, call, t.context(), queue_binding);
    expect(await get(path, { per_page: 100, page: 1 })).toMatchObject({ source: "app", served: "upstream", data: [], link });
    expect(t.calls[0]).toMatchObject({ method: "GET", url: "https://api.github.com" + path + "?per_page=100&page=1", redirect: "error" });
    t.app.appId = "14";
    expect(() => call.settle!()).toThrow(/authorization changed/);
    await expect(get(path, { per_page: 100, page: 2 })).rejects.toThrow(/binding changed/);
    expect(t.calls).toHaveLength(1);
    expect(t.token).toHaveBeenCalledTimes(1);
    expect(t.cached).not.toHaveBeenCalled();
    expect(t.cli).not.toHaveBeenCalled();
  });

  it("exposes the reviewed REST mergeability separately from blocked state and the test merge SHA", async () => {
    for (const mergeable of [true, false, null, undefined]) {
      const t = fixture((step, r) => {
        if (step === 1) Object.assign(r.body, { mergeable, mergeable_state: "blocked", merge_commit_sha: "f".repeat(40) });
      });
      const result = JSON.parse((await t.read({ ...pull, reviewed_queue: true })).text!);
      expect(result).toMatchObject({ queue_binding, mergeable: mergeable ?? null, mergeable_state: "blocked",
        merged: false, merge_queue: { state: "NOT_QUEUED" } });
      expect(result).not.toHaveProperty("merge_commit_sha");
    }
    for (const patch of [{ mergeable: "true" }, { mergeable_state: "dirty" }, { mergeable_state: "unknown" },
      { mergeStateStatus: "DIRTY" }, { mergeCommit: { oid: sha } }, { partial: true }]) {
      const t = fixture((_, r) => Object.assign(r.body, { mergeable: true, mergeable_state: "blocked" }, patch));
      expect((await t.read()).isError).toBe(true);
      expect(t.calls).toHaveLength(1);
    }
  });

  it("does not grant rollback from a reviewed read of an existing queue entry", async () => {
    const t = fixture((step, r) => {
      if (step === 2) Object.assign(r.body.data.repository.pullRequest, { isInMergeQueue: true,
        mergeQueueEntry: { id: "ENTRY", pullRequest: { id: "PR" }, state: "QUEUED", position: 1, estimatedTimeToMerge: null } });
    });
    const read = JSON.parse((await t.read({ ...pull, reviewed_queue: true })).text!);
    expect(read).toMatchObject({ queue_binding, merge_queue: { queue_entry_id: "ENTRY" } });
    expect((await t.run(dequeue)).text).toMatch(/No matching enqueue.*No mutation sent/);
    expect(t.calls).toHaveLength(2);
  });

  it("stops a bound read with legacy auto-merge enabled without a mutation, fallback or subsequent review", async () => {
    const t = fixture((step, r) => {
      if (step === 1) r.body.auto_merge = { merge_method: "squash", enabled_by: { login: "owner" } };
      if (step === 2) r.body.data.repository.pullRequest.autoMergeRequest = { mergeMethod: "SQUASH", enabledBy: { login: "owner" } };
    });
    expect(await t.read()).toMatchObject({ isError: true, text: expect.stringMatching(/Stop and report.*Do not retry/) });
    expect(t.calls.map(c => c.method)).toEqual(["GET", "POST"]);
    expect(t.calls[1].query).toMatch(/^query PrQueue/);
    expect(t.cli).not.toHaveBeenCalled();
  });

  const api = "https://api.github.com/repos/Acme/Web/pulls/7";
  const html = "https://github.com/acme/web/pull/7";
  const approval = { id: 8, user: { login: "reviewer" }, state: "APPROVED", commit_id: sha,
    submitted_at: "2026-12-29T01:00:00Z", url: api + "/reviews/8", pull_request_url: api,
    html_url: html + "#pullrequestreview-8", _links: { pull_request: { href: api } } };

  it("requires the same review collection and page size for every relation, including last", async () => {
    const collection = api + "/reviews";
    const next = '<' + collection + '?page=2&per_page=1>; rel="next"';
    const last = '<' + collection + '?per_page=1&page=2>; rel="last"';
    const prev = '<' + collection + '?page=1&per_page=1>; rel="prev"';
    const readPage = async (link: string, page = 1) => {
      const t = fixture((step, r) => {
        if (step === 3) {
          r.headers.link = link;
          r.body = page === 1 ? [{ ...approval, id: 6, url: api + "/reviews/6", html_url: html + "#pullrequestreview-6",
            commit_id: rest.base.sha }] : [approval];
        }
      });
      const result = await t.read({ ...reviewed, per_page: 1, page });
      expect(t.calls).toHaveLength(3);
      return result;
    };
    expect(JSON.parse((await readPage(next + ", " + last)).text!)).toMatchObject({
      reviews: [{ commit_id: rest.base.sha }], reviews_pagination: { next_page: 2, last_page: 2, page_complete: true } });
    expect(JSON.parse((await readPage(prev, 2)).text!).reviews_pagination).toMatchObject({
      has_more: null, next_page: null, page_complete: true, complete: false });
    for (const bad of [last.replace("Web", "Else"), last.replace("/7/", "/42/"), last.replace("api.github.com", "else.invalid"),
      last.replace("reviews", "comments"), last.replace("per_page=1&", ""), last.replace("per_page=1", "per_page=2"),
      last.replace("page=2", "page=2&state=all"), last.replace("page=2", "page=2#extra")])
      expect((await readPage(next + ", " + bad)).isError).toBe(true);
    expect((await readPage(next.replace("/7/", "/8/"))).isError).toBe(true);
    expect((await readPage(prev.replace("/7/", "/8/"), 2)).isError).toBe(true);
  });

  it.each([true, false])("binds numeric review links to the base repository (reviewed_queue=%s)", async reviewed_queue => {
    const collection = "https://api.github.com/repositories/1/pulls/7/reviews";
    const next = '<' + collection + '?page=2&per_page=1>; rel="next"';
    const last = '<' + collection + '?per_page=1&page=2>; rel="last"';
    const prev = '<' + collection + '?page=1&per_page=1>; rel="prev"';
    const first = '<' + collection + '?per_page=1&page=1>; rel="first"';
    const read = async (page: number, link: string) => {
      const t = fixture((_, r) => {
        if (Array.isArray(r.body)) {
          r.headers.link = link;
          r.body = [approval];
        }
      });
      const result = await t.read({ ...reviewed, reviewed_queue, page, per_page: 1 });
      expect(t.calls.filter(c => c.url.includes("/reviews")).map(c => new URL(c.url).pathname))
        .toEqual(["/repos/acme/web/pulls/7/reviews"]);
      return result;
    };
    expect(JSON.parse((await read(1, next + ", " + last)).text!).reviews_pagination)
      .toMatchObject({ next_page: 2, last_page: 2, page_complete: true });
    expect(JSON.parse((await read(2, prev + ", " + first)).text!).reviews_pagination)
      .toMatchObject({ next_page: null, has_more: null, page_complete: true, complete: false });
    for (const bad of ["/repositories/2/pulls/7", "/repositories/1/pulls/8"]) {
      const change = (link: string) => link.replace("/repositories/1/pulls/7", bad);
      expect((await read(1, change(next))).isError).toBe(true);
      expect((await read(1, next + ", " + change(last))).isError).toBe(true);
      expect((await read(2, change(prev))).isError).toBe(true);
      expect((await read(2, prev + ", " + change(first))).isError).toBe(true);
    }
  });

  it("never derives a numeric review link from the fork or an invalid base ID", async () => {
    const read = async (id: unknown, linkId: number) => {
      const t = fixture((step, r) => {
        if (step === 1) {
          r.body.base = { ...rest.base, repo: { ...repo, id } };
          r.body.head = { ...rest.head, repo: { full_name: "fork/web", id: 2 } };
        }
        if (Array.isArray(r.body)) {
          r.headers.link = `<https://api.github.com/repositories/${linkId}/pulls/7/reviews?per_page=1&page=2>; rel="next"`;
          r.body = [approval];
        }
      });
      return t.read({ ...pull, include: ["reviews"], per_page: 1 });
    };
    expect(JSON.parse((await read(1, 1)).text!).reviews_pagination.next_page).toBe(2);
    expect((await read(1, 2)).isError).toBe(true);
    for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", undefined])
      expect((await read(id, Number(id))).isError).toBe(true);
  });

  it("refuses partial approvals and conflicting PR or review links", async () => {
    for (const patch of [{ errors: ["incomplete"] }, { partial: true }, { complete: false },
      { url: api + "/reviews/9" }, { html_url: html + "#pullrequestreview-9" },
      { html_url: html.replace("/7", "/9") + "#pullrequestreview-8" }, { pull_request_url: api + "9" },
      { _links: { html: { href: html + "#pullrequestreview-9" } } }, { _links: { pull_request: { href: api + "9" } } }]) {
      const t = fixture((step, r) => { if (step === 3) r.body = [{ ...approval, ...patch }]; });
      expect(await t.read()).toMatchObject({ isError: true, text: expect.stringContaining("Do not retry") });
      expect(t.calls).toHaveLength(3);
    }
  });

  it("confirms a merged sibling only with consistent state, time and the actual merge commit", async () => {
    const merged = { state: "closed", merged: true, merged_at: "2026-12-29T01:00:00Z", merge_commit_sha: "f".repeat(40) };
    for (const extra of [{}, { url: api, html_url: html, head_sha: sha, headRefOid: sha,
      mergedAt: merged.merged_at, mergeCommit: { oid: merged.merge_commit_sha } }]) {
      const t = fixture((_, r) => Object.assign(r.body, merged, extra));
      const result = JSON.parse((await t.read({ ...pull, reviewed_queue: true })).text!);
      expect(result).toMatchObject({ ...merged, state: "merged", queue_binding });
      expect(result.merge_queue).toBeUndefined();
      expect(t.calls).toHaveLength(1);
    }
    for (const patch of [{ merged: false }, { merged: undefined }, { state: "open" }, { merged_at: null },
      { merged_at: "invalid" }, { merge_commit_sha: undefined }, { merge_commit_sha: "0".repeat(40) }, { merge_commit_sha: "short" },
      { partial: true }, { error: "incomplete" }, { complete: false }, { mergedAt: null }, { mergeCommit: { oid: sha } },
      { mergeCommit: null }, { mergeCommitSha: sha }, { mergeCommit: { oid: merged.merge_commit_sha, partial: true } },
      { head: undefined }, { head: { ...rest.head, sha: "0".repeat(40) } }, { base: { ...rest.base, sha: "bad" } },
      { pull_request_id: "other" }, { head_repository_id: 7 }, { base_repository_id: 9 },
      { head: { ...rest.head, repo: { ...repo, full_name: "other/web" } } },
      { headRefOid: rest.base.sha }, { head_sha: rest.base.sha }, { baseRefName: "other" }, { url: api + "2" },
      { html_url: html.replace("web", "other") }, { number: 8 }, { base: { ...rest.base, repo: { full_name: "acme/else" } } }]) {
      const bad = fixture((_, r) => Object.assign(r.body, merged, patch));
      expect((await bad.read()).isError).toBe(true);
      expect(bad.calls).toHaveLength(1);
    }
  });

  it("binds the exact reviewed head and PR, verifies the entry and rolls back only by PR ID", async () => {
    const t = fixture();
    const added = JSON.parse((await t.run(enqueue)).text!);
    expect(added).toMatchObject({ ...enqueue, queued: true, queue_entry_id: "ENTRY", pull_request_id: "PR", queue_id: "MQ" });
    const removed = JSON.parse((await t.run(dequeue)).text!);
    expect(removed).toMatchObject({ ...dequeue, queued: false, dequeue_atomic: false });
    expect(t.calls).toHaveLength(6);
    for (const n of [0, 2, 3, 5]) {
      const read = t.calls[n];
      expect(read.query).toContain("mergeQueue(branch: $base)");
      expect(read.query).toContain("mergeQueueEntry { id }");
      expect(read.variables).toEqual({ owner: "acme", name: "web", number: 7, base: "main" });
    }
    expect(t.calls[1].query).toContain("enqueuePullRequest");
    expect(t.calls[1].variables).toEqual({ input: { pullRequestId: "PR", expectedHeadOid: sha, clientMutationId: added.client_mutation_id } });
    expect(t.calls[4].query).toContain("dequeuePullRequest");
    expect(t.calls[4].variables).toEqual({ input: { id: "PR", clientMutationId: removed.client_mutation_id } });
    expect(added.client_mutation_id).not.toEqual(removed.client_mutation_id);
    expect(t.calls.every(c => c.redirect === "error" && c.headers["Cache-Control"].includes("no-store"))).toBe(true);
    expect(t.cached).not.toHaveBeenCalled();
    expect(t.cli).not.toHaveBeenCalled();
    expect(t.token).toHaveBeenCalledWith(true, { appId: "11", installationId: "12" });
    expect((await t.run(dequeue)).isError).toBe(true);
    expect(t.calls).toHaveLength(6);
  });

  it("rejects CLI, default-only, ambiguous or unidentified writers without acquiring a token", async () => {
    for (const bad of ["cli", "default", "duplicate", "missing", "malformed", "source"]) {
      const t = fixture();
      if (bad === "cli") t.config.activeSource = "gh";
      if (bad === "default") t.app.organization = "";
      if (bad === "duplicate") t.apps.push({ ...t.app, id: "another" });
      if (bad === "missing") t.app.installationId = "";
      if (bad === "malformed") t.app.appId = "0";
      if (bad === "source") Object.assign(t.source, { id: "gh" });
      expect((await t.run(enqueue)).text).toMatch(/Reviewed queue policy.*No mutation sent/);
      expect(t.cli).not.toHaveBeenCalled();
      expect(t.token).not.toHaveBeenCalled();
      expect(t.calls).toHaveLength(0);
    }
  });

  it("refuses writer drift at either mutation and between enqueue and rollback", async () => {
    for (const stage of ["enqueue", "receipt", "dequeue"]) {
      const t = fixture();
      t.token.mockImplementation(async () => {
        if ((stage === "enqueue" && t.calls.length === 1) || (stage === "dequeue" && t.calls.length === 4))
          t.config.activeSource = "gh";
        return "active";
      });
      if (stage !== "enqueue") expect((await t.run(enqueue)).isError).toBeFalsy();
      if (stage === "receipt") t.app.installationId = "13";
      expect((await t.run(stage === "enqueue" ? enqueue : dequeue)).text).toMatch(/No mutation sent/);
      expect(t.calls).toHaveLength(stage === "enqueue" ? 1 : stage === "receipt" ? 3 : 4);
      expect(t.cli).not.toHaveBeenCalled();
    }
  });

  it("refuses incomplete pins, abbreviated SHAs and mixed operations before any call", async () => {
    const t = fixture();
    for (const bad of [{ repo: undefined }, { number: 0 }, { sha: undefined }, { sha: "abc1234" }, { sha: "0".repeat(40) },
      { queue_binding: undefined }, { queue_binding: "" }, { queue_binding: "f".repeat(64) }, { ...dequeue, queue_binding: undefined },
      { sha: "z".repeat(40) }, { base: "" }, { base: undefined }, { merge_method: "merge" }, { queue_entry_id: "X" },
      { operation: "dequeue" }, { ...dequeue, sha: "abc" }, { operation: "auto_merge" }, { operation: "disable_auto_merge" }]) {
      expect((await t.run({ ...enqueue, ...bad })).isError).toBe(true);
    }
    expect(t.calls).toHaveLength(0);
  });

  it("requires nonblank agent and workspace identities before any queue observation", async () => {
    const t = fixture();
    for (const [agent, workspace] of [["owner", null], ["owner", ""], ["owner", "  "], ["", "workspace"], ["\t", "workspace"]] as const) {
      expect((await t.read(reviewed, t.context(agent, workspace))).isError).toBe(true);
      expect((await t.run(enqueue, agent, workspace)).isError).toBe(true);
      expect((await t.run(dequeue, agent, workspace)).isError).toBe(true);
    }
    const unbound = buildTools({ proxy: t.proxy, softRule: false }).find(tool => tool.name === "github_get_pr")!;
    expect((await unbound.execute(unbound.input.parse(reviewed), t.context())).text).toMatch(/Missing plugin or invocation lifetime/);
    expect(t.token).not.toHaveBeenCalled();
    expect(t.calls).toHaveLength(0);
  });

  it("stops enqueue and rollback if the plugin entry is cleaned up during preflight", async () => {
    for (const stage of [1, 4]) {
      const t = fixture(n => { if (n === stage) cleanup(); });
      vi.mocked(createRuntime).mockReturnValue({
        proxy: t.proxy, lifetime: t.lifetime, dispose: () => t.lifetime.abort(), capturePaseo() {},
        store: { get: () => t.config }, ensureHelper() {}, webhooks: { apply() {} }, clientApi: { apply() {} },
      } as never);
      const hooks = new Map<string, Function>();
      const cleanup = contribute({
        handle() {},
        addHook(name: string, handler: Function) { hooks.set(name, handler); return () => hooks.delete(name); },
      } as never);
      const opened = await hooks.get("agent.open.before")!({ request: { tools: [], purpose: "interactive" } });
      const tool = (opened.tools as AgentToolDefinition[]).find(t => t.name === "github_pr_manage")!;
      const run = (input: unknown) => tool.execute(tool.input.parse(input), t.context());
      if (stage === 4) expect((await run(enqueue)).isError).toBeFalsy();
      expect((await run(stage === 1 ? enqueue : dequeue)).text).toMatch(/cancelled.*No mutation sent/);
      expect(t.controller.signal.aborted).toBe(false);
      expect(t.lifetime.signal.aborted).toBe(true);
      expect(hooks.size).toBe(0);
      expect((await run(enqueue)).isError).toBe(true);
      expect(t.calls).toHaveLength(stage);
    }
  });

  it("withholds settlement on plugin or invocation cancellation after dispatch", async () => {
    for (const lifetime of [true, false]) for (const stage of [2, 3, 5, 6]) {
      const t = fixture(n => { if (n === stage) (lifetime ? t.lifetime : t.controller).abort(); });
      if (stage > 3) expect((await t.run(enqueue)).isError).toBeFalsy();
      expect((await t.run(stage > 3 ? dequeue : enqueue)).text).toMatch(/Effect unknown.*Do not retry/);
      expect(t.calls).toHaveLength(stage);
    }
  });

  it("grants no rollback receipt if cancellation arrives after readback and before settlement", async () => {
    const t = fixture();
    const manage = reviewedQueue(t.proxy);
    const call = t.call("github_pr_manage");
    const ctx = t.context();
    await manage(enqueue, ctx, call);
    t.controller.abort();
    expect(() => call.settle!()).toThrow(/Effect unknown/);
    const fresh = { ...ctx, signal: new AbortController().signal };
    await expect(manage(dequeue, fresh, t.call("github_pr_manage"))).rejects.toThrow(/No matching enqueue/);
    expect(t.calls).toHaveLength(3);
  });

  it("checks owner, read and merge without expanding the PR workflow preset", async () => {
    const t = fixture();
    expect((await t.run({ ...enqueue, repo: "other/web" })).text).toMatch(/allowed owners/);
    t.config.policy = presetPolicy("pr_workflow");
    expect((await t.run(enqueue)).text).toMatch(/default policy.*"Merge".*Do not retry/);
    t.config.policy.defaultAllow = ["merge"];
    expect((await t.run(enqueue)).text).toMatch(/"Read" is not allowed/);
    expect(t.calls).toHaveLength(0);
  });

  it("rejects prior membership, conflicting state, forks, missing data and wrong targets before enqueue", async () => {
    for (const patch of [{ id: "" }, { number: 8 }, { headRepository: { databaseId: 9 } }, { headRefOid: "b".repeat(40) },
      { state: "CLOSED" }, { merged: true }, { isDraft: true }, { baseRefName: "dev" }, { isInMergeQueue: undefined },
      { autoMergeRequest: {} }, { autoMergeRequest: undefined }, { mergeQueueEntry: undefined }, { isInMergeQueue: true },
      { mergeQueueEntry: { id: "ENTRY" } }, { isInMergeQueue: true, mergeQueueEntry: { id: "ENTRY" } }]) {
      const t = fixture((step, r) => { if (step === 1) Object.assign(r.body.data.repository.pullRequest, patch); });
      expect((await t.run(enqueue)).text).toMatch(/No mutation sent/);
      expect((await t.run(dequeue)).text).toMatch(/No matching enqueue/);
      expect(t.calls).toHaveLength(1);
    }
  });

  it("never falls back from an absent queue or accepts partial, duplicate or stale responses", async () => {
    for (const corrupt of [
      (r: Reply) => { r.body.data.repository.mergeQueue = null; },
      (r: Reply) => { r.body.data.repository.nameWithOwner = "wrong/project"; },
      (r: Reply) => { r.body.errors = [{ type: "FORBIDDEN" }]; },
      (r: Reply) => { r.headers.age = "1"; },
      (r: Reply) => { r.headers.link = "next"; },
      (r: Reply) => { r.raw = JSON.stringify(r.body).replace('"merged":false', '"merged":true,"merged":false'); },
    ]) {
      const t = fixture((step, r) => { if (step === 1) corrupt(r); });
      expect((await t.run(enqueue)).isError).toBe(true);
      expect(t.calls).toHaveLength(1);
    }
  });

  it("stops at the failed mutation with no retry, readback, credential switch or rollback authority", async () => {
    for (const corrupt of [
      (r: Reply) => { r.body.data.enqueuePullRequest.mergeQueueEntry = null; },
      (r: Reply) => { r.body.data.enqueuePullRequest.mergeQueueEntry.pullRequest.id = "OTHER"; },
      (r: Reply) => { r.body.data.enqueuePullRequest.clientMutationId = "different"; },
      (r: Reply) => { r.body.errors = [{ type: "FORBIDDEN" }]; },
      (r: Reply) => { r.status = 401; }, (r: Reply) => { r.status = 429; }, (r: Reply) => { r.status = 403; },
      () => { throw Error("connection lost"); },
    ]) {
      const t = fixture((step, r) => { if (step === 2) corrupt(r); });
      expect((await t.run(enqueue)).text).toMatch(/Effect unknown.*Do not retry/);
      expect((await t.run(dequeue)).text).toMatch(/No matching enqueue/);
      expect(t.cli).not.toHaveBeenCalled();
      expect(t.calls).toHaveLength(2);
    }
  });

  it("refuses readback drift, absent or replaced entry, and any competing auto-merge", async () => {
    for (const patch of [{ id: "CHANGED" }, { headRefName: "other" }, { headRefOid: "b".repeat(40) },
      { baseRefName: "dev" }, { baseRefOid: "c".repeat(40) }, { mergeQueueEntry: { id: "OTHER" } },
      { mergeQueueEntry: null }, { autoMergeRequest: {} }, { isInMergeQueue: false }, { merged: true }]) {
      const t = fixture((step, r) => { if (step === 3) Object.assign(r.body.data.repository.pullRequest, patch); });
      expect((await t.run(enqueue)).text).toMatch(/readback.*Effect unknown/);
      expect((await t.run(dequeue)).text).toMatch(/No matching enqueue/);
      expect(t.calls).toHaveLength(3);
    }
  });

  it("binds the receipt to the agent, workspace, target, head and entry", async () => {
    const t = fixture();
    await t.run(enqueue);
    expect((await t.run(dequeue, "other")).isError).toBe(true);
    expect((await t.run(dequeue, "owner", "other")).isError).toBe(true);
    for (const patch of [{ number: 8 }, { repo: "acme/other" }, { base: "other" }, { sha: "c".repeat(40) },
      { queue_entry_id: "OTHER" }, { queue_binding: "f".repeat(64) }])
      expect((await t.run({ ...dequeue, ...patch })).isError).toBe(true);
    expect(t.calls).toHaveLength(3);
    expect((await t.run(dequeue)).isError).toBeFalsy();
  });

  it("rechecks the exact PR and entry before dequeue and consumes the attempt on uncertainty", async () => {
    for (const step of [4, 5, 6]) {
      const t = fixture((n, r) => {
        if (n !== step) return;
        if (step === 5) r.body.data.dequeuePullRequest.clientMutationId = "other";
        else r.body.data.repository.pullRequest.mergeQueueEntry = { id: "REPLACEMENT" };
      });
      await t.run(enqueue);
      expect((await t.run(dequeue)).text).toMatch(step === 4 ? /No mutation sent/ : /Effect unknown/);
      expect((await t.run(dequeue)).text).toMatch(/No matching enqueue/);
      expect(t.calls).toHaveLength(step);
    }
  });

  it("rechecks permissions, cancellation and App identity at dispatch", async () => {
    for (const drift of ["permissions", "cancel", "app"]) {
      const t = fixture();
      t.token.mockImplementation(async () => {
        if (t.calls.length === 1) {
          if (drift === "permissions") t.config.policy = presetPolicy("read_only");
          if (drift === "cancel") t.controller.abort();
          if (drift === "app") t.app.installationId = "99";
        }
        return "alternate";
      });
      expect((await t.run(enqueue)).text).toMatch(/No mutation sent/);
      expect(t.calls).toHaveLength(1);
      expect(t.cli).not.toHaveBeenCalled();
    }
  });

  it("allows only one concurrent queue attempt per PR", async () => {
    const t = fixture();
    const pair = await Promise.all([t.run(enqueue), t.run(enqueue, "second")]);
    expect(pair.filter(r => r.isError)).toHaveLength(1);
    expect(t.calls).toHaveLength(3);
  });

  it("refuses a rollback for changed repository, queue, PR, base or source", async () => {
    for (const drift of ["repository", "queue", "pull", "base", "source", "policy"]) {
      const t = fixture((step, r) => {
        if (step !== 4) return;
        const repo = r.body.data.repository;
        if (drift === "repository") repo.databaseId = repo.pullRequest.headRepository.databaseId = 2;
        if (drift === "queue") repo.mergeQueue.id = "NEW_QUEUE";
        if (drift === "pull") repo.pullRequest.id = "NEW_PR";
        if (drift === "base") repo.pullRequest.baseRefOid = "c".repeat(40);
      });
      await t.run(enqueue);
      if (drift === "source") t.config.activeSource = "gh";
      if (drift === "policy") t.config.policy = presetPolicy("pr_workflow");
      const result = await t.run(dequeue);
      expect(result.text).toMatch(/No mutation sent/);
      if (drift === "policy") expect(result.text).toMatch(/"Merge" is not allowed/);
      expect(t.calls).toHaveLength(["source", "policy"].includes(drift) ? 3 : 4);
    }
  });
});
