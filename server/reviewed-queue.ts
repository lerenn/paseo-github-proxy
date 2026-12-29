import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { ProxyError, type GithubProxy, type ProxyResponse } from "./proxy";
import type { Call } from "./toolkit";

const observe = `query QueueState($owner: String!, $name: String!, $number: Int!, $base: String!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner mergeQueue(branch: $base) { id }
    pullRequest(number: $number) {
      id number state isDraft merged mergedAt headRepository { databaseId }
      headRefName headRefOid baseRefName baseRefOid autoMergeRequest { mergeMethod }
      isInMergeQueue mergeQueueEntry { id }
    }
  }
}`;
const enqueue = `mutation Enqueue($input: EnqueuePullRequestInput!) {
  enqueuePullRequest(input: $input) { clientMutationId mergeQueueEntry { id pullRequest { id } } }
}`;
const dequeue = `mutation Dequeue($input: DequeuePullRequestInput!) {
  dequeuePullRequest(input: $input) { clientMutationId }
}`;

const id = z.string().regex(/^\S+$/).max(1024);
const oid = z.string().regex(/^(?!0{40}$)[a-f0-9]{40}$/);
const positive = z.number().int().positive();
const node = z.strictObject({ id });
const binding = z.string().regex(/^[a-f0-9]{64}$/);
const pins = { repo: id, number: positive, base: id, sha: oid, queue_binding: binding };
const input = z.discriminatedUnion("operation", [
  z.strictObject({ ...pins, operation: z.literal("enqueue") }),
  z.strictObject({ ...pins, operation: z.literal("dequeue"), queue_entry_id: id }),
]);

// Only complete data is evidence. In particular an errors field invalidates even non-null data.
const envelope = <T extends z.ZodRawShape>(shape: T) =>
  z.strictObject({ data: z.strictObject(shape), extensions: z.unknown().optional() });
const snapshot = envelope({
  repository: z.strictObject({
    databaseId: positive, nameWithOwner: id, mergeQueue: node,
    pullRequest: z.strictObject({
      id, number: positive, state: z.literal("OPEN"), isDraft: z.literal(false),
      merged: z.literal(false), mergedAt: z.null(), autoMergeRequest: z.null(),
      headRepository: z.strictObject({ databaseId: positive }),
      headRefName: id, headRefOid: oid, baseRefName: id, baseRefOid: oid,
      isInMergeQueue: z.boolean(), mergeQueueEntry: node.nullable(),
    }),
  }),
});
const added = envelope({ enqueuePullRequest: z.strictObject({
  clientMutationId: id, mergeQueueEntry: z.strictObject({ id, pullRequest: node }),
}) });
const removed = envelope({ dequeuePullRequest: z.strictObject({ clientMutationId: id }) });

function requireMatch(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new ProxyError("invalid", detail);
}

// The proxy verifies the explicit owner mapping. Its identity contains the local
// entry ID, App ID and installation ID. No token or private key enters the digest.
const fingerprint = (identity: string) => createHash("sha256").update(identity).digest("hex");

export function queueGuard(call: Call, ctx: AgentToolContext, expectedBinding: string | null) {
  const { workspaceId: workspace, lifetime } = call;
  const agent = call.ctx.agentId, signal = ctx.signal;
  requireMatch(typeof agent === "string" && agent.trim() && typeof workspace === "string" && workspace.trim(),
    "Reviewed queue requires an agent and workspace. Do not retry.");
  requireMatch(lifetime && signal, "Missing plugin or invocation lifetime. Do not retry.");
  const caller = () => requireMatch(lifetime.aborted === false && signal.aborted === false && ctx.signal === signal &&
    ctx.agent.id === agent && ctx.agent.workspaceId === workspace, "Queue caller changed or cancelled. Do not retry.");
  caller();
  let pinned = expectedBinding;
  let authorize: (() => void) | undefined;
  function check(identity: string, recheck: () => void) {
    caller();
    const actual = fingerprint(identity);
    pinned ??= actual; // Only the initial reviewed PR read can establish a binding.
    requireMatch(actual === pinned, "Reviewed queue App binding changed. Stop and report. Do not retry.");
    authorize = recheck;
  }
  function current() {
    requireMatch(authorize, "Missing queue authorization. Do not retry.");
    authorize();
    caller();
  }
  function verified(response: ProxyResponse) {
    current();
    requireMatch(response.status === 200 && response.source === "app" && response.served === "upstream" &&
      pinned && response.evidenceIdentity && fingerprint(response.evidenceIdentity) === pinned,
      "Missing fresh GitHub App evidence. Stop and report. Do not retry.");
    return pinned;
  }
  call.settle = current;
  return { agent, workspace, check, current, verified };
}

/** Fixed REST paths supplied by the reviewed checks tool. Keep pagination headers intact. */
export function queueRead(proxy: GithubProxy, call: Call, ctx: AgentToolContext, expectedBinding: string) {
  requireMatch(binding.safeParse(expectedBinding).success, "A reviewed queue_binding is required. Do not retry.");
  const queue = queueGuard(call, ctx, expectedBinding);
  return async (path: string, query: Record<string, string | number>): Promise<ProxyResponse> => {
    const response = await proxy.rest(call.ctx, { method: "GET", path, query, actions: ["read"], queue });
    queue.verified(response);
    return response;
  };
}

