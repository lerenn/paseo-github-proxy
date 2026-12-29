import { z } from "zod";
import { matchesRepo, matchesUrl, readEvidence } from "./read-evidence";
import { parseRepo } from "./path";
import { ProxyError, type ProxyResponse } from "./proxy";

const page = { page: 1, per_page: 100 } as const;
const id = z.number().int().positive();
const name = z.string().regex(/\S/);
const url = z.url({ protocol: /^https?$/ }).nullish();
const source = readEvidence.extend({
  sha: name.optional(), head_sha: name.optional(), url: name.optional(), commit_url: name.optional(),
  repository: z.object({ full_name: name, url: name.optional() }).optional(),
});
const inventory = {
  ...source.shape, message: z.never().optional(), total_count: z.number().int().nonnegative(),
};
const check = source.extend({
  id, name, head_sha: name, app: z.object({ id, slug: name.optional() }),
  check_suite: z.object({ id, head_sha: name.optional() }).optional(), html_url: url,
  status: z.enum(["queued", "in_progress", "completed", "waiting", "requested", "pending"]),
  conclusion: z.enum(["action_required", "cancelled", "failure", "neutral", "success", "skipped", "stale", "timed_out"]).nullable(),
  completed_at: z.iso.datetime().nullish(),
}).refine(r => (r.status === "completed") === (r.conclusion !== null) &&
  (r.completed_at === undefined || (r.completed_at !== null) === (r.status === "completed")));
const runsPage = z.object({ ...inventory, check_runs: z.array(check).max(page.per_page) });
const status = source.extend({
  id, context: name, state: z.enum(["error", "failure", "pending", "success"]),
  creator: z.object({ login: name, id: id.optional() }).optional(), target_url: url,
});
const combinedPage = z.object({
  ...inventory, sha: name, state: z.enum(["failure", "pending", "success"]),
  statuses: z.array(status).max(page.per_page),
});

function requireEvidence(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new ProxyError("http", reason + " Stop and report. Do not retry.");
}

// Only a single page with an exact upstream total and no Link can settle each inventory.
function verifyPage(response: ProxyResponse, identity?: string) {
  requireEvidence(response.status === 200 && response.served === "upstream" && response.source === "app" &&
    typeof response.evidenceIdentity === "string" && response.evidenceIdentity.trim() &&
    (identity === undefined || response.evidenceIdentity === identity), "Missing fresh CI evidence from the same GitHub App.");
  requireEvidence(response.link === null, "CI evidence requires one page without a Link header.");
  return response.evidenceIdentity;
}

function pagination(rows: { id: number }[], total: number) {
  requireEvidence(rows.length === total && new Set(rows.map(r => r.id)).size === total,
    "CI inventory must fit in one page of at most 100 distinct rows and match the upstream total.");
  return { ...page, total_count: total, next_page: null, served: "upstream", source: "app" };
}

/** The caller pins the App on each fresh GET. Completeness says nothing about approval or required checks. */
export async function reviewedChecks(repo: string, sha: string,
  read: (path: string, query: Record<string, string | number>) => Promise<ProxyResponse>): Promise<object> {
  parseRepo(repo);
  if (repo !== repo.toLowerCase() || repo.endsWith(".git") || typeof sha !== "string" || !/^(?!0{40}$)[a-f0-9]{40}$/.test(sha))
    throw new ProxyError("invalid", "Reviewed checks require a canonical repository and full lowercase head SHA. Do not retry.");

  const commit = "/repos/" + repo + "/commits/" + sha;
  const root = "https://api.github.com/repos/" + repo;
  const commitUrl = "https://api.github.com" + commit;
  const sameHead = (value?: string) => value === undefined || value === sha;
  function matchesSource(row: z.infer<typeof source>, self: string) {
    return sameHead(row.sha) && sameHead(row.head_sha) &&
      (!row.repository || matchesRepo(row.repository, repo)) &&
      matchesUrl(row.commit_url, commitUrl) && matchesUrl(row.url, self);
  }

  const runs = await read(commit + "/check-runs", { ...page, filter: "all" });
  const identity = verifyPage(runs);
  const checks = runsPage.safeParse(runs.data);
  requireEvidence(checks.success && matchesSource(checks.data, commitUrl + "/check-runs"),
    "Invalid check runs for the reviewed commit.");
  const { check_runs } = checks.data;
  requireEvidence(check_runs.every(r => matchesSource(r, root + "/check-runs/" + r.id) && sameHead(r.check_suite?.head_sha)),
    "Check run identity mismatch.");
  const check_runs_pagination = pagination(check_runs, checks.data.total_count);

  const combined = await read(commit + "/status", { ...page });
  verifyPage(combined, identity);
  const parsed = combinedPage.safeParse(combined.data);
  requireEvidence(parsed.success && matchesSource(parsed.data, commitUrl + "/status"),
    "Invalid combined status for the reviewed commit.");
  const { state, statuses } = parsed.data;
  const statuses_pagination = pagination(statuses, parsed.data.total_count);
  requireEvidence(check_runs.length || statuses.length, "No check runs or commit statuses.");
  requireEvidence(statuses.every(s => matchesSource(s, root + "/statuses/" + sha)) &&
    new Set(statuses.map(s => s.context.toLowerCase())).size === statuses.length, "Conflicting status heads or contexts.");

  // The combined status covers only commit statuses. GitHub also reports pending for an empty list.
  const expected = statuses.some(s => s.state === "failure" || s.state === "error") ? "failure"
    : !statuses.length || statuses.some(s => s.state === "pending") ? "pending" : "success";
  requireEvidence(state === expected, "Combined status disagrees with its contexts.");
  return {
    repo, ref: sha, state, statuses_present: statuses.length > 0,
    statuses: statuses.map(s => ({ id: s.id, context: s.context, state: s.state, sha: s.sha, head_sha: s.head_sha,
      creator: s.creator, url: s.target_url ?? null })),
    check_runs: check_runs.map(r => ({ id: r.id, name: r.name, head_sha: r.head_sha, sha: r.sha, app: r.app,
      check_suite: r.check_suite, status: r.status, conclusion: r.conclusion, completed_at: r.completed_at, url: r.html_url ?? null })),
    check_runs_pagination: { ...check_runs_pagination, filter: "all" }, statuses_pagination, complete: true,
  };
}
