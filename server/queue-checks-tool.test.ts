import { expect, it, vi } from "vitest";
import { defaultConfig } from "../shared/config";
import { ActivityLog } from "./activity";
import type { FetchFn } from "./auth";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { buildTools } from "./tools";

const repo = "acme/web", ref = "a".repeat(40), base = "b".repeat(40);
const project = { full_name: repo, id: 42 };
const pr = {
  node_id: "PR", number: 7, state: "open", draft: false, merged: false, merged_at: null, auto_merge: null,
  head: { repo: project, ref: "topic", sha: ref }, base: { repo: project, ref: "main", sha: base },
};
const membership = { data: { repository: {
  databaseId: 42, nameWithOwner: repo, mergeQueue: { id: "Q" },
  pullRequest: {
    id: "PR", number: 7, state: "OPEN", merged: false, mergedAt: null, isDraft: false, autoMergeRequest: null,
    headRepository: { databaseId: 42 }, headRefName: "topic", headRefOid: ref, baseRefName: "main", baseRefOid: base,
    isInMergeQueue: false, mergeQueueEntry: null, commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
  },
} } };
const check = { id: 1, name: "test", head_sha: ref, app: { id: 12 }, status: "completed", conclusion: "failure" };
const statuses = { sha: ref, state: "pending", total_count: 0, statuses: [] };

async function fixture(rows = [check]) {
  const config = defaultConfig();
  config.activeSource = "app";
  config.policy.defaultAllow = ["read", "merge"];
  config.allowedOwners = ["acme"];
  const app = { id: "app", appId: "11", installationId: "12", label: "", organization: "acme", owners: [], default: true };
  const source = { id: "app" as const, configured: () => true, token: async () => "active", invalidate() {} };
  const responses = [pr, membership, { total_count: rows.length, check_runs: rows }, statuses];
  const fetch = vi.fn<FetchFn>(async () => {
    const data = responses.shift();
    return { status: 200, headers: { get: k => k.toLowerCase() === "content-type" ? "application/json" : null },
      text: async () => JSON.stringify(data) };
  });
  const proxy = new GithubProxy({
    config: () => config, fetch, cache: new ResponseCache(), tracker: new RateLimitTracker(), activity: new ActivityLog(),
    gh: { id: "gh", configured: () => false, token: async () => "", invalidate() {} },
    apps: { list: () => [app], source: () => source },
  });
  const tools = buildTools({ proxy, softRule: false,
    publisher: { lifetime: new AbortController().signal, store: {} as never, now: Date.now } });
  const run = (name: string, input: unknown) => {
    const tool = tools.find(t => t.name === name)!;
    return tool.execute(tool.input.parse(input), {
      agent: { id: "owner", workspaceId: "workspace", provider: "test", title: null, parentAgentId: null,
        cwd: "/", background: false, metadata: {} }, signal: new AbortController().signal, paseo: {} as never,
    });
  };
  const result = await run("github_get_pr", { repo, number: 7, reviewed_queue: true });
  expect(result.isError, result.text).not.toBe(true);
  const { queue_binding } = JSON.parse(result.text!);
  expect(queue_binding).toMatch(/\S/);
  expect(fetch).toHaveBeenCalledTimes(2);
  return { app, fetch, queue_binding, checks: (extra = {}) => run("github_checks", { repo, ref, queue_binding, ...extra }) };
}

it("preserves failing checks and the exact PR binding even when the status inventory is empty", async () => {
  const t = await fixture();
  const result = await t.checks({ repo: "Acme/Web" });
  expect(result.isError, result.text).not.toBe(true);
  expect(JSON.parse(result.text!)).toMatchObject({
    complete: true, queue_binding: t.queue_binding, repo, ref, statuses_present: false, check_runs: [check],
  });
  expect(t.fetch).toHaveBeenCalledTimes(4);
  for (const [url, options] of t.fetch.mock.calls.slice(2)) {
    expect(url).toContain("/repos/acme/web/commits/" + ref + "/");
    expect(options.method).toBe("GET");
    expect(options.headers["Cache-Control"]).toContain("no-store");
  }
});

it("refuses ambiguous pins and a changed installation before any CI read", async () => {
  const t = await fixture();
  for (const force of [{ pr: 7 }, { ref: "main" }, { queue_binding: " " }, { repo: undefined }, { repo: " " }])
    expect((await t.checks(force)).isError).toBe(true);
  t.app.installationId = "13";
  expect((await t.checks()).isError).toBe(true);
  expect(t.fetch).toHaveBeenCalledTimes(2);
});

it("never returns clipped CI evidence", async () => {
  const t = await fixture([{ ...check, name: "x".repeat(41000) }]);
  const result = await t.checks();
  expect(result.isError).toBe(true);
  expect(result.text).toContain("output limit");
});
