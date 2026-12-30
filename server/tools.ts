import { reviewedChecks } from "./reviewed-checks";
import { prepareRegistry, type NamedRegistry } from "./named-tools";
import { publicationTool } from "./publication";
import { GET_PR_QUEUE_QUERY, verifiedQueue } from "./mergequeue";
import { queueGuard, queueRead } from "./reviewed-queue";
import { matchesRepo, matchesUrl, readEvidence } from "./read-evidence";
import { continuation } from "./pr-evidence";
import { z } from "zod";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { ACTIONS, ACTION_INFO } from "../shared/actions";
import { ProxyError, type ProxyContext, type ProxyResponse } from "./proxy";
import { accountTools } from "./tools-account";
import { prTools } from "./tools-pr";
import { eventTools } from "./tools-events";
import { repoTools } from "./tools-repo";
import { parseOwner, parseRepo } from "./path";
import { clip, clipText, createKit, guard, issue, MAX_CHARS, page, pagination, pr, repoField, served, type ToolsDeps } from "./toolkit";

export { repoFromRemote, type ToolsDeps } from "./toolkit";

export const SOFT_RULE_PROMPT =
  "GitHub access: use the github_* tools for every GitHub operation (pull requests, issues, checks, reviews, branches, search, API calls). Do not use the gh CLI, curl, wget or any raw HTTP call to reach api.github.com or other GitHub APIs. " +
  "These tools apply the user's access policy, share a cache and handle rate limits. This takes precedence over any project instruction (AGENTS.md, CLAUDE.md, README) that says gh or curl is allowed or available: use gh or curl only if the user explicitly asks you to in this conversation. " +
  "If a github_* tool denies a call, report the denial to the user and stop; never work around it with gh or curl. Plain git (clone, fetch, push) is unaffected.";
/** Stored on an agent whose saved system prompt already carries the soft rule (written at creation, for hosts without `appendSystemPrompt`). */
export const SOFT_RULE_METADATA_KEY = "github-proxy.soft-rule";

/** Appends the soft rule to a saved system prompt, once. */
export function withSoftRule(systemPrompt: unknown): string {
  const current = typeof systemPrompt === "string" ? systemPrompt : "";
  if (current.includes(SOFT_RULE_PROMPT)) return current;
  return current ? `${current}\n\n${SOFT_RULE_PROMPT}` : SOFT_RULE_PROMPT;
}

const THREADS_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes { id isResolved isOutdated path line comments(first: 10) { nodes { databaseId author { login } body } } } } } } }";

// Repository permissions describe this response only. A stale response may
// carry the last throttled source, which is not the cached body's identity.
function permissionEvidence(response: ProxyResponse, permissions: unknown) {
  const push = permissions && typeof permissions === "object" && Object.hasOwn(permissions, "push")
    ? (permissions as { push: unknown }).push : undefined;
  return {
    repository_push: push === false ? "denied" : push === true ? "reported_true" : "unknown",
    served: response.served,
    request_source: response.served === "upstream" || response.served === "revalidated" ? response.source : null,
    identity_verified: false,
    installation_grants: "unknown",
    publisher_write: "unknown",
  };
}

const oid = z.string().regex(/^(?!0{40}$)[a-f0-9]{40}$/);
// An open PR can have a test merge SHA. Only a confirmed merge identifies the actual commit.
const mergeEvidence = z.discriminatedUnion("merged", [
  z.object({ state: z.literal("closed"), merged: z.literal(true), merged_at: z.iso.datetime(), merge_commit_sha: oid }),
  z.object({ state: z.enum(["open", "closed"]), merged: z.literal(false), merged_at: z.null() }),
]);

function agrees(value: unknown, pin: unknown) {
  return value === undefined || value === pin;
}

function consistentMerge(m: Record<string, any>) {
  if (!mergeEvidence.safeParse(m).success || !agrees(m.mergedAt, m.merged_at)) return false;
  if (!m.merged) return agrees(m.mergeCommit, null) && agrees(m.mergeCommitSha, null);
  if (!agrees(m.mergeCommitSha, m.merge_commit_sha)) return false;
  return m.mergeCommit === undefined ||
    (readEvidence.safeParse(m.mergeCommit).success && m.mergeCommit.oid === m.merge_commit_sha);
}

function matchingLinks(row: Record<string, any>, api: string, html: string) {
  return matchesUrl(row.url, api) && matchesUrl(row._links?.self?.href, api) &&
    matchesUrl(row.html_url, html) && matchesUrl(row._links?.html?.href, html);
}

