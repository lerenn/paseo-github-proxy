import { z } from "zod";
import type { Action } from "../shared/actions";
import { ProxyError } from "./proxy";
import { requestSchema, requireProof, verifySource } from "./publication-source";
import type { PublicationStore, Stage, Stop } from "./publication-store";
import type { Kit } from "./toolkit";

const refSchema = z.object({ref: z.string(), object: z.object({type: z.literal("commit"), sha: z.string()})});
const commitSchema = z.object({
  sha: z.string(), tree: z.object({sha: z.string()}), parents: z.array(z.object({sha: z.string()})).length(1),
});
const repoSchema = z.object({
  id: z.number().int(), full_name: z.string(), default_branch: z.string(), archived: z.literal(false), disabled: z.literal(false),
});
const objectSchema = z.object({sha: z.string()});
const read: Action[] = ["read", "generic_api_read"];
const write: Action[] = [...read, "generic_api_write", "create_branch", "write_file"];

export interface Publisher {
  store: PublicationStore;
  lifetime: AbortSignal;
  now: () => number;
}

export function publicationTool({tool, proxy}: Kit, publisher: Publisher) {
  return tool("github_publish_commit",
    "Create one new unprotected topic for a reviewed local commit by approved operation ID. " +
    "Status reads local receipts. Reconcile checks current remote evidence without writing. Never repeat a publication.",
    requestSchema, async (input, ctx, call) => {
      let phase = "admission";
      let delivery: Stop["delivery"] = "local";
      let saveStop: ((detail: Stop) => void) | undefined;
      let pending = false;
      let consumed = false;
      let operation = "";
      try {
        const request = requestSchema.parse(input);
        operation = request.operation;
        const publishing = request.action === "publish";
        const record = publisher.store.open(operation, request.action === "status");
        const a = record.approval;
        const caller = () => requireProof(!ctx.signal.aborted && !publisher.lifetime.aborted &&
          ctx.agent.id === a.agentId && ctx.agent.workspaceId === a.workspaceId);
        caller();
        const actions = publishing ? write : read;
        const authorize = proxy.publicationGuard(a, actions);
        const initial = record.snapshot();
        let last = initial.last;
        const result = () => ({operation, last: last ?? "unused", head: a.head, tree: a.tree,
          outcome: last === "verified" ? "verified" : last ? "unknown" : "unused"});
        if (request.action === "status") {
          authorize();
          caller();
          return JSON.stringify({...result(), stopped: initial.stopped});
        }
        const stopped = initial.stopped;

        function check() {
          // Validate expensive, mutable evidence first. The store reopens the
          // decision after scanning both logs. No await before the handoff.
          const history = record.history();
          requireProof(history.at(-1) === last && (!publishing || !stopped));
          authorize();
          const minimum = record.confirm();
          caller();
          const now = publisher.now();
          requireProof(Number.isSafeInteger(now) && now >= minimum && now < a.expiresAt);
        }
        check();
        const path = "/repos/" + a.repo;
        const ref = "refs/heads/" + a.topic;
        async function send(name: string, suffix: string, body?: unknown, intent?: Stage) {
          phase = name;
          delivery = "before-dispatch";
          check();
          const response = await proxy.rest(call.ctx, {
            path: path + suffix, method: body ? "POST" : "GET", body, actions: body ? write : read,
            publication: {check, token(stage) { phase = stage ?? name; }, dispatch() {
              if (intent) {
                record.append(intent);
                last = intent;
                pending = true;
              }
              delivery = "dispatch-intent";
            }},
          });
          delivery = "response";
          check();
          requireProof(response.status === (body ? 201 : 200) && !response.link &&
            response.source === "app" && response.served === "upstream");
          return response.data;
        }
        async function repository() {
          const info = repoSchema.parse(await send("repository", ""));
          requireProof(info.id === a.repositoryId && info.full_name.toLowerCase() === a.repo && info.default_branch === a.base);
        }
        async function base() {
          const branch = refSchema.parse(await send("base", "/git/ref/heads/" + a.base));
          requireProof(branch.ref === "refs/heads/" + a.base && branch.object.sha === a.parent);
        }
        function exactRef(data: unknown) {
          const branch = refSchema.parse(data);
          requireProof(branch.ref === ref && branch.object.sha === a.head);
        }
        function exactCommit(data: unknown) {
          const commit = commitSchema.parse(data);
          requireProof(commit.sha === a.head && commit.tree.sha === a.tree && commit.parents[0].sha === a.parent);
        }
        async function evidence() {
          await repository();
          await base();
          exactRef(await send("read-ref", "/git/ref/heads/" + a.topic));
          exactCommit(await send("read-commit", "/git/commits/" + a.head));
          check();
        }
        if (!publishing) {
          requireProof(last && last !== "claim");
          if (last.startsWith("tree") || last.startsWith("commit")) {
            await repository();
            await base();
            const isTree = last.startsWith("tree");
            if (isTree) {
              const tree = objectSchema.parse(await send("read-tree", "/git/trees/" + a.tree));
              requireProof(tree.sha === a.tree);
            } else {
              exactCommit(await send("read-commit", "/git/commits/" + a.head));
            }
            check();
            return JSON.stringify({...result(), observation: isTree ? "matching-tree" : "matching-commit"});
          }
          await evidence();
          return JSON.stringify({...result(), observation: "matching-ref-and-commit"});
        }
        requireProof(!last);
        phase = "source";
        const source = verifySource(a, record.source());
        phase = "claim";
        check();
        record.consume();
        consumed = true;
        saveStop = record.stop;
        last = "claim";

        async function eligible() {
          await repository();
          const rules = await send("rules", "/rules/branches/" + a.topic);
          requireProof(Array.isArray(rules) && !rules.length);
          const matching = await send("topic", "/git/matching-refs/heads/" + a.topic);
          requireProof(Array.isArray(matching) && !matching.length);
          await base();
        }
        function accept(stage: Stage) {
          check();
          record.append(stage);
          last = stage;
          pending = false;
        }
        await eligible();
        const tree = objectSchema.parse(await send("tree", "/git/trees", source.tree, "tree-intent"));
        requireProof(tree.sha === a.tree);
        accept("tree");
        await eligible();
        exactCommit(await send("commit", "/git/commits", source.commit, "commit-intent"));
        accept("commit");
        await eligible();
        exactRef(await send("ref", "/git/refs", {ref, sha: a.head}, "ref-intent"));
        accept("ref");
        await evidence();
        accept("verified");
        check();
        return JSON.stringify(result());
      } catch (error) {
        const e = error instanceof ProxyError ? error : null;
        const rule = e?.denial ? e.denial.rule ?? "default policy" : undefined;
        const reason = e?.kind === "http" && e.status === null ? (e.message === "Timeout" ? "timeout" : "transport") : !e || e.kind === "invalid" ? "proof-or-storage" : e.kind;
        const detail: Stop = {phase, delivery, reason, http:e?.status ?? undefined};
        try { saveStop?.(detail); } catch { /* Missing or split receipts remain spent and require operator reconciliation. */ }
        throw new ProxyError(e?.kind ?? "invalid", JSON.stringify({
          operation, phase, delivery, outcome: pending || consumed ? "unknown" : "stopped",
          reason, rule, http: e?.status ?? undefined,
          instruction: "Stop. Do not retry. Preserve receipts for reconciliation.",
        }));
      }
    });
}
