import { expect, it, vi } from "vitest";
import { ProxyError, type ProxyResponse } from "./proxy";
import { reviewedChecks } from "./reviewed-checks";

const repo = "example/widgets", sha = "a".repeat(40), other = "b".repeat(40);
const identity = JSON.stringify(["example", "41", "51"]);
const run = {
  id: 7, name: "test ", app: { id: 12, slug: "builder" }, check_suite: { id: 42 }, head_sha: sha,
  status: "completed", conclusion: "success", html_url: "https://fixture.invalid/run",
};
const status = { id: 9, context: "lint", state: "success", target_url: "https://fixture.invalid/status" };
const checks = { total_count: 1, check_runs: [run] };
const combined = { sha, state: "success", total_count: 1, statuses: [status] };
const empty = { sha, state: "pending", total_count: 0, statuses: [] };
const next = '<https://fixture.invalid/more?page=2>; rel="next"';
const reply = (data: unknown): ProxyResponse => ({
  data, status: 200, source: "app", served: "upstream", app: "Reader", evidenceIdentity: identity, link: null,
});
function fixture(first = reply(checks), second = reply(combined)) {
  const read = vi.fn<Parameters<typeof reviewedChecks>[2]>().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  return { read, execute: () => reviewedChecks(repo, sha, read) };
}

it("reads only the two pinned inventories and preserves producer identity, literal names, states and URLs", async () => {
  const creator = { id: 33, login: "lint-bot" };
  const t = fixture(reply(checks), reply({ ...combined, repository: { full_name: "Example/Widgets" },
    statuses: [{ ...status, creator, sha }] }));
  const proof = { page: 1, per_page: 100, total_count: 1, next_page: null, served: "upstream", source: "app" };
  expect(await t.execute()).toEqual({
    repo, ref: sha, state: "success", complete: true, statuses_present: true,
    statuses: [{ id: 9, context: "lint", state: "success", url: status.target_url, creator, sha }],
    check_runs: [{ id: 7, name: "test ", app: run.app, check_suite: run.check_suite, head_sha: sha,
      status: "completed", conclusion: "success", url: run.html_url }],
    check_runs_pagination: { ...proof, filter: "all" }, statuses_pagination: proof,
  });
  expect(t.read.mock.calls).toEqual([
    ["/repos/example/widgets/commits/" + sha + "/check-runs", { page: 1, per_page: 100, filter: "all" }],
    ["/repos/example/widgets/commits/" + sha + "/status", { page: 1, per_page: 100 }],
  ]);
});

it("checks canonical API identities without replacing display URLs or exposing source fields", async () => {
  const root = "https://api.github.com/repos/Example/Widgets", commit_url = root + "/commits/" + sha;
  const source = { complete: true, partial: false, has_more: false, next_page: null, commit_url,
    repository: { full_name: "Example/Widgets", url: root } };
  const t = fixture(reply({ ...checks, ...source, url: commit_url + "/check-runs",
    check_runs: [{ ...run, ...source, url: root + "/check-runs/7" }] }),
    reply({ ...combined, ...source, url: commit_url + "/status",
      statuses: [{ ...status, ...source, url: root + "/statuses/" + sha }] }));
  expect(await t.execute()).toEqual(await fixture().execute());
});

it("rejects partial inventories, continuations and conflicting source links before certifying rows", async () => {
  const root = "https://api.github.com/repos/" + repo;
  for (const change of [{ complete: false }, { page_complete: false }, { has_more: true }, { next_page: 2 }, { partial: true },
    { truncated: true }, { incomplete_results: true }, { errors: ["partial"] }, { error: "partial" },
    { commit_url: root + "/commits/" + other }, { repository: { full_name: "example/else" } }]) {
    for (const first of [{ ...checks, ...change }, { ...checks, check_runs: [{ ...run, ...change }] }]) {
      const t = fixture(reply(first));
      await expect(t.execute()).rejects.toThrow(/Do not retry/);
      expect(t.read).toHaveBeenCalledTimes(1);
    }
    for (const second of [{ ...combined, ...change }, { ...combined, statuses: [{ ...status, ...change }] }])
      await expect(fixture(reply(checks), reply(second)).execute()).rejects.toThrow(/Do not retry/);
  }
  for (const url of [root + "/check-runs/8", root.replace("widgets", "else") + "/check-runs/7"]) {
    const t = fixture(reply({ ...checks, check_runs: [{ ...run, url }] }));
    await expect(t.execute()).rejects.toThrow(/Do not retry/);
    expect(t.read).toHaveBeenCalledTimes(1);
  }
  for (const second of [{ ...combined, url: root + "/commits/" + other + "/status" },
    { ...combined, statuses: [{ ...status, url: root + "/statuses/" + other }] }])
    await expect(fixture(reply(checks), reply(second)).execute()).rejects.toThrow(/Do not retry/);
});