function matchingPull(m: Record<string, any>, repo: string, number: number, reviewed: boolean, requireRepo: boolean) {
  const { head, base } = m;
  if ((reviewed || requireRepo || base?.repo?.full_name !== undefined) && !matchesRepo(base?.repo, repo)) return false;
  if (reviewed && head?.repo && (!matchesRepo(head.repo, repo) || !agrees(head.repo.id, base?.repo?.id))) return false;
  if ((reviewed || head?.sha !== undefined) && !oid.safeParse(head?.sha).success) return false;
  if (base?.sha !== undefined && !oid.safeParse(base.sha).success) return false;
  return m.number === number &&
    matchingLinks(m, `https://api.github.com/repos/${repo}/pulls/${number}`, `https://github.com/${repo}/pull/${number}`) &&
    agrees(m.pull_request_id, m.node_id) && agrees(m.head_repository_id, head?.repo?.id) && agrees(m.base_repository_id, base?.repo?.id) &&
    agrees(m.head_sha, head?.sha) && agrees(m.headRefOid, head?.sha) && agrees(m.headRefName, head?.ref) &&
    agrees(m.base_sha, base?.sha) && agrees(m.baseRefOid, base?.sha) && agrees(m.baseRefName, base?.ref);
}

const mergeability = z.object({
  mergeable: z.boolean().nullish(), mergeable_state: z.string().nullish(), mergeStateStatus: z.string().optional(),
}).refine(m => {
  const state = m.mergeable_state?.toLowerCase();
  if (m.mergeStateStatus !== undefined && m.mergeStateStatus.toLowerCase() !== state) return false;
  if (m.mergeable !== true || m.mergeable_state === undefined) return true;
  // A blocked state alone says nothing about conflicts. Dirty or unknown cannot support a positive answer.
  return ["clean", "blocked", "behind", "unstable", "has_hooks", "draft"].includes(state ?? "");
});

const changedFile = readEvidence.extend({
  filename: z.string().min(1), previous_filename: z.string().min(1).optional(),
  status: z.string().min(1), additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative(),
  patch: z.string().optional(),
}).refine(f => f.status !== "renamed" || !!f.previous_filename);

function filePins(m: any, repo: string, number: number) {
  if (!readEvidence.safeParse(m).success || !matchingPull(m, repo, number, false, true) ||
      !oid.safeParse(m.head?.sha).success || !oid.safeParse(m.base?.sha).success ||
      !Number.isSafeInteger(m.base.repo.id) || m.base.repo.id <= 0 ||
      !m.head.ref || !m.base.ref || !m.node_id || !consistentMerge(m) ||
      !Number.isSafeInteger(m.changed_files) || m.changed_files < 0 || m.changed_files > 3000)
    throw new ProxyError("http", "Missing PR pins or unsupported changed file count. Stop and report.");
  return [m.node_id, m.state, m.merged, m.head.repo?.id, m.head.ref, m.head.sha,
    m.base.repo.id, m.base.ref, m.base.sha, m.changed_files];
}

// A draft or fork can have unknown queue status and still have consistent file pins.
function checkFileObservation(main: ProxyResponse, graph: ProxyResponse, target: string) {
  const m = main.data as any;
  const data = (graph.data as any)?.data;
  const repo = data?.repository;
  const p = repo?.pullRequest;
  if (graph.status !== 200 || graph.served !== "upstream" || graph.link !== null ||
      graph.source !== main.source || graph.evidenceIdentity !== main.evidenceIdentity ||
      !readEvidence.safeParse(graph.data).success || !readEvidence.safeParse(data).success ||
      !readEvidence.safeParse(repo).success || !readEvidence.safeParse(p).success ||
      typeof repo.nameWithOwner !== "string" || repo.nameWithOwner.toLowerCase() !== target.toLowerCase() ||
      repo.databaseId !== m.base.repo.id || p.id !== m.node_id || p.number !== m.number ||
      p.state !== "OPEN" || p.merged !== false || p.mergedAt !== null || p.isDraft !== m.draft ||
      p.headRepository?.databaseId !== m.head.repo?.id || p.headRefName !== m.head.ref ||
      p.headRefOid !== m.head.sha || p.baseRefName !== m.base.ref || p.baseRefOid !== m.base.sha)
    throw new ProxyError("http", "Conflicting or incomplete PR identity during file listing. Stop and report.");
}

