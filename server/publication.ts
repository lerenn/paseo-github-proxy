import { z } from "zod";
import { confirmsUnqueued, PR_STATE_QUERY } from "./mergequeue";
import type { Action } from "../shared/actions";
import { ProxyError, type PublicationFence } from "./proxy";
import { digest, requireProof, verifySource } from "./publication-source";
import { isDeepStrictEqual } from "node:util";
import { withPublication, publicationInput, ProtocolFailure, type Publisher } from "./publication-host";
import type { Stage, Stop } from "./publication-store";
import type { Kit } from "./toolkit";

const refSchema = z.object({ref: z.string(), object: z.object({type: z.literal("commit"), sha: z.string()})});
const commitSchema = z.object({
  sha: z.string(), tree: z.object({sha: z.string()}), parents: z.array(z.object({sha: z.string()})).length(1),
});
const repoSchema = z.object({
  id: z.number().int(), node_id: z.string().min(1).optional(), full_name: z.string(), default_branch: z.string(), archived: z.literal(false), disabled: z.literal(false),
});
const side = z.object({
  ref: z.string(), sha: z.string(), repo: z.object({id: z.number().int(), full_name: z.string()}),
});
const pullSchema = z.object({
  number: z.number().int(), state: z.literal("open"), merged: z.literal(false),
  draft: z.literal(false), auto_merge: z.null(), head: side, base: side,
});
const topicSchema = z.object({name: z.string(), protected: z.literal(false), commit: z.object({sha: z.string()})});
const advance = `mutation AdvanceReviewedTopic($input: UpdateRefsInput!) {
  updateRefs(input: $input) { clientMutationId }
}`;
const objectSchema = z.object({sha: z.string()});
const read: Action[] = ["read", "generic_api_read"];
const write: Action[] = [...read, "generic_api_write", "create_branch", "write_file"];

const update: Action[] = [...write, "update_pr"];

