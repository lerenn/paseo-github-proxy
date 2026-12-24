import { expect, it, vi } from "vitest";
import { defaultConfig, presetPolicy } from "../shared/config";
import { ActivityLog } from "./activity";
import { ResponseCache } from "./cache";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { buildTools as normalTools } from "./tools";
import { createKit } from "./toolkit";
import { evidenceTool } from "./pr-evidence";

const repo = "demo/project";
const pull = "/repos/" + repo + "/pulls/7";
const head = "b".repeat(40), base = "a".repeat(40);
const identity = { number: 7, state: "open", draft: false, merged_at: null, body: "",
  user: { login: "author" }, base: { ref: "main", sha: base, repo: { full_name: repo } },
  head: { sha: head, ref: "fixture" }, mergeable: true };

function fixture() {
  const calls: string[] = [];
  const cli = vi.fn(() => { throw Error("Unexpected CLI"); });
  const app = { id: "x", appId: "1", installationId: "2", label: "fixture", owners: ["demo"], organization: "", default: false };
  const config = { ...defaultConfig(), activeSource: "app" as const, fallbackOnRateLimit: false,
    policy: presetPolicy("read_only"), allowedOwners: ["demo"] };
  const proxy = new GithubProxy({
    config: () => config, gh: { id: "gh", configured: cli, token: cli, invalidate: cli },
    apps: { list: () => [app], source: () => ({ id: "app", configured: () => true, token: async () => "fixture", invalidate: cli }) },
    cache: new ResponseCache(null), tracker: new RateLimitTracker(), activity: new ActivityLog(),
    fetch: async (url, opts) => {
      expect(opts.method).toBe("GET");
      const path = new URL(url).pathname;
      calls.push(url.slice(url.indexOf(path)));
      const reply = path === pull ? identity : [];
      return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(reply) };
    },
  });
  const deps = { proxy, softRule: false, beforeEvidenceRead: () => {} };
  const tools = [...normalTools(deps), evidenceTool(createKit(deps))];
  async function run(name: string, input: unknown) {
    const tool = tools.find(t => t.name === name)!;
    return tool.execute(tool.input.parse(input), {
      agent: { id: "worker", title: "Worker", cwd: ".", workspaceId: null, parentAgentId: null, provider: "x", background: false, metadata: {} },
      paseo: {} as never, signal: new AbortController().signal,
    });
  }
  const get = (path: string, params = {}, method = "GET") => run("github_api", { kind: "rest", method, path, params });
  const evidence = () => run("github_pr_evidence", { repo, number: 7, head, base, view: "reviews" });
  return { calls, cli, config, get, evidence };
}

it("keeps encoded filters and repeated keys while explicit page zero wins", async () => {
  const t = fixture();
  const path = pull + "/files";
  expect((await t.get(path + "?page=2&page=3&label=a%26b&label=c&ref=topic%2Fname", {page: 0, label: ""})).isError).toBeFalsy();
  expect(t.calls).toEqual([path + "?page=0&label=a%26b&label=c&ref=topic%2Fname"]);
  expect(t.cli).not.toHaveBeenCalled();
});

it("uses the effective parameters for both classification and caching", async () => {
  const t = fixture();
  const path = pull + "/files";
  await t.get(path + "?per_page=5&page=3", { per_page: 100, page: 2 });
  await t.get(path, { per_page: 100, page: 2 });
  await t.get(path + "?per_page=5&page=3");
  expect(t.calls).toEqual([path + "?per_page=100&page=2", path + "?per_page=5&page=3"]);
  t.config.allowedOwners = ["other"];
  expect((await t.get(path + "?per_page=100&page=2")).isError).toBe(true);
  expect(t.calls).toHaveLength(2);
  expect(t.cli).not.toHaveBeenCalled();
});

it.each(["?", "?bare", "?state=%", "?state=a/b", "?state=a#b", "?state=a&&page=2"])(
  "rejects malformed inline GET %s even with explicit params", async suffix => {
    const t = fixture();
    expect((await t.get(pull + suffix, { state: "open" })).isError).toBe(true);
    expect(t.calls).toEqual([]);
    expect(t.cli).not.toHaveBeenCalled();
  });

it("does not satisfy fresh reviews from a warm inline GET on the same App", async () => {
  const t = fixture();
  const page = pull + "/reviews?per_page=100&page=1";
  expect((await t.get(page)).isError).toBeFalsy();
  expect((await t.get(pull)).isError).toBeFalsy();
  const result = await t.evidence();
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(result.text!)).toMatchObject({ complete: true, pages: [0], head, base, rows: [] });
  expect(t.calls).toEqual([page, pull, pull, page, pull]);
  t.config.allowedOwners = ["other"];
  expect((await t.evidence()).isError).toBe(true);
  expect(t.calls).toHaveLength(5);
  expect(t.cli).not.toHaveBeenCalled();
});