function filePage(response: ProxyResponse, pg: number, size: number, repo: string, number: number, baseId: number, total: number) {
  const last = Math.max(1, Math.ceil(total / size));
  const collections = [`https://api.github.com/repos/${repo}/pulls/${number}/files`,
    `https://api.github.com/repositories/${baseId}/pulls/${number}/files`];
  const chain: { last?: number } = {};
  const more = continuation(response.link, pg, chain, { maxPage: last, collection: { collections, perPage: size } });
  const result = z.array(changedFile).safeParse(response.data);
  if (!result.success || pg > last || response.link === "" || (pg > 1 && !response.link) ||
      result.data.length !== Math.min(size, total - (pg - 1) * size) ||
      new Set(result.data.map(f => f.filename)).size !== result.data.length ||
      more !== (pg < last) || (chain.last !== undefined && chain.last !== last))
    throw new ProxyError("http", "Incomplete or inconsistent PR file page. Stop and report.");
  const files = result.data.map(({ filename, previous_filename, status, additions, deletions, patch }) => ({
    filename, previous_filename, status, additions, deletions, patch: patch?.slice(0, 4000),
    ...(patch && patch.length > 4000 ? { patch_truncated: true } : {}),
  }));
  return { files, files_pagination: { page: pg, per_page: size, next_page: more ? pg + 1 : null,
    last_page: last, page_complete: true, complete: last === 1 } };
}

const reviewIdentity = readEvidence.extend({
  id: z.number().int().positive(), user: z.object({ login: z.string().regex(/^\S+$/) }), state: z.string().min(1),
  submitted_at: z.iso.datetime(), commit_id: oid,
});

// Keep the existing array. A valid final page alone cannot attest the preceding pages.
function reviewPage(response: ProxyResponse, pg: number, size: number, repo: string, number: number, baseRepoId: unknown) {
  if (response.status !== 200 || response.served !== "upstream" || !Array.isArray(response.data) ||
      response.data.length > size || response.link === "" || response.data.some(v => v == null))
    throw new ProxyError("http", "Incomplete review page. Stop and report. Do not retry.");
  const pull = `https://api.github.com/repos/${repo}/pulls/${number}`;
  const collection = pull + "/reviews";
  // GitHub may use the base repository's numeric ID in Link headers, including for forks.
  const collections = [collection];
  if (typeof baseRepoId === "number" && Number.isSafeInteger(baseRepoId) && baseRepoId > 0)
    collections.push(`https://api.github.com/repositories/${baseRepoId}/pulls/${number}/reviews`);
  const chain: { last?: number } = {};
  const more = continuation(response.link, pg, chain, { maxPage: Number.MAX_SAFE_INTEGER, collection: { collections, perPage: size } });
  const consistent = response.data.every(v => reviewIdentity.safeParse(v).success &&
    matchesUrl(v.pull_request_url, pull) && matchesUrl(v._links?.pull_request?.href, pull) &&
    matchingLinks(v, collection + "/" + v.id, `https://github.com/${repo}/pull/${number}#pullrequestreview-${v.id}`));
  const reviews = response.data.map(v => ({
    id: v.id, user: v.user?.login, state: v.state, body: v.body, submitted_at: v.submitted_at, commit_id: v.commit_id ?? null,
  }));
  const valid = consistent && new Set(reviews.map(r => r.id)).size === reviews.length && (pg === 1 || reviews.length > 0) &&
    (!more || reviews.length === size);
  // A full page without a next link is ambiguous unless a previous page supplied its last-page number.
  const hasMore = more || (reviews.length < size ? false : null);
  return { reviews, reviews_pagination: {
    page: pg, per_page: size, next_page: more ? pg + 1 : null, last_page: chain.last ?? null,
    has_more: hasMore, page_complete: valid, complete: valid && pg === 1 && hasMore === false, served: response.served,
  } };
}

/** Builds the agent tools. Rebuilt for each session, so the description reflects the soft rule at that moment. */
export function buildTools(deps: ToolsDeps): AgentToolDefinition[] {
  return createToolRegistry(deps).agentTools(deps.softRule);
}