it("distinguishes no commit statuses from pending and never converts check runs into a status", async () => {
  const absent = await fixture(reply(checks), reply(empty)).execute();
  expect(absent).toMatchObject({ complete: true, state: "pending", statuses_present: false, statuses: [],
    statuses_pagination: { total_count: 0 } });
  const pending = { id: 4, context: "publish", state: "pending", target_url: null };
  const t = fixture(reply({ total_count: 2, check_runs: [
    { ...run, status: "in_progress", conclusion: null }, { ...run, id: 8, conclusion: "failure" },
  ] }), reply({ ...empty, total_count: 1, statuses: [pending] }));
  expect(await t.execute()).toMatchObject({ complete: true, state: "pending", statuses_present: true,
    statuses: [{ context: "publish", state: "pending", url: null }],
    check_runs: [{ status: "in_progress", conclusion: null }, { id: 8, conclusion: "failure" }] });
});

it("preserves combined failure over pending and a row without optional creator or SHA", async () => {
  const statuses = [{ ...status, state: "error" }, { id: 10, context: "ship", state: "pending" }];
  const t = fixture(reply({ total_count: 0, check_runs: [] }), reply({ sha, state: "failure", total_count: 2, statuses }));
  expect(await t.execute()).toMatchObject({ state: "failure", complete: true, check_runs: [],
    statuses: [{ state: "error" }, { state: "pending" }] });
});

it("reports a failed check even with a successful combined status", async () => {
  const failed = { ...run, conclusion: "failure", completed_at: "2026-12-29T18:00:00Z" };
  const t = fixture(reply({ ...checks, check_runs: [failed] }));
  expect(await t.execute()).toMatchObject({ state: "success", complete: true,
    check_runs: [{ id: 7, conclusion: "failure", completed_at: failed.completed_at }] });
});

it.each(["check_runs", "statuses"] as const)("accepts exactly 100 %s and stops on a 101st row or any continuation", async key => {
  const rows = Array.from({ length: 100 }, (_, i) => key === "check_runs"
    ? { ...run, id: i + 1, name: "build-" + i } : { ...status, id: i + 1, context: "job-" + i });
  function batch(total_count: number, link: string | null) {
    const data = key === "check_runs" ? { total_count, check_runs: rows } : { sha, state: "success", total_count, statuses: rows };
    const response = { ...reply(data), link };
    return key === "check_runs" ? fixture(response) : fixture(reply(checks), response);
  }
  const exact = await batch(100, null).execute();
  expect(exact).toMatchObject({ complete: true, [key + "_pagination"]: { total_count: 100, next_page: null } });
  expect(exact).toHaveProperty(key + ".length", 100);
  for (const [total, link] of [[101, next], [101, null], [100, next], [100, ""], [100, "malformed"], [99, null]] as const) {
    const t = batch(total, link);
    await expect(t.execute()).rejects.toThrow(/Do not retry/);
    expect(t.read).toHaveBeenCalledTimes(key === "check_runs" ? 1 : 2);
  }
  rows.push(key === "check_runs" ? { ...run, id: 101, name: "extra" } : { ...status, id: 101, context: "extra" });
  await expect(batch(101, null).execute()).rejects.toThrow(/Do not retry/);
});

