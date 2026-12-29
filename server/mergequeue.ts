/** Merge queue and auto-merge state of a pull request, read through GraphQL and reduced to a compact shape. */

import { z } from "zod";
import type { ProxyResponse } from "./proxy";

export const PR_STATE_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { databaseId nameWithOwner pullRequest(number: $number) { id number headRepository { databaseId } headRefName headRefOid baseRefOid state isDraft merged mergedAt baseRefName isInMergeQueue mergeStateStatus mergeable reviewDecision autoMergeRequest { mergeMethod enabledBy { login } } mergeQueueEntry { state position estimatedTimeToMerge } commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 50) { nodes { __typename ... on CheckRun { name conclusion } ... on StatusContext { context state } } } } } } } } } }";

// The named PR read also binds the entry to the PR node and the queue for the REST base.
export const GET_PR_QUEUE_QUERY = `query PrQueue($owner: String!, $name: String!, $number: Int!, $base: String!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner mergeQueue(branch: $base) { id }
    pullRequest(number: $number) {
      id number headRepository { databaseId } headRefName headRefOid baseRefName baseRefOid
      state isDraft merged mergedAt autoMergeRequest { mergeMethod enabledBy { login } }
      isInMergeQueue mergeQueueEntry { id pullRequest { id } state position estimatedTimeToMerge }
      commits(last: 1) { nodes { commit { statusCheckRollup {
        contexts(first: 50) { nodes { ... on CheckRun { name conclusion } ... on StatusContext { context state } } }
      } } } }
    }
  }
}`;

const oid = z.string().regex(/^[0-9a-f]{40}$/);
const positive = z.number().int().positive();
const pullState = z.object({
  number: positive, state: z.literal("OPEN"), merged: z.literal(false),
  isDraft: z.literal(false), autoMergeRequest: z.null(),
  headRepository: z.object({ databaseId: positive }),
  headRefName: z.string().min(1), headRefOid: oid, baseRefName: z.string().min(1), baseRefOid: oid,
});
const repository = z.object({ databaseId: positive, nameWithOwner: z.string() });
const unqueued = z.strictObject({
  data: z.object({ repository: repository.extend({
    pullRequest: pullState.extend({ isInMergeQueue: z.literal(false), mergeQueueEntry: z.null() }),
  }) }),
  extensions: z.unknown().optional(),
});

const id = z.string().regex(/^\S+$/).max(1024);
const node = z.strictObject({ id });
const ref = z.object({ repo: z.object({ id: positive, full_name: z.string() }), ref: id, sha: oid });
const restState = z.object({
  node_id: id, number: positive, state: z.literal("open"), draft: z.literal(false),
  merged: z.literal(false), merged_at: z.null(), auto_merge: z.null(), head: ref, base: ref,
});
const queueState = z.strictObject({
  data: z.strictObject({ repository: repository.strict().extend({
    mergeQueue: node.nullable(),
    pullRequest: pullState.strict().extend({
      id, mergedAt: z.null(), isInMergeQueue: z.boolean(),
      commits: z.object({ nodes: z.array(z.object({ commit: z.object({
        statusCheckRollup: z.object({ contexts: z.object({ nodes: z.array(z.unknown()) }) }).nullable(),
      }) })).length(1) }),
      mergeQueueEntry: z.strictObject({
        id, pullRequest: node,
        state: z.enum(["QUEUED", "AWAITING_CHECKS", "MERGEABLE", "UNMERGEABLE", "LOCKED"]),
        position: positive, estimatedTimeToMerge: z.number().int().nonnegative().nullable(),
      }).nullable(),
    }),
  }) }),
  extensions: z.unknown().optional(),
});

/** Only matching, independent REST and GraphQL observations can attest membership or absence. */
export function verifiedQueue(main: ProxyResponse, graph: ProxyResponse, target: string, number: number) {
  const unknown = { state: "UNKNOWN" };
  if ([main, graph].some(r => r.status !== 200 || r.served !== "upstream" || r.link !== null) ||
      !main.source || main.source !== graph.source || main.evidenceIdentity !== graph.evidenceIdentity) return unknown;
  const rest = restState.safeParse(main.data);
  const parsed = queueState.safeParse(graph.data);
  if (!rest.success || !parsed.success) return unknown;
  const m = rest.data;
  const repo = parsed.data.data.repository, p = repo.pullRequest;
  const name = target.toLowerCase();
  if (m.number !== number || p.number !== number || p.id !== m.node_id ||
      repo.nameWithOwner.toLowerCase() !== name || repo.databaseId !== p.headRepository.databaseId ||
      [m.base, m.head].some(ref => ref.repo.id !== repo.databaseId || ref.repo.full_name.toLowerCase() !== name) ||
      m.head.ref !== p.headRefName || m.head.sha !== p.headRefOid || m.base.ref !== p.baseRefName ||
      m.base.sha !== p.baseRefOid || [p.headRefOid, p.baseRefOid].includes("0".repeat(40))) return unknown;
  const entry = p.mergeQueueEntry, queue = repo.mergeQueue;
  if (p.isInMergeQueue !== !!entry || queue?.id === p.id) return unknown;
  if (!entry) return { state: "NOT_QUEUED", served: graph.served };
  if (!queue || entry.pullRequest.id !== p.id || entry.id === p.id || entry.id === queue.id) return unknown;
  const status = mergeStatus(p);
  return { ...status.merge_queue, served: graph.served, queue_id: queue.id, queue_entry_id: entry.id };
}