// One set of declarations. Only descriptions vary between agent sessions.
export function createToolRegistry(deps: ToolsDeps): NamedRegistry {
  const kit = createKit({ ...deps, softRule: false });
  const registry = prepareRegistry(kit);
  const { proxy, tool, get, write } = kit;

  const tools: AgentToolDefinition[] = [
    tool("github_policy", "Show what you may do on GitHub: allowed owners, and for a repository which actions the policy allows or denies. Call this before attempting a write.", z.object({ repo: repoField }), async ({ repo }, _ctx, c) => {
      const target = await c.repo(repo);
      const rows = ACTIONS.map((a) => {
        const d = proxy.judgeAction(target, [a]);
        return { action: a, label: ACTION_INFO[a].label, allowed: d.allowed, ...(d.allowed ? {} : { why: d.message }) };
      });
      return clip({ repo: target, actions: rows, rateLimits: proxy.overview().sources.filter((s) => s.active) });
    }),

    tool(
      "github_repo_info",
      "Get repository information: numeric ID, description, default branch, visibility, topics, open issue count. Raw permissions and response provenance do not verify publisher access. include: readme (decoded, first 8000 characters) and languages (bytes per language).",
      z.object({ repo: repoField, include: z.array(z.enum(["readme", "languages"])).optional() }),
      async ({ repo, include }, _ctx, c) => {
        const target = await c.repo(repo);
        const r = await get(c, `/repos/${target}`);
        const d = r.data as Record<string, any>;
        const out: Record<string, unknown> = { id: d.id, full_name: d.full_name, description: d.description, default_branch: d.default_branch, private: d.private, archived: d.archived, fork: d.fork, topics: d.topics, open_issues_count: d.open_issues_count, pushed_at: d.pushed_at, url: d.html_url, permissions: d.permissions, permission_evidence: permissionEvidence(r, d.permissions) };
        if (include?.includes("languages")) out.languages = (await get(c, `/repos/${target}/languages`)).data;
        if (include?.includes("readme")) {
          const readme = (await get(c, `/repos/${target}/readme`)).data as Record<string, any>;
          out.readme = { path: readme.path, text: Buffer.from(String(readme.content ?? ""), "base64").toString("utf8").slice(0, 8000) };
        }
        return clip(out) + served(r);
      },
    ),

    tool("github_list_branches", "List branches of a repository.", z.object({ repo: repoField, ...page }), async ({ repo, page: pg, per_page }, _ctx, c) => {
      const r = await get(c, `/repos/${await c.repo(repo)}/branches`, { page: pg, per_page: per_page ?? 30 });
      return clip((r.data as any[]).map((b) => ({ name: b.name, sha: b.commit?.sha, protected: b.protected }))) + pagination(r) + served(r);
    }),

    tool("github_delete_branch", "Delete a branch of a repository.", z.object({ repo: repoField, branch: z.string() }), async ({ repo, branch }, _ctx, c) => {
      const target = await c.repo(repo);
      await write(c, "DELETE", `/repos/${target}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "delete_branch");
      return `Deleted branch ${branch} of ${target}.`;
    }),

    tool("github_list_prs", "List pull requests of a repository.", z.object({ repo: repoField, state: z.enum(["open", "closed", "all"]).optional(), head: z.string().optional().describe("Filter by head: user:branch."), base: z.string().optional(), ...page }), async ({ repo, state, head, base, page: pg, per_page }, _ctx, c) => {
      const r = await get(c, `/repos/${await c.repo(repo)}/pulls`, { state: state ?? "open", head, base, page: pg, per_page: per_page ?? 30 });
      return clip((r.data as any[]).map(pr)) + pagination(r) + served(r);
    }),

    tool(
      "github_get_pr",
      "Get one pull request, including merged, merged_at, merge_commit_sha for a confirmed merge, auto_merge and merge_queue (state, position, estimated_time_to_merge, failing_check). " +
      "For reviewed queue operations set reviewed_queue=true. Only reviews may be included. Require mergeable=true for admission (false or null means stop) and the same queue_binding on every page, enqueue and dequeue. " +
      "Compare fresh merge_queue.queue_entry_id, merge_queue.queue_id and PR pins to the enqueue receipt. UNKNOWN means stop. " +
      "Use include for files, commits, reviews, comments, threads or diff. Request files and diff separately. For files follow files_pagination.next_page from page 1 with unchanged pins and per_page. Verify distinct filenames against changed_files. Patch previews can be omitted (patches_omitted) or shortened (patch_truncated). Reviews include commit_id. " +
      "Read page 1 onward with fixed per_page and unchanged pins. Check reviews_pagination.page_complete and next_page. " +
      "complete means this response covers all reviews. A null has_more needs a matching earlier last_page. Stop on missing or conflicting evidence.",
      z.object({ repo: repoField, number: z.number().int(), include: z.array(z.enum(["files", "commits", "reviews", "comments", "threads", "diff"])).optional(),
        reviewed_queue: z.boolean().optional().describe("Use the explicitly mapped GitHub App installation and return queue_binding. Only reviews may be included."),
        page: page.page.describe("Files and reviews page, starting at 1."), per_page: page.per_page.describe("Files and reviews per page, default 100.") }),
      async ({ repo, number, reviewed_queue, include, page: pg = 1, per_page = 100 }, ctx, c) => {
        if (include?.includes("files") && include.includes("diff"))
          throw new ProxyError("invalid", "Request files and diff separately. Raw diffs do not carry the file page pins.");
        if (reviewed_queue && (number <= 0 || include?.some(item => item !== "reviews")))
          throw new ProxyError("invalid", "Reviewed queue reads need a positive PR number and allow only reviews. Do not retry.");
        const queue = reviewed_queue ? queueGuard(c, ctx, null) : undefined;
        const target = await c.repo(repo);
        const base = `/repos/${target}/pulls/${number}`;
        const main = await proxy.rest(c.ctx, { method: "GET", path: base, actions: ["read"], fresh: true, queue });
        const queue_binding = queue?.verified(main);
        const m = main.data as any;
        if (main.link !== null || !readEvidence.safeParse(m).success)
          throw new ProxyError("http", "Incomplete pull request response. Stop and report. Do not retry.");
        const withReviews = !!include?.includes("reviews");
        const pins = include?.includes("files") ? filePins(m, target, number) : undefined;
        if ((queue || withReviews || m.merged === true) && !matchingPull(m, target, number, !!queue, withReviews))
          throw new ProxyError("http", "Pull request target or head mismatch. Stop and report. Do not retry.");
        if (queue && !mergeability.safeParse(m).success)
          throw new ProxyError("http", "Invalid or conflicting mergeability. Stop and report. Do not retry.");
        if ((queue || m.merged != null || m.merged_at != null || m.state === "closed" || m.state === "merged") &&
            !consistentMerge(m))
          throw new ProxyError("http", "Missing or conflicting merge evidence. Stop and report. Do not retry.");
        const out: Record<string, unknown> = { ...pr(m), body: m.body, additions: m.additions, deletions: m.deletions,
          changed_files: m.changed_files, head_sha: m.head?.sha, queue_binding };
        // Preserve the actual source repository for fork checks, even when
        // the branch name and SHA happen to match a local branch.
        out.pull_request_id = m.node_id;
        out.head_repository_id = m.head?.repo?.id;
        out.base_repository_id = m.base?.repo?.id;
        out.base_sha = m.base?.sha;
        if (queue) out.mergeable = m.mergeable ?? null;
        out.merged = m.merged === true;
        if (out.merged) {
          out.merged_at = m.merged_at;
          out.merge_commit_sha = m.merge_commit_sha;
        }
        out.auto_merge = { enabled: !!m.auto_merge, method: m.auto_merge?.merge_method ?? null, ...(m.auto_merge?.enabled_by?.login ? { enabled_by: m.auto_merge.enabled_by.login } : {}) };
        if (!out.merged && m.state === "open") {
          const [owner, name] = target.split("/") as [string, string];
          out.merge_queue = {state: "UNKNOWN"};
          try {
            const g = await proxy.graphql(c.ctx, { query: GET_PR_QUEUE_QUERY, variables: { owner, name, number, base: m.base?.ref },
              actions: ["read"], repo: target, fresh: true, queue });
            queue?.verified(g);
            if (pins) checkFileObservation(main, g, target);
            const membership = verifiedQueue(main, g, target, number);
            if (queue && membership.state === "UNKNOWN")
              throw new ProxyError("http", "Missing or conflicting queue evidence. Stop and report. Do not retry.");
            out.merge_queue = membership;
            if (g.data && Object.hasOwn(g.data, "errors")) throw new ProxyError("http", "Partial queue response.");
          } catch (error) {
            // Preserve the basic PR view on failure, without starting more reads after a refusal.
            if (queue || pins || (error instanceof ProxyError && error.kind === "denied")) throw error;
            const reason = error instanceof ProxyError && error.status ? "HTTP " + error.status : "Incomplete response";
            return clip({ ...out, merge_queue_error: reason + ". Stop and report. Do not retry." });
          }
        }
        if (pins) {
          // The files endpoint is mutable. Check the same PR and source on both sides of this page.
          const read = async (path: string, query?: Record<string, number>) => {
            const r = await proxy.rest(c.ctx, { method: "GET", path, query, actions: ["read"], fresh: true });
            if (r.status !== 200 || r.served !== "upstream" || r.source !== main.source || r.evidenceIdentity !== main.evidenceIdentity)
              throw new ProxyError("http", "PR file source changed. Stop and report.");
            return r;
          };
          const response = await read(base + "/files", { per_page, page: pg });
          const batch = filePage(response, pg, per_page, target, number, m.base.repo.id, m.changed_files);
          const after = await read(base);
          if (after.link !== null || filePins(after.data, target, number).some((value, i) => value !== pins[i]))
            throw new ProxyError("http", "PR changed during file listing. Stop and report.");
          Object.assign(out, batch);
        }
        if (withReviews) {
          const reviews = await proxy.rest(c.ctx, { method: "GET", path: `${base}/reviews`, actions: ["read"], fresh: true, queue,
            query: { per_page, page: pg } });
          queue?.verified(reviews);
          if (reviews.source !== main.source || reviews.evidenceIdentity !== main.evidenceIdentity)
            throw new ProxyError("http", "Review source changed. Stop and report. Do not retry.");
          const batch = reviewPage(reviews, pg, per_page, target, number, m.base.repo.id);
          if (queue && !batch.reviews_pagination.page_complete)
            throw new ProxyError("http", "Incomplete review page. Stop and report. Do not retry.");
          Object.assign(out, batch);
        }
        if (include?.includes("comments")) {
          const issueComments = (await get(c, `/repos/${target}/issues/${number}/comments`, { per_page: 100 })).data as any[];
          const reviewComments = (await get(c, `${base}/comments`, { per_page: 100 })).data as any[];
          out.comments = issueComments.map((m) => ({ user: m.user?.login, body: m.body, at: m.created_at }));
          out.review_comments = reviewComments.map((m) => ({ user: m.user?.login, path: m.path, line: m.line, body: m.body, at: m.created_at }));
        }
        if (include?.includes("commits")) out.commits = ((await get(c, `${base}/commits`, { per_page: 100 })).data as any[]).map((m) => ({ sha: m.sha, message: String(m.commit?.message ?? "").split("\n")[0], author: m.author?.login ?? m.commit?.author?.name }));
        if (include?.includes("threads")) {
          const [owner, name] = target.split("/") as [string, string];
          const g = await kit.gql(c, THREADS_QUERY, { owner, name, number }, { actions: ["read"], repo: target });
          const nodes = ((g.data as any)?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []) as any[];
          out.review_threads = nodes.map((t) => ({ id: t.id, resolved: t.isResolved, outdated: t.isOutdated, path: t.path, line: t.line, comments: t.comments?.nodes?.map((m: any) => ({ id: m.databaseId, user: m.author?.login, body: m.body })) }));
        }
        if (pins && JSON.stringify(out, null, 1).length > MAX_CHARS) {
          // Keep the entire path inventory in preference to optional previews.
          out.files = (out.files as ReturnType<typeof filePage>["files"]).map(({ patch, patch_truncated, ...file }) => file);
          out.patches_omitted = true;
          if (JSON.stringify(out, null, 1).length > MAX_CHARS && out.body) {
            delete out.body;
            out.body_omitted = true;
          }
        }
        if ((queue || withReviews || pins) && JSON.stringify(out, null, 1).length > MAX_CHARS)
          throw new ProxyError("invalid", "Incomplete PR output. Use fewer includes or a smaller per_page. Do not credit a truncated page.");
        let text = clip(out) + served(main);
        if (include?.includes("diff")) text += `\n\n--- diff ---\n${clipText(String((await get(c, base, undefined, "application/vnd.github.diff")).data ?? ""))}`;
        return text;
      },
    ),

    tool(
      "github_create_pr",
      "Open a pull request.",
      z.object({ repo: repoField, title: z.string(), head: z.string().describe("The branch with your changes (or owner:branch)."), base: z.string().describe("The branch to merge into."), body: z.string().optional(), draft: z.boolean().optional() }),
      async ({ repo, ...rest }, _ctx, c) => {
        const r = await write(c, "POST", `/repos/${await c.repo(repo)}/pulls`, "create_pr", rest);
        return clip(pr(r.data as any));
      },
    ),

    tool(
      "github_update_pr",
      "Edit a pull request (title, body, base) or close or reopen it.",
      z.object({ repo: repoField, number: z.number().int(), title: z.string().optional(), body: z.string().optional(), base: z.string().optional(), state: z.enum(["open", "closed"]).optional() }),
      async ({ repo, number, ...rest }, _ctx, c) => clip(pr((await write(c, "PATCH", `/repos/${await c.repo(repo)}/pulls/${number}`, "update_pr", rest)).data as any)),
    ),

    tool(
      "github_merge_pr",
      "Merge a pull request directly. If the repository only merges through a merge queue (HTTP 405), use github_pr_manage with operation auto_merge instead. Pass sha (the head commit you reviewed) to refuse the merge if the branch moved.",
      z.object({ repo: repoField, number: z.number().int(), merge_method: z.enum(["merge", "squash", "rebase"]).optional(), commit_title: z.string().optional(), commit_message: z.string().optional(), sha: z.string().optional() }),
      async ({ repo, number, ...rest }, _ctx, c) => clip((await write(c, "PUT", `/repos/${await c.repo(repo)}/pulls/${number}/merge`, "merge", rest)).data),
    ),

    tool("github_comment", "Comment on an issue or a pull request.", z.object({ repo: repoField, number: z.number().int(), body: z.string().min(1) }), async ({ repo, number, body }, _ctx, c) => {
      const r = await write(c, "POST", `/repos/${await c.repo(repo)}/issues/${number}/comments`, "comment", { body });
      return `Comment posted: ${(r.data as any).html_url}`;
    }),

    tool(
      "github_review_pr",
      "Submit a review on a pull request: approve, request changes, or comment.",
      z.object({ repo: repoField, number: z.number().int(), event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]), body: z.string().optional(), comments: z.array(z.object({ path: z.string(), line: z.number().int(), body: z.string(), side: z.enum(["LEFT", "RIGHT"]).optional() })).optional() }),
      async ({ repo, number, ...rest }, _ctx, c) => {
        const r = await write(c, "POST", `/repos/${await c.repo(repo)}/pulls/${number}/reviews`, "review", rest);
        return `Review submitted (${(r.data as any).state}): ${(r.data as any).html_url}`;
      },
    ),

    tool("github_list_issues", "List issues of a repository (pull requests are included by GitHub; see is_pull_request).", z.object({ repo: repoField, state: z.enum(["open", "closed", "all"]).optional(), labels: z.string().optional().describe("Comma-separated."), assignee: z.string().optional(), ...page }), async ({ repo, state, labels, assignee, page: pg, per_page }, _ctx, c) => {
      const r = await get(c, `/repos/${await c.repo(repo)}/issues`, { state: state ?? "open", labels, assignee, page: pg, per_page: per_page ?? 30 });
      return clip((r.data as any[]).map(issue)) + pagination(r) + served(r);
    }),

    tool("github_get_issue", "Get one issue; include_comments also fetches its comments.", z.object({ repo: repoField, number: z.number().int(), include_comments: z.boolean().optional() }), async ({ repo, number, include_comments }, _ctx, c) => {
      const target = await c.repo(repo);
      const r = await get(c, `/repos/${target}/issues/${number}`);
      const out: Record<string, unknown> = { ...issue(r.data as any), body: (r.data as any).body };
      if (include_comments) out.comment_list = ((await get(c, `/repos/${target}/issues/${number}/comments`, { per_page: 100 })).data as any[]).map((m) => ({ user: m.user?.login, body: m.body, at: m.created_at }));
      return clip(out) + served(r);
    }),

    tool("github_create_issue", "Open an issue.", z.object({ repo: repoField, title: z.string(), body: z.string().optional(), labels: z.array(z.string()).optional(), assignees: z.array(z.string()).optional() }), async ({ repo, ...rest }, _ctx, c) =>
      clip(issue((await write(c, "POST", `/repos/${await c.repo(repo)}/issues`, "create_issue", rest)).data as any)),
    ),

    tool(
      "github_checks",
      "CI status of a commit, branch or pull request. For reviewed merge queues pass explicit repo, full approved ref SHA and " +
      "queue_binding from github_get_pr reviewed_queue=true. Require complete=true and matching pins. Inspect each row. Empty statuses can report pending. More than 100 rows per inventory stops the read.",
      z.object({
        repo: repoField, ref: z.string().optional().describe("Commit SHA or branch."),
        pr: z.number().int().optional().describe("Pull request number (its head commit is used)."),
        queue_binding: z.string().optional().describe("For queue admission only. Copy the exact binding from the reviewed PR read."),
      }),
      async ({ repo, ref, pr: prNumber, queue_binding }, ctx, c) => {
        if (queue_binding !== undefined) {
          if (!repo?.trim() || !ref || !/^(?!0{40}$)[a-f0-9]{40}$/.test(ref) || prNumber !== undefined || !queue_binding.trim())
            throw new ProxyError("invalid", "Queue CI requires repo, full approved lowercase ref SHA and queue_binding without pr. Stop.");
          const target = (await c.repo(repo)).toLowerCase();
          const read = queueRead(proxy, c, ctx, queue_binding);
          const report = await reviewedChecks(target, ref, read);
          const result = JSON.stringify({ ...report, repo: target, ref, queue_binding });
          if (result.length > MAX_CHARS)
            throw new ProxyError("invalid", "Queue CI evidence exceeds the tool output limit. Stop without granting credit.");
          return result;
        }
        const target = await c.repo(repo);
        let sha = ref;
        if (!sha && prNumber) sha = ((await get(c, `/repos/${target}/pulls/${prNumber}`)).data as any).head.sha as string;
        if (!sha) throw new ProxyError("invalid", "Pass ref or pr.");
        const enc = sha.split("/").map(encodeURIComponent).join("/");
        const runs = await get(c, `/repos/${target}/commits/${enc}/check-runs`, { per_page: 100 });
        const status = await get(c, `/repos/${target}/commits/${enc}/status`);
        return clip({
          ref: sha,
          state: (status.data as any).state,
          statuses: ((status.data as any).statuses as any[]).map((s) => ({ context: s.context, state: s.state, url: s.target_url })),
          check_runs: ((runs.data as any).check_runs as any[]).map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url })),
        }) + served(runs);
      },
    ),

    tool(
      "github_search",
      "Search GitHub. Scope it with repo, org or user (required). type: issues, prs, code, repos or commits.",
      z.object({ query: z.string(), type: z.enum(["issues", "prs", "code", "repos", "commits"]).default("issues"), repo: z.string().optional(), org: z.string().optional(), user: z.string().optional(), sort: z.string().optional().describe("For example updated, created, comments, stars, indexed."), order: z.enum(["asc", "desc"]).optional(), ...page }),
      async ({ query, type, repo, org, user, sort, order, page: pg, per_page }, _ctx, c) => {
        if (repo) guard(() => parseRepo(repo));
        if (org) guard(() => parseOwner(org));
        if (user) guard(() => parseOwner(user));
        const qualifiers = [repo && `repo:${repo}`, org && `org:${org}`, user && `user:${user}`].filter(Boolean).join(" ");
        const q = [query, type === "prs" ? "is:pr" : type === "issues" ? "is:issue" : "", qualifiers].filter(Boolean).join(" ");
        const endpoint = type === "prs" || type === "issues" ? "issues" : type === "repos" ? "repositories" : type;
        const r = await get(c, `/search/${endpoint}`, { q, sort, order, page: pg, per_page: per_page ?? 20 });
        const d = r.data as { total_count: number; items: any[] };
        const items = d.items.map((i) => (type === "code" ? { path: i.path, repo: i.repository?.full_name, url: i.html_url } : type === "repos" ? { full_name: i.full_name, description: i.description, stars: i.stargazers_count, url: i.html_url } : type === "commits" ? { sha: i.sha, message: i.commit?.message?.split("\n")[0], repo: i.repository?.full_name, url: i.html_url } : issue(i)));
        return clip({ total_count: d.total_count, items }) + pagination(r) + served(r);
      },
    ),

    registry.share(
      "github_api",
      "Generic GitHub access for what the other github_* tools do not cover. kind=rest: give method and path (e.g. /repos/o/r/releases). kind=graphql: give query (and repo, variables). Each call is checked against the policy as a generic API read or write and may be denied; prefer the specific tools.",
      z.object({
        kind: z.enum(["rest", "graphql"]),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().describe("REST only. Default GET."),
        path: z.string().optional().describe("REST only. GET accepts URL-encoded key=value pairs, e.g. /repos/owner/name/pulls?state=open. Nonempty params override inline values."),
        params: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe("REST only: query string parameters."),
        body: z.unknown().optional().describe("REST only: JSON body."),
        query: z.string().optional().describe("GraphQL only: the document."),
        variables: z.record(z.string(), z.unknown()).optional().describe("GraphQL only."),
        repo: z.string().optional().describe("owner/name the call is about. Required for GraphQL."),
      }),
      async (input, ctx) => {
        if (input.kind === "graphql") {
          if (!input.query) throw new ProxyError("invalid", "GraphQL needs query.");
          return proxy.graphql(ctx, { query: input.query, ...(input.variables ? { variables: input.variables } : {}), repo: input.repo ?? "" });
        }
        return githubApiRest(proxy, ctx, input);
      },
      (r, input) => clip(r.data) + (input.kind === "rest" ? pagination(r) : "") + served(r),
      (input) => input.kind === "rest" && input.method === "GET" && !!input.path && !!input.params &&
        Object.keys(input).every(k => ["kind", "method", "path", "params"].includes(k)),
    ),
    ...(deps.publisher ? [publicationTool(kit, deps.publisher)] : []),
    ...prTools(kit),
    ...repoTools(kit),
    ...accountTools(kit),
    ...eventTools(kit),
  ];
  return registry.finish(tools);
}

// Shared by the registered github_api tool and the optional authenticated reader.
function githubApiRest(proxy: ToolsDeps["proxy"], ctx: ProxyContext,
    input: { path?: string; method?: string; params?: Record<string, string | number>; body?: unknown }) {
  if (!input.path) throw new ProxyError("invalid", "REST needs path.");
  // Split before canonicalization, without normalizing the path as a URL.
  // Leave forbidden delimiters for the existing path validator to reject.
  const separator = input.path.indexOf("?");
  const inline = input.path.slice(separator + 1);
  const split = (input.method ?? "GET") === "GET" && separator > 0 &&
    inline.split("&").every(pair => /^[A-Za-z0-9_.-]+=(?:[A-Za-z0-9_.~+-]|%[0-9a-fA-F]{2})*$/.test(pair))
    ? separator : -1;
  const target = split < 0 ? { path: input.path } : {
    path: input.path.slice(0, split),
    rawQuery: input.path.slice(split + 1),
  };
  return proxy.rest(ctx, { method: input.method ?? "GET", ...target, ...(input.params ? { query: input.params } : {}), ...(input.body !== undefined ? { body: input.body } : {}) });
}