it("refuses ambiguous repository and head inputs before reading", async () => {
  const { read } = fixture();
  for (const invalid of ["Example/widgets", repo + ".git", "example/..", repo + "/extra", repo + "?ref=x", " " + repo])
    await expect(reviewedChecks(invalid, sha, read)).rejects.toThrow();
  for (const invalid of ["main", sha.slice(1), sha.toUpperCase(), "0".repeat(40), sha + "/", sha + "\n"])
    await expect(reviewedChecks(repo, invalid, read)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it.each([1, 2])("rejects stale, partial, denied or unbound response %i without another read", async step => {
  const bad: Partial<ProxyResponse>[] = [
    { status: 206 }, { status: 403 }, { served: "cache" }, { served: "stale" }, { served: "revalidated" },
    { source: "gh" }, { source: null }, { evidenceIdentity: undefined }, { evidenceIdentity: " " }, { link: undefined },
    { data: null }, { data: {} },
  ];
  if (step === 2) bad.push({ evidenceIdentity: JSON.stringify(["example", "41", "52"]) });
  for (const change of bad) {
    const t = step === 1 ? fixture({ ...reply(checks), ...change }) : fixture(reply(checks), { ...reply(combined), ...change });
    await expect(t.execute()).rejects.toThrow(/Do not retry/);
    expect(t.read).toHaveBeenCalledTimes(step);
  }
  const denied = new ProxyError("denied", "Rule denial. Do not retry.");
  const read = vi.fn<Parameters<typeof reviewedChecks>[2]>();
  if (step === 2) read.mockResolvedValueOnce(reply(checks));
  read.mockRejectedValueOnce(denied);
  await expect(reviewedChecks(repo, sha, read)).rejects.toBe(denied);
  expect(read).toHaveBeenCalledTimes(step);
});

it("stops before requesting status on a malformed, partial, duplicate or wrong-head check", async () => {
  for (const invalid of [
    { ...checks, errors: [] }, { ...checks, incomplete_results: true }, { ...checks, repository: { full_name: "else/widgets" } },
    { ...checks, sha: other }, { ...checks, head_sha: other }, { ...checks, partial: true },
    { total_count: 2, check_runs: [run, run] }, { total_count: 1 }, { check_runs: [run] }, { ...checks, total_count: "1" },
    ...[{ id: 0 }, { name: " " }, { app: null }, { app: { id: -1 } }, { head_sha: other }, { head_sha: undefined },
      { sha: other }, { check_suite: { id: 42, head_sha: other } }, { completed_at: null }, { status: "waiting" },
      { status: "done" }, { conclusion: null }, { conclusion: "approved" }, { errors: ["partial"] }]
      .map(change => ({ ...checks, check_runs: [{ ...run, ...change }] })),
  ]) {
    const t = fixture(reply(invalid));
    await expect(t.execute()).rejects.toThrow(/Do not retry/);
    expect(t.read).toHaveBeenCalledTimes(1);
  }
});

it("rejects conflicting combined states, counts, contexts, provenance and empty evidence", async () => {
  for (const invalid of [
    { ...combined, error: "partial" }, { ...combined, errors: [] }, { ...combined, sha: undefined }, { ...combined, sha: other },
    { ...combined, head_sha: other }, { ...combined, truncated: true }, { ...combined, message: "denied" },
    { ...combined, repository: { full_name: "example/other" } }, { ...combined, state: "pending" }, { ...empty, state: "success" },
    { ...combined, statuses: null }, { ...combined, total_count: undefined }, { ...combined, total_count: 2 },
    { ...combined, total_count: 2, statuses: [status, { ...status, context: "other" }] },
    { ...combined, total_count: 2, statuses: [status, { ...status, id: 11, context: "LINT" }] },
    ...[{ id: null }, { context: "" }, { state: "failure" }, { state: "active" }, { sha: other }, { head_sha: other }, { creator: {} }]
      .map(change => ({ ...combined, statuses: [{ ...status, ...change }] })),
  ]) {
    await expect(fixture(reply(checks), reply(invalid)).execute()).rejects.toThrow(/Do not retry/);
  }
  await expect(fixture(reply({ total_count: 0, check_runs: [] }), reply(empty)).execute()).rejects.toThrow(/Do not retry/);
});
