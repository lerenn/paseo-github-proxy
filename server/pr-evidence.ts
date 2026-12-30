import { createHash } from "node:crypto";
import { z } from "zod";
import { matchesUrl } from "./read-evidence";
import type { Kit } from "./toolkit";

const id = z.number().int().positive();
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const name = z.string().min(1).max(255).refine(s => s.trim().length > 0);
const identity = z.object({
  number: id, state: z.enum(["open", "closed"]), merged_at: z.iso.datetime().nullable(),
  user: z.object({ login: name }), draft: z.boolean(), body: z.string().nullable(),
  base: z.object({ ref: name, sha, repo: z.object({ full_name: name }) }),
  head: z.object({ sha, ref: name }), mergeable: z.boolean().nullable(),
});
const shapes = {
  reviews: z.object({ id, state: name, commit_id: sha, submitted_at: z.iso.datetime(), user: z.object({ login: name }) }),
  checks: z.object({ id, name, head_sha: sha, check_suite:z.object({id}), app: z.object({ id }), status: name, conclusion: name.nullable() }),
  workflows: z.object({
    pull_requests: z.array(z.object({
      number: id, head: z.object({ sha }), base: z.object({ ref: name, sha })
    })).optional(),
    id, workflow_id: id, check_suite_id:id, head_sha: sha, run_attempt: id, status: name, conclusion: name.nullable(), event: name }),
  statuses: z.object({ id, context: name, sha: sha.optional(), state: name, creator: z.object({ login: name }) }),
  followups: z.object({ number: id, body: z.string().nullable(), base: z.object({ repo: z.object({ full_name: name }) }) }),
};
const input = z.strictObject({
  repo: name, number: id, head: sha, base: sha, buildWorkflows: z.array(id).nonempty().max(30).optional(),
  view: z.enum(["identity", "followups", "reviews", "checks", "workflows", "statuses"]),
});
function requireRead(ok: unknown): asserts ok {
  if (!ok) throw Error("Incomplete or changed PR evidence. Stop and report.");
}
// Never request a URL from a response. Reconstruct the next request from fixed inputs.
export function continuation(link: string | null, page: number, chain: { last?: number },
  limits: { maxPage: number; collection?: { collections: readonly string[]; perPage: number } } = { maxPage: 30 }): boolean {
  if (!link) {
    requireRead(chain.last === undefined || chain.last === page);
    return false;
  }
  const seen = new Set<string>();
  for (const part of link.split(",")) {
    const match = /^<([^>]+)>;\s*rel="(prev|next|first|last)"$/.exec(part.trim());
    requireRead(match && !seen.has(match[2]) && URL.canParse(match[1]));
    seen.add(match[2]);
    const url = new URL(match[1]);
    const pages = url.searchParams.getAll("page");
    requireRead(pages.length === 1 && /^[1-9]\d*$/.test(pages[0]) && Number.isSafeInteger(+pages[0]));
    if (limits.collection) {
      // Check the original link, including last. URL parsing alone normalizes path segments.
      const { collections, perPage } = limits.collection;
      const pg = "page=" + pages[0], size = "per_page=" + perPage;
      requireRead(collections.some(collection =>
        matchesUrl(match[1], collection + "?" + pg + "&" + size) ||
        matchesUrl(match[1], collection + "?" + size + "&" + pg)));
      requireRead(page > 1 || match[2] !== "first");
    }
    if (match[2] === "next") requireRead(+pages[0] === page + 1);
    if (match[2] === "first") requireRead(+pages[0] === 1);
    if (match[2] === "prev") requireRead(+pages[0] === page - 1);
    if (match[2] === "last") {
      const last = Number(pages[0]);
      requireRead(last > page && last <= limits.maxPage && (chain.last === undefined || chain.last === last));
      chain.last = last;
    }
  }
  requireRead(!seen.has("last") || seen.has("next"));
  requireRead(page === 1 || seen.has("prev"));
  const more = seen.has("next");
  requireRead(chain.last === undefined || (page <= chain.last && (page < chain.last) === more));
  return more;
}
// All requests use 100 rows per page. Validate the response before requesting
// another page or expanding any dependent workflow jobs.
function pageComplete(page: number, size: number, more: boolean, last?: number, total?: number) {
  requireRead(page === 1 || size > 0);
  requireRead(!more || (page < 30 && size === 100));
  if (total === undefined) {
    // A backwards link alone cannot prove that a full page was the last.
    requireRead(more || size < 100 || last === page);
    return;
  }
  const end = (page - 1) * 100 + size;
  requireRead(total <= 3000 && (more ? end < total : end === total));
  requireRead(last === undefined || last === Math.ceil(total / 100));
}
export function evidenceTool(kit: Kit, markers?: readonly string[]) {
  return kit.tool("github_pr_evidence",
    "Read complete fresh evidence for one pinned PR. Exact head and base commit required. Stop on any error.",
    input, async (args, _ctx, c) => {
      const i = input.parse(args);
      requireRead(!i.buildWorkflows || (i.view==="workflows" && new Set(i.buildWorkflows).size===i.buildWorkflows.length));
      requireRead(i.view !== "followups" || (markers?.length && new Set(markers).size === markers.length));
      const repo = await c.repo(i.repo);
      const base = "/repos/" + repo;
      const pull = base + "/pulls/" + i.number;
      const commit = base + "/commits/" + i.head;
      const started = Date.now();
      let identityKey: string | undefined;
      const authorize = c.ctx.beforeEvidenceRead;
      requireRead(authorize);
      c.ctx.beforeEvidenceRead = (candidate) => {
        requireRead(!_ctx.signal?.aborted && Date.now() - started <= 30000);
        requireRead(candidate === undefined || identityKey === undefined || candidate === identityKey);
        authorize(candidate && createHash("sha256").update(candidate).digest("hex"));
      };
      const read = async (path: string, query?: Record<string, string | number>) => {
        c.ctx.beforeEvidenceRead!();
        const r = await kit.get(c, path, query);
        requireRead(r.status === 200 && r.served === "upstream" && r.source === "app");
        requireRead(r.evidenceIdentity && (identityKey === undefined || identityKey === r.evidenceIdentity));
        identityKey = r.evidenceIdentity;
        return r;
      };
      const pin = async () => {
        const p = identity.parse((await read(pull)).data);
        requireRead(p.number === i.number && p.base.repo.full_name === repo && p.base.sha === i.base && p.head.sha === i.head);
        return {
          author: p.user.login, state: p.state, merged: !!p.merged_at, draft: p.draft,
          target: p.base.ref, branch: p.head.ref, mergeable: p.mergeable
        };
      };
      // Endpoints come solely from registered inputs and parsed numeric run identifiers.
      // Keep check-run URLs as data. Never follow one.
      const jobsFor = async (run:z.infer<typeof shapes.workflows>)=>{
        const job=z.object({id,run_id:id,run_attempt:id,head_sha:sha,name,status:name,conclusion:name.nullable(),check_run_url:z.string()});
        const list=[], ids=new Set<number>(),checks=new Set<number>(),chain:{last?:number}={};
        const prefix="https://api.github.com"+base+"/check-runs/";
        let total:number|undefined;
        for(let page=1; ; page++){
          requireRead(page<=30);
          const r=await read(base+"/actions/runs/"+run.id+"/attempts/"+run.run_attempt+"/jobs",{per_page:100,page});
          const data=z.object({total_count:z.number().int().nonnegative(),jobs:z.array(job).max(100)}).parse(r.data);
          requireRead(total===undefined || total===data.total_count);
          total=data.total_count;
          const more=continuation(r.link,page,chain);
          pageComplete(page, data.jobs.length, more, chain.last, total);
          for(const j of data.jobs){
            const checkId=id.parse(Number(j.check_run_url.slice(prefix.length)));
            requireRead(j.check_run_url===prefix+checkId && !ids.has(j.id) && !checks.has(checkId) &&
              j.head_sha===i.head && j.run_id===run.id && j.run_attempt===run.run_attempt);
            ids.add(j.id);checks.add(checkId);
            list.push({id:j.id,name:j.name,run_id:j.run_id,run_attempt:j.run_attempt,check_id:checkId,
              head_sha:j.head_sha,status:j.status,conclusion:j.conclusion});
          }
          if(!more)break;
        }
        requireRead(list.length===total);
        return list;
      };
      const pr = await pin();
      const rows: unknown[] = [];
      const builds: { index: number; run: z.infer<typeof shapes.workflows> }[] = [];
      const pages: number[] = [];
      const ids = new Set<number>();
      if (i.view !== "identity") {
        const view = i.view;
        const path = {
          reviews: pull + "/reviews", followups: base + "/pulls", checks: commit + "/check-runs",
          workflows: base + "/actions/runs", statuses: commit + "/statuses"
        }[view];
        const key = view === "checks" ? "check_runs" : view === "workflows" ? "workflow_runs" : null;
        let total: number | undefined;
        const chain: { last?: number } = {};
        for (let page = 1; ; page++) {
          requireRead(page <= 30);
          const r = await read(path, {
            per_page: 100, page,
            ...(view === "followups" ? { state: "all", sort: "created", direction: "desc" } : {}),
            ...(view === "workflows" ? { head_sha: i.head } : {})
          });
          const data = r.data as Record<string, unknown>;
          if (key) {
            const count = z.number().int().nonnegative().parse(data.total_count);
            requireRead(total === undefined || total === count);
            total = count;
          }
          const batch = z.array(shapes[view]).max(100).parse(key ? data[key] : data);
          const more = continuation(r.link, page, chain);
          pageComplete(page, batch.length, more, chain.last, total);
          pages.push(batch.length);
          for (const row of batch) {
            const n = "id" in row ? row.id : row.number;
            requireRead(!ids.has(n));
            ids.add(n);
            if ("head_sha" in row) requireRead(row.head_sha === i.head);
            if ("sha" in row && row.sha !== undefined) requireRead(row.sha === i.head);
            // The repository is fixed by the endpoint. A shared head alone is ambiguous.
            if ("workflow_id" in row && row.event === "pull_request") {
              const links = row.pull_requests;
              requireRead(links?.length === 1 && links[0].number === i.number &&
                links[0].head.sha === i.head && links[0].base.sha === i.base && links[0].base.ref === pr.target);
            }
            if ("body" in row) {
              requireRead(row.base.repo.full_name === repo);
              for (const line of (row.body ?? "").split(/\r?\n/)) {
                if (markers!.includes(line)) {
                  rows.push({ number: n, marker: line });
                }
              }
            } else if ("workflow_id" in row && i.buildWorkflows?.includes(row.workflow_id)){
              requireRead(row.event === "pull_request");
              builds.push({ index: rows.length, run: row });
              rows.push(row);
            } else rows.push(row);
          }
          if (!more) break;
        }
        requireRead(total === undefined || total === ids.size);
        for (const { index, run } of builds) rows[index] = { ...run, jobs: await jobsFor(run) };
        requireRead(JSON.stringify(await pin()) === JSON.stringify(pr));
      }
      const ended = Date.now();
      requireRead(ended >= started && ended - started <= 30000 && !_ctx.signal?.aborted);
      requireRead(identityKey);
      const provider = createHash("sha256").update(identityKey).digest("hex");
      const text = JSON.stringify({ version: 2, provider, repo:i.repo,number:i.number,head:i.head,base:i.base,view:i.view,pr, started, ended, pages, complete: true, rows });
      requireRead(Buffer.byteLength(text) <= 65536);
      return text;
    });
}