// One registry per plugin lifetime. A caller-supplied entry ID or an already queued PR
// cannot establish ownership. Reloading loses rollback authority and fails closed.
export function reviewedQueue(proxy: GithubProxy) {
  const receipts = new Map<string, {
    agent: string; workspace: string; queue_binding: string; entry: string;
    pins: { repository_id: number; pull_request_id: string; queue_id: string; head: string; sha: string; base: string; base_sha: string };
  }>();
  const active = new Set<string>();

  return async (raw: unknown, ctx: AgentToolContext, call: Call) => {
    const parsed = input.safeParse(raw);
    if (!parsed.success) throw new ProxyError("invalid",
      "Queue operations need repo, positive number, base branch, full 40-character lowercase head sha and queue_binding. Dequeue also needs queue_entry_id. Do not retry.");
    const args = parsed.data;
    const { operation, number, base, sha, queue_binding } = args;
    const guard = queueGuard(call, ctx, queue_binding);
    const { agent, workspace } = guard;
    const repo = (await call.repo(args.repo)).toLowerCase();
    const [owner, name] = repo.split("/");
    const key = `${repo}#${number}`;
    if (active.has(key)) throw new ProxyError("invalid", "Queue operation already in progress. Do not retry.");
    let phase = "preflight";
    let dispatched = false;
    const clientMutationId = randomUUID();
    active.add(key);
    try {
      const prior = operation === "dequeue" ? receipts.get(key) : undefined;
      const expected = args.operation === "dequeue" ? args.queue_entry_id : null;
      if (expected !== null) {
        requireMatch(prior && prior.agent === agent && prior.workspace === workspace && prior.entry === expected &&
          prior.queue_binding === queue_binding && prior.pins.base === base && prior.pins.sha === sha, "No matching enqueue by this agent.");
        receipts.delete(key); // A rollback is a single explicit attempt, even if its result is lost.
      }
      async function send(query: string, variables: Record<string, unknown>) {
        const response = await proxy.graphql(call.ctx, {
          query, variables, repo, actions: ["read", "merge"], fresh: true,
          queue: { check: guard.check, dispatch: query === observe ? undefined : () => { dispatched = true; } },
        });
        guard.verified(response);
        requireMatch(response.link === null, "Incomplete queue response.");
        requireMatch(response.data && !Object.hasOwn(response.data, "errors"), "GitHub returned GraphQL errors or no data.");
        return response.data;
      }
      async function read(entry: string | null) {
        const r = snapshot.parse(await send(observe, { owner, name, number, base })).data.repository;
        const p = r.pullRequest;
        requireMatch(r.nameWithOwner.toLowerCase() === repo && r.databaseId === p.headRepository.databaseId &&
          p.number === number && p.baseRefName === base && p.headRefOid === sha, "Repository, PR, target or head changed.");
        const observed = p.mergeQueueEntry?.id ?? null;
        requireMatch(p.id !== r.mergeQueue.id && observed !== p.id && observed !== r.mergeQueue.id &&
          p.isInMergeQueue === (entry !== null) && observed === entry,
          "Queue membership or entry does not match.");
        return { entry: observed, pins: { repository_id: r.databaseId, pull_request_id: p.id, queue_id: r.mergeQueue.id,
          head: p.headRefName, sha, base, base_sha: p.baseRefOid } };
      }

      const before = await read(expected);
      requireMatch(!prior || isDeepStrictEqual(before.pins, prior.pins), "The PR no longer matches the enqueue receipt.");
      if (!prior) receipts.delete(key); // Fresh proof of absence retires any previous entry for this PR.
      const pullRequestId = before.pins.pull_request_id;
      let expectedAfter: string | null = null;
      phase = "mutation";
      if (expected === null) {
        const result = added.parse(await send(enqueue, {
          input: { pullRequestId, expectedHeadOid: sha, clientMutationId },
        })).data.enqueuePullRequest;
        requireMatch(result.clientMutationId === clientMutationId && result.mergeQueueEntry.pullRequest.id === pullRequestId,
          "Enqueue response does not match the request.");
        expectedAfter = result.mergeQueueEntry.id;
      } else {
        // GitHub accepts only the PR node ID. Neither the head nor the entry is an atomic condition.
        const result = removed.parse(await send(dequeue, { input: { id: pullRequestId, clientMutationId } })).data.dequeuePullRequest;
        requireMatch(result.clientMutationId === clientMutationId, "Dequeue response does not match the request.");
      }
      phase = "readback";
      const queued = operation === "enqueue";
      const after = await read(expectedAfter);
      const entry = queued ? after.entry : before.entry;
      requireMatch(entry && isDeepStrictEqual(before.pins, after.pins), "PR identity changed during the operation.");
      // Grant rollback authority only at the synchronous handoff to the tool caller.
      call.settle = () => {
        try {
          guard.current();
          if (queued) receipts.set(key, { agent, workspace, queue_binding, entry, pins: after.pins });
        } catch (error) {
          throw stopped(error);
        } finally {
          active.delete(key);
        }
      };
      return { operation, repo, number, ...after.pins, queued, queue_binding, queue_entry_id: entry, client_mutation_id: clientMutationId,
        merged: false, auto_merge: { enabled: false }, dequeue_atomic: false };
    } catch (error) {
      active.delete(key);
      throw stopped(error);
    }

    function stopped(error: unknown) {
      const detail = error instanceof ProxyError && (error.kind === "denied" || error.kind === "invalid")
        ? error.message.replace(/ Do not retry\.$/, "") : error instanceof ProxyError && error.status ? `HTTP ${error.status}.`
        : "GitHub evidence is missing, partial or conflicting.";
      const effect = dispatched ? `Effect unknown. Reconcile mutation ${clientMutationId} independently.` : "No mutation sent.";
      return new ProxyError(error instanceof ProxyError ? error.kind : "http",
        `${operation} ${key} stopped during ${phase}. ${detail} ${effect} Do not retry.`);
    }
  };
}