export function publicationTool({tool, proxy}: Kit, publisher: Publisher) {
  return tool("github_publish_commit",
    "Publish once to a new topic or fast-forward an open same-repository PR on an unprotected topic. " +
    "For an update include reviewed.fastForward {pr, baseSha}. Parent must be the current PR head. " +
    "Require exact human approval, independent review and applicable fresh live QA. " +
    "For publish pass reviewed with the exact pins of the private workspace export. Never pass source, paths or an operation with reviewed. " +
    "Status reads the returned receipt by operation. Preflight and reconcile are legacy host checks. Stop on any failure. No retries.",
    publicationInput, (input, ctx, call) => withPublication(publisher, ctx, publicationInput.parse(input),
      (a, writing) => proxy.publicationGuard(a, writing ? (a.fastForward ? update : write) : read), repo => proxy.publicationApp(repo),
      async (operation, publishing, open, expected, fence, prepared) => {
      let phase = "admission";
      let delivery: Stop["delivery"] = "local";
      let saveStop: ((detail: Stop) => void) | undefined;
      try {
        const record = open();
        requireProof(isDeepStrictEqual(record.approval, expected) && record.binding === digest(JSON.stringify(expected)));
        const a = expected;
        const caller = () => requireProof(!ctx.signal.aborted && !publisher.lifetime.aborted &&
          ctx.agent.id === a.agentId && ctx.agent.workspaceId === a.workspaceId);
        caller();
        const ff = a.fastForward;
        const actions = publishing ? (ff ? update : write) : read;
        const authorize = proxy.publicationGuard(a, actions);
        const initial = record.snapshot();
        let last = initial.last;
        const result = () => ({operation, last: last ?? "unused", head: a.head, tree: a.tree,
          outcome: last === "verified" ? "verified" as const : "unknown" as const});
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
        function dispatch(name: string, intent?: Stage): PublicationFence {
          phase = name;
          delivery = "before-dispatch";
          check();
          return {send: fence, check, token(stage) { phase = stage ?? name; }, dispatch() {
            if (intent) {
              record.append(intent);
              last = intent;
            }
            delivery = "dispatch-intent";
          }};
        }
        function received(response: Awaited<ReturnType<typeof proxy.rest>>, status: number) {
          delivery = "response";
          check();
          requireProof(response.status === status && !response.link &&
            response.source === "app" && response.served === "upstream");
          return response.data;
        }
        async function send(name: string, suffix: string, body?: unknown, intent?: Stage) {
          return received(await proxy.rest(call.ctx, {
            path: path + suffix, method: body ? "POST" : "GET", body, actions: body ? actions : read,
            publication: dispatch(name, intent),
          }), body ? 201 : 200);
        }
        async function repository() {
          const info = repoSchema.parse(await send("repository", ""));
          requireProof(info.id === a.repositoryId && info.full_name.toLowerCase() === a.repo && info.default_branch === a.base);
          return info.node_id;
        }
        async function base() {
          const branch = refSchema.parse(await send("base", "/git/ref/heads/" + a.base));
          requireProof(branch.ref === "refs/heads/" + a.base && branch.object.sha === (ff?.baseSha ?? a.parent));
        }
        async function existing(expectedHead: string) {
          requireProof(ff);
          const pull = pullSchema.parse(await send("pull", "/pulls/" + ff.pr));
          requireProof(pull.number === ff.pr && pull.head.ref === a.topic && pull.head.sha === expectedHead &&
            pull.base.ref === a.base && pull.base.sha === ff.baseSha &&
            [pull.head, pull.base].every(s => s.repo.id === a.repositoryId && s.repo.full_name.toLowerCase() === a.repo));
          const topic = topicSchema.parse(await send("branch", "/branches/" + a.topic));
          requireProof(topic.name === a.topic && topic.commit.sha === expectedHead);
        }
        async function queue(head: string) {
          requireProof(ff);
          const [owner, name] = a.repo.split("/");
          const response = await proxy.graphql(call.ctx, {
            repo: a.repo, query: PR_STATE_QUERY, variables: {owner, name, number: ff.pr},
            actions: read, publication: dispatch("queue"),
          });
          received(response, 200);
          requireProof(confirmsUnqueued(response, {...a, ...ff, head}));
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
          if (ff) await existing(a.head);
          exactRef(await send("read-ref", "/git/ref/heads/" + a.topic));
          exactCommit(await send("read-commit", "/git/commits/" + a.head));
          if (ff) await queue(a.head);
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
            return {...result(), observation: isTree ? "matching-tree" : "matching-commit"};
          }
          await evidence();
          return {...result(), observation: "matching-ref-and-commit"};
        }
        requireProof(!last);
        phase = "source";
        const source = prepared ?? verifySource(a, record.source());
        phase = "claim";
        check();
        record.consume();
        saveStop = record.stop;
        last = "claim";

        async function eligible() {
          const node = await repository();
          const rules = await send("rules", "/rules/branches/" + a.topic);
          requireProof(Array.isArray(rules) && !rules.length);
          if (ff) {
            requireProof(node);
            await existing(a.parent);
          } else {
            const matching = await send("topic", "/git/matching-refs/heads/" + a.topic);
            requireProof(Array.isArray(matching) && !matching.length);
          }
          await base();
          if (ff) await queue(a.parent);
          return node;
        }
        function accept(stage: Stage) {
          check();
          record.append(stage);
          last = stage;
        }
        await eligible();
        const tree = objectSchema.parse(await send("tree", "/git/trees", source.tree, "tree-intent"));
        requireProof(tree.sha === a.tree);
        accept("tree");
        await eligible();
        exactCommit(await send("commit", "/git/commits", source.commit, "commit-intent"));
        accept("commit");
        const repositoryId = await eligible();
        if (ff) {
          // GitHub checks the nonzero beforeOid atomically with installing
          // afterOid. Neither a REST PATCH nor a newly generated commit suffices.
          const input = {repositoryId, clientMutationId: operation,
            refUpdates: [{name: ref, beforeOid: a.parent, afterOid: a.head, force: false}]};
          const result = received(await proxy.graphql(call.ctx, {
            repo: a.repo, query: advance, variables: {input}, actions,
            publication: dispatch("advance", "ref-intent"),
          }), 200);
          // Reject partial GraphQL success, including errors with HTTP 200.
          z.strictObject({data: z.object({updateRefs: z.object({clientMutationId: z.literal(operation)})}),
            extensions: z.unknown().optional()}).parse(result);
        } else {
          exactRef(await send("ref", "/git/refs", {ref, sha: a.head}, "ref-intent"));
        }
        accept("ref");
        await evidence();
        accept("verified");
        check();
        return result();
      } catch (error) {
        const e = error instanceof ProxyError ? error : null;
        const rule = e?.denial ? e.denial.rule ?? "default policy" : undefined;
        const reason = e?.kind === "http" && e.status === null ? (e.message === "Timeout" ? "timeout" : "transport") : !e || e.kind === "invalid" ? "proof-or-storage" : e.kind;
        const detail: Stop = {phase, delivery, reason, http:e?.status ?? undefined};
        try { saveStop?.(detail); } catch { /* Missing or split receipts remain spent and require operator reconciliation. */ }
        throw new ProtocolFailure(e?.kind ?? "invalid", JSON.stringify({
          operation, phase, delivery, outcome: "unknown",
          reason, rule, http: e?.status ?? undefined,
          instruction: "Stop. Do not retry. Preserve receipts for reconciliation.",
        }));
      }
    }));
}
