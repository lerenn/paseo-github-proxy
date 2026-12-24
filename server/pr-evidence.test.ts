import { expect, it, vi } from "vitest";
import { defaultConfig, presetPolicy } from "../shared/config";
import { ActivityLog } from "./activity";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { createKit } from "./toolkit";
import { evidenceTool } from "./pr-evidence";

const a = "a".repeat(40), b = "b".repeat(40);
const args = { repo: "demo/project", number: 7, base: a, head: b, view: "reviews" };
const pr = {
  number: 7, state: "open", draft: false, merged_at: null, body: "",
  user: { login: "author" }, base: { ref: "main", sha: a, repo: { full_name: args.repo } }, head: { sha: b, ref: "fixture" }, mergeable: true
};
const reviews = Array.from({ length: 101 }, (_, i) => ({
  id: i + 1, state: "APPROVED", user: { login: "reviewer" },
  submitted_at: "2026-01-02T00:00:00Z", commit_id: b, body: "not returned"
}));
const next = '<https://example.invalid/reviews?page=2>; rel="next"';
type Page = { body?: unknown, code?: number, link?: string };
function fixture(pages: Page[], source = "app", markers?: string[]) {
  const calls: string[] = [];
  const cli = vi.fn(() => { throw Error("unexpected CLI"); });
  const app = { id: "x", label: "fixture", appId: "1", installationId: "2", owners: ["demo"], organization: "", default: false };
  const proxy = new GithubProxy({
    config: () => ({
      ...defaultConfig(), activeSource: source === "app" ? "app" : "gh", fallbackOnRateLimit: true,
      policy: presetPolicy("read_only"), allowedOwners: ["demo"]
    }),
    gh: { id: "gh", configured: cli, token: cli, invalidate: cli },
    apps: { list: () => [app], source: () => ({ id: "app", configured: () => true, token: async () => "fixture", invalidate: cli }) },
    cache: new ResponseCache(null), tracker: new RateLimitTracker(), activity: new ActivityLog(),
    fetch: async (url, opts) => {
      expect(opts.method).toBe("GET");
      calls.push(url);
      const page = pages.shift();
      if (!page) throw Error("unexpected read");
      return { status: page.code ?? 200, headers: { get: (k: string) => k === "link" ? page.link ?? null : null }, text: async () => JSON.stringify(page.body ?? {}) };
    },
  });
  const read = evidenceTool(createKit({ proxy, softRule: false, beforeEvidenceRead: () => {} }), markers);
  const run = (input: unknown = args) => read.execute(read.input.parse(input), {
    agent: { id: "worker", title: "Worker", cwd: ".", workspaceId: null, parentAgentId: null, provider: "x", background: false, metadata: {} },
    paseo: {} as never, signal: new AbortController().signal
  });
  return { run, calls, cli, app };
}
it("reads both pages, including review commits, with fresh identity before and after", async () => {
  const t = fixture([{ body: pr }, { body: reviews.slice(0, 100), link: next }, { body: reviews.slice(100) }, { body: pr }]);
  const result = await t.run();
  expect(result.isError).toBeFalsy();
  const data = JSON.parse(result.text!);
  expect(data.pages).toEqual([100, 1]);
  expect(data.rows[100].commit_id).toBe(b);
  expect(result.text).not.toContain("not returned");
  expect(t.calls).toHaveLength(4);
  expect(t.calls[2]).toContain("page=2");
  expect(t.cli).not.toHaveBeenCalled();
});
it.each([401, 403, 429, 500])("stops immediately on %i, even on a later page", async code => {
  const t = fixture([{ body: pr }, { body: reviews.slice(0, 100), link: next }, { code }]);
  expect((await t.run()).isError).toBe(true);
  expect(t.calls).toHaveLength(3);
  expect(t.cli).not.toHaveBeenCalled();
});
it.each([next.replace("2", "3"), next.replace("2", "1"), "broken", next + ", " + next, ""])("refuses ambiguous pagination %s", async link => {
  const t = fixture([{ body: pr }, { body: reviews.slice(0, 100), link }]);
  expect((await t.run()).isError).toBe(true);
  expect(t.calls).toHaveLength(2);
});
it("refuses repeated items and stale heads", async () => {
  for (const pages of [[{ body: reviews.slice(0, 100), link: next }, { body: [reviews[0]] }],
  [{ body: [reviews[0]] }, { body: { ...pr, head: { sha: a, ref: "fixture" } } }], [{ body: [{ ...reviews[0], commit_id: undefined }] }]]) {
    const t = fixture([{ body: pr }, ...pages]);
    expect((await t.run()).isError).toBe(true);
  }
});
it("refuses owner denial and unavailable App with no alternate source", async () => {
  for (const [repo, source] of [["other/project", "app"], [args.repo, "gh"]]) {
    const t = fixture([], source);
    expect((await t.run({ ...args, repo })).isError).toBe(true);
    expect(t.calls).toHaveLength(0);
    expect(t.cli).not.toHaveBeenCalled();
  }
});
it("does not accept an extra operation or a write view", async () => {
  for (const arg of [{ ...args, view: "dispatch" }, { ...args, operation: "rerun" }, { ...args, method: "POST" }, { ...args, view: "tag" }, { ...args, head: "short" }]) {
    const t = fixture([]);
    expect(() => t.run(arg)).toThrow();
    expect(t.calls).toHaveLength(0);
  }
});
it("reads the final page even when it fails a count or freshness check", async () => {
  const t = fixture([{ body: pr }, { body: { total_count: 1, workflow_runs: [] } }]);
  expect((await t.run({ ...args, view: "workflows" })).isError).toBe(true);
  expect(t.calls).toHaveLength(2);
});
it("does not return an earlier cached identity on a later rate limit", async () => {
  const t = fixture([{ body: pr }, { code: 429 }]);
  expect((await t.run({ ...args, view: "identity" })).isError).toBeFalsy();
  expect((await t.run({ ...args, view: "identity" })).isError).toBe(true);
  expect(t.calls).toHaveLength(2);
  expect(t.cli).not.toHaveBeenCalled();
});
it("retains an earlier last page across a truncated second page", async () => {
  const t = fixture([{ body: pr }, { body: reviews.slice(0, 100), link: next + ', <https://example.invalid/reviews?page=3>; rel="last"' }, { body: reviews.slice(100) }, { body: pr }]);
  expect((await t.run()).isError).toBe(true);
  expect(t.calls.length).toBe(3);
});
it("rejects a changed installation with the same label and source", async () => {
  const t = fixture([{ body: pr }, { body: reviews.slice(0, 1) }, { body: pr }]);
  let n = 0;
  Object.defineProperty(t.app, "installationId", { get() { return String(++n) } });
  expect((await t.run()).isError).toBe(true);
  expect(t.calls.length).toBe(0);
  expect(t.cli).not.toHaveBeenCalled();
});
it.each([3, 4])("requires consistent last and reads all three pages, later last = %i", async last => {
  const link = (num: number, rel: string) => '<https://example.invalid/reviews?page=' + num + '>; rel="' + rel + '"';
  const t = fixture([{ body: pr }, { body: reviews.slice(0, 100), link: next + ', ' + link(3, "last") },
  { body: reviews.slice(0, 100).map(row => ({ ...row, id: row.id + 100 })), link: [link(1, "prev"), link(3, "next"), link(last, "last")].join(", ") },
  { body: [{ ...reviews[0], id: 201 }] }, { body: pr }]);
  const result = await t.run();
  if (last === 3) expect(JSON.parse(result.text!).pages).toEqual([100, 100, 1]);
  else expect(result.isError).toBe(true);
  expect(t.calls.length).toBe(last === 3 ? 5 : 3);
});
const workflow = {pull_requests:[{number:7,head:{sha:b},base:{ref:"main",sha:a}}],id: 1013, workflow_id: 13, check_suite_id: 213, head_sha:b, event:"pull_request", run_attempt: 2, status:"completed", conclusion:"success"};
const runPage = {body:{total_count:1, workflow_runs:[workflow]}};
const jobs = Array.from({length:101},(_,index)=>({
  id: index+900, name:"build-"+index, head_sha:b, run_id:1013, run_attempt:2, status:"completed", conclusion:"success",
  check_run_url:"https://api.github.com/repos/demo/project/check-runs/"+(index+111)
}));
const workflowRequest={...args,view:"workflows",buildWorkflows:[13]};
it("uses the registered App and fixed attempt path for every jobs page",async()=>{
  const t=fixture([{body:pr}, runPage, {body:{total_count:101,jobs:jobs.slice(0,100)},link:next},
    {body:{total_count:101,jobs:jobs.slice(-1)}}, {body:pr}]);
  const response=await t.run(workflowRequest);
  expect(response.isError).toBeFalsy();
  const data=JSON.parse(response.text!);
  expect(data.rows[0].jobs[100]).toMatchObject({run_id:1013,run_attempt:2,check_id:211});
  expect(data.provider).toMatch(/^[a-f0-9]{64}$/);
  expect(t.calls).toHaveLength(5);
  for(const path of t.calls.slice(2,4))expect(path).toContain("/actions/runs/1013/attempts/2/jobs?");
  expect(t.calls[3]).toContain("page=2");
  expect(t.cli).not.toHaveBeenCalled();
});
it.each(["denied","gap","attempt","id","origin","head"])("stops on invalid job evidence %s", async issue=>{
  const job={...jobs[0]};
  if(issue==="attempt")job.run_attempt=1;
  if(issue==="id")job.run_id=1011;
  if(issue==="origin")job.check_run_url=job.check_run_url.replace("demo","other");
  if(issue==="head")job.head_sha=a;
  const t=fixture([{body:pr},runPage,{code:issue==="denied"?403:200,body:{total_count:issue==="gap"?2:1,jobs:[job]}},{body:pr}]);
  expect((await t.run(workflowRequest)).isError).toBe(true);
  expect(t.calls).toHaveLength(3);
  expect(t.cli).not.toHaveBeenCalled();
});
it.each(["bound","other PR","other base","other branch","head","absent","empty","ambiguous","push"])("bind workflow to PR and base before job reads %s",async problem=>{
  const run = structuredClone(workflow);
  const association = run.pull_requests[0];
  if(problem==="other PR")association.number=8;
  if(problem==="other base")association.base.sha="d".repeat(40);
  if(problem==="other branch")association.base.ref="release";
  if(problem==="head")association.head.sha="c".repeat(40);
  if(problem==="absent")Reflect.deleteProperty(run,"pull_requests");
  if(problem==="empty")run.pull_requests=[];
  if(problem==="ambiguous")run.pull_requests.push({...association,number:8});
  if(problem==="push"){run.event="push";run.pull_requests=[]}
  const t=fixture([{body:pr},{body:{total_count:1,workflow_runs:[run]}},{body:{total_count:1,jobs:[jobs[0]]}},{body:pr}]);
  const response=await t.run(workflowRequest);
  if(problem==="bound"){
    expect(response.isError).toBeFalsy();
    expect(JSON.parse(response.text!).rows[0].pull_requests).toEqual(workflow.pull_requests);
    expect(t.calls).toHaveLength(4);
  }else{
    expect(response.isError).toBe(true);
    expect(t.calls).toHaveLength(2);
  }
  expect(t.cli).not.toHaveBeenCalled();
});