/** Missing fields, partial GraphQL responses and cached negatives prove nothing. */
export function confirmsUnqueued(response: ProxyResponse, expected: {
  repo: string; repositoryId: number; pr: number; topic: string; head: string; base: string; baseSha: string;
}) {
  if (response.status !== 200 || response.served !== "upstream" || response.link) return false;
  const parsed = unqueued.safeParse(response.data);
  if (!parsed.success) return false;
  const repo = parsed.data.data.repository;
  const pull = repo.pullRequest;
  return repo.nameWithOwner.toLowerCase() === expected.repo.toLowerCase() &&
    repo.databaseId === expected.repositoryId && pull.headRepository.databaseId === expected.repositoryId &&
    pull.number === expected.pr && pull.headRefName === expected.topic && pull.headRefOid === expected.head &&
    pull.baseRefName === expected.base && pull.baseRefOid === expected.baseSha;
}

export const REQUIRES_QUEUE_QUERY =
  "query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } } }";

export interface MergeStatus {
  merged: boolean;
  merged_at?: string;
  auto_merge: { enabled: boolean; method: string | null; enabled_by?: string };
  merge_queue: { state: string; position?: number; estimated_time_to_merge?: number; failing_check?: string[] } | null;
}

const BAD = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

/** Names of the failing checks and statuses of the head commit. */
export function failingChecks(pr: any): string[] {
  const nodes = (pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []) as any[];
  return nodes.filter((n) => BAD.has(String(n.conclusion ?? n.state))).map((n) => String(n.name ?? n.context));
}

/** The merged, auto-merge and merge queue parts of a GraphQL pull request node. */
export function mergeStatus(pr: any): MergeStatus {
  const entry = pr?.mergeQueueEntry;
  const failing = failingChecks(pr);
  const method = pr?.autoMergeRequest?.mergeMethod;
  return {
    merged: !!pr?.merged,
    ...(pr?.mergedAt ? { merged_at: pr.mergedAt } : {}),
    auto_merge: { enabled: !!pr?.autoMergeRequest, method: method ? String(method).toLowerCase() : null, ...(pr?.autoMergeRequest?.enabledBy?.login ? { enabled_by: pr.autoMergeRequest.enabledBy.login } : {}) },
    merge_queue: entry
      ? { state: entry.state, ...(entry.position != null ? { position: entry.position } : {}), ...(entry.estimatedTimeToMerge != null ? { estimated_time_to_merge: entry.estimatedTimeToMerge } : {}), ...(entry.state === "UNMERGEABLE" && failing.length ? { failing_check: failing } : {}) }
      : null,
  };
}

/** Why a pull request is not queued, in words an agent can act on. */
export function notQueuedReason(pr: any): string {
  if (!pr) return "The pull request could not be read.";
  if (pr.state === "CLOSED") return "The pull request is closed.";
  if (pr.isDraft) return "The pull request is a draft; mark it ready first (github_pr_manage operation ready).";
  const failing = failingChecks(pr);
  if (pr.mergeStateStatus === "DIRTY" || pr.mergeable === "CONFLICTING") return "The branch has merge conflicts with the base; resolve them first.";
  if (failing.length) return `Required checks are failing: ${failing.join(", ")}.`;
  if (pr.reviewDecision === "REVIEW_REQUIRED") return "Required reviews are missing.";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "A reviewer requested changes.";
  if (pr.mergeStateStatus === "BEHIND") return "The branch is behind the base; update it first (github_pr_manage operation update_branch).";
  if (pr.mergeStateStatus === "BLOCKED") return "The merge is blocked by branch protection (checks pending or a required rule not met).";
  return `GitHub did not queue it (merge state ${pr.mergeStateStatus ?? "unknown"}).`;
}

/** The result of auto_merge and disable_auto_merge. */
export function queueResult(pr: any, reason?: string): Record<string, unknown> {
  const s = mergeStatus(pr);
  const queued = !s.merged && (!!s.merge_queue || s.auto_merge.enabled);
  const why = reason ?? (!queued && !s.merged ? notQueuedReason(pr) : undefined);
  return { number: pr?.number, queued, auto_merge: s.auto_merge, merge_queue: s.merge_queue ?? { state: "NOT_QUEUED" }, merged: s.merged, ...(why ? { reason: why } : {}) };
}