it("matches only controller-selected follow-up lines without returning other content", async () => {
  const marker = "Related: #7";
  const other = { ...pr, number: 8, body: "unrelated text\n" + marker + "\nRelated: #71" };
  const t = fixture([{ body: pr }, { body: [other] }, { body: pr }], "app", [marker]);
  const result = await t.run({ ...args, view: "followups" });
  expect(JSON.parse(result.text!).rows).toEqual([{ number: 8, marker }]);
  expect(result.text).not.toContain("unrelated");
  const missing = fixture([]);
  expect((await missing.run({ ...args, view: "followups" })).isError).toBe(true);
  expect(missing.calls).toEqual([]);
});

const last = (n: number) => ', <https://example.invalid/list?page=' + n + '>; rel="last"';
const prev = '<https://example.invalid/list?page=1>; rel="prev"';
const checks = Array.from({ length: 101 }, (_, i) => ({
  id: i + 1, check_suite: { id: 8 }, app: { id: 2 }, name: "check-" + i, status: "completed", conclusion: "success", head_sha: b
}));
it.each(["zero", "short terminal", "duplicate", "other head", "later invalid association", "selected push"])
("refuses a contradictory workflow batch before job reads (%s)", async issue => {
  const other = { ...workflow, id: 1014 };
  if (issue === "other head") other.head_sha = a;
  if (issue === "later invalid association") other.pull_requests = [];
  if (issue === "selected push") other.event = "push";
  if (issue === "duplicate") other.id = workflow.id;
  const rows = [workflow, other];
  const count = issue === "zero" ? 0 : issue === "short terminal" ? 3 : 2;
  const t = fixture([{ body: pr }, { body: { total_count: count, workflow_runs: rows } }]);
  expect((await t.run(workflowRequest)).isError).toBe(true);
  expect(t.calls).toHaveLength(2);
  expect(t.cli).not.toHaveBeenCalled();
});
it.each(["jobs", "checks", "workflows"])("checks %s totals and last page before the next request", async view => {
  const rows = view === "checks" ? checks : view === "jobs" ? jobs :
    checks.map(row => ({ ...workflow, id: row.id }));
  const key = view === "checks" ? "check_runs" : view === "jobs" ? "jobs" : "workflow_runs";
  for (const [total, link] of [[100, next], [101, next + last(3)], [201, next + last(2)], [3001, next]] as const) {
    const page = { body: { total_count: total, [key]: rows.slice(0, 100) }, link };
    const t = fixture([{ body: pr }, ...(view === "jobs" ? [runPage] : []), page]);
    const request = view === "jobs" ? workflowRequest : { ...args, view };
    expect((await t.run(request)).isError).toBe(true);
    expect(t.calls).toHaveLength(view === "jobs" ? 3 : 2);
    expect(t.cli).not.toHaveBeenCalled();
  }
});
it.each([true, false])("needs proof of the end for a full uncounted terminal page (last announced %s)", async announced => {
  const first = reviews.slice(0, 100);
  const t = fixture([{ body: pr }, { body: first, link: next + (announced ? last(2) : "") },
    { body: first.map(r => ({ ...r, id: r.id + 100 })), link: prev }, { body: pr }]);
  expect(!(await t.run()).isError).toBe(announced);
  expect(t.calls).toHaveLength(announced ? 4 : 3);
});
it("reads complete check pages and preserves literal names", async () => {
  const rows = [...checks];
  rows[100] = { ...rows[100]!, name: "test " };
  const t = fixture([{ body: pr }, { body: { total_count: 101, check_runs: rows.slice(0, 100) }, link: next + last(2) },
    { body: { total_count: 101, check_runs: rows.slice(100) }, link: prev }, { body: pr }]);
  const result = await t.run({ ...args, view: "checks" });
  expect(JSON.parse(result.text!).rows).toEqual(rows);
  expect(t.calls).toHaveLength(4);
});
it.each([b, a])("checks an explicit status commit %s", async sha => {
  const status = { id: 9, context: "CI", creator: { login: "ci" }, state: "success", sha };
  const t = fixture([{ body: pr }, { body: [status] }, { body: pr }]);
  const result = await t.run({ ...args, view: "statuses" });
  expect(!result.isError).toBe(sha === b);
  if (sha === b) expect(JSON.parse(result.text!).rows).toEqual([status]);
  expect(t.calls).toHaveLength(sha === b ? 3 : 2);
});
