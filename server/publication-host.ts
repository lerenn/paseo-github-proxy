import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { FetchFn } from "./auth";
import { ProxyError } from "./proxy";
import { approvalSchema, digest, operationId, requestSchema, requireProof, type Approval } from "./publication-source";
import type { PublicationStore } from "./publication-store";

type Mode = "publish" | "reconcile";
type Settlement = { outcome: "verified" | "unknown"; observation?: string };
type Answer = Settlement & { operation: string; head: string; tree: string; last: string };
type Response = Awaited<ReturnType<FetchFn>>;

/** The issuer serializes the synchronous handoff against withdrawal. Only the
 * Proxy knows the App headers, request body and transport implementation. */
export interface PublicationLease {
  store: PublicationStore;
  send(url: string, request: Readonly<{
    method: string; redirect: "error"; dispatch(): Promise<Response>;
  }>): Promise<Response>;
  finish(answer?: Readonly<Answer>): Settlement;
}

/** Protected host projection. No issue, grant, reset or withdrawal surface. */
export interface PublicationIssuer {
  statusStore: PublicationStore;
  state(): { operation: string; binding: string; spent: 0 | 1; outcome: "unused" | "unknown" | "verified" };
  begin(operation: string, action: Mode): PublicationLease;
}

const repairs = {
  caller: "Require a live authenticated agent and its assigned workspace.",
  issuer_unbound: "Bind the protected publication host in the trusted loader.",
  decision_custody: "Connect the original authenticated decision reader and live assignment.",
  review_archive: "Verify independent review and QA against the exact source export.",
  durable_storage: "Verify the independent issuance register, archive and journal.",
  withdrawal_fence: "Require serialized withdrawal and outstanding dispatch accounting.",
  issuer_unavailable: "Have the operator verify the issuer and its protected dependencies.",
  operation_held: "Have the operator reconcile the approval, policy and original receipts.",
};
type Missing = keyof typeof repairs;
export interface PublicationHost {
  /** Local and non-consuming. Without an operation, check dependencies only. */
  resolve(caller: Readonly<{agentId: string; workspaceId: string; signal: AbortSignal}>, operation?: string):
    PublicationIssuer | { missing: Missing };
}
export interface Publisher {
  store: PublicationStore;
  issuer?: PublicationHost;
  lifetime: AbortSignal;
  now(): number;
}

export const publicationInput = z.strictObject({
  operation: requestSchema.shape.operation.optional(),
  action: requestSchema.shape.action.or(z.literal("preflight")),
}).refine(r => (r.action === "preflight") === (r.operation === undefined));

function handoff(lease: PublicationLease, current: () => void): (fetch: FetchFn) => FetchFn {
  return fetch => async (url, init) => {
    let open = true;
    let attempts = 0;
    let sent: Promise<Response> | undefined;
    let pending: Promise<Response>;
    try {
      pending = lease.send(url, Object.freeze({
        method: init.method, redirect: "error" as const,
        dispatch() {
          requireProof(open && ++attempts === 1);
          current();
          sent = Promise.resolve(fetch(url, init));
          // The issuer can fail after dispatch and before returning its receipt.
          void sent.catch(() => {});
          return sent;
        },
      }));
    } finally { open = false; }
    const response = await pending;
    requireProof(sent && attempts === 1 && await sent === response);
    return response;
  };
}

type Run = (store: PublicationStore, expected: Approval, send: (fetch: FetchFn) => FetchFn) => Promise<Answer>;

export async function withIssuer(publisher: Publisher, ctx: AgentToolContext, input: z.infer<typeof publicationInput>,
  guard: (approval: Approval, writing: boolean) => () => void, run: Run): Promise<string> {
  const preflight = input.action === "preflight";
  let blocker: Missing = "caller";
  let attempted = false;
  function held() {
    return JSON.stringify({ready: false, blocker, publisher_write: "unknown", outcome: attempted ? "unknown" : "stopped",
      instruction: repairs[blocker] + " Stop. Do not retry."});
  }
  try {
    const {id: agentId, workspaceId} = ctx.agent;
    const live = () => requireProof(agentId && workspaceId && ctx.agent.id === agentId && ctx.agent.workspaceId === workspaceId &&
      !ctx.signal.aborted && !publisher.lifetime.aborted);
    requireProof(workspaceId);
    live();
    if (!publisher.issuer) {
      blocker = "issuer_unbound";
      throw Error();
    }
    blocker = "issuer_unavailable";
    const issuer = publisher.issuer.resolve(Object.freeze({agentId, workspaceId, signal: ctx.signal}), input.operation);
    live();
    if ("missing" in issuer) {
      const reason = issuer.missing;
      if (typeof reason === "string" && Object.hasOwn(repairs, reason)) blocker = reason;
      throw Error();
    }
    requireProof(typeof issuer.begin === "function" && typeof issuer.state === "function" &&
      typeof issuer.statusStore.open === "function");
    if (preflight) return JSON.stringify({ready: true, scope: "dependencies-only", publisher_write: "unknown"});

    blocker = "operation_held";
    const {operation, action} = requestSchema.parse(input);
    // Keep the owning runtime's native descriptor and journals authoritative.
    // The operator lease adds a fence. It cannot redirect these inputs.
    const native = publisher.store.open(operation, action === "status");
    const a = approvalSchema.parse(native.approval);
    const binding = digest(JSON.stringify(a));
    requireProof(operationId(a) === operation && a.agentId === agentId && a.workspaceId === workspaceId);
    const authorize = guard(a, action === "publish");
    const state = () => {
      const row = issuer.state();
      requireProof(row.operation === operation && row.binding === binding && (row.spent === 0 || row.spent === 1));
      return row;
    };
    const history = native.snapshot();
    const inspected = issuer.statusStore.open(operation, true);
    requireProof(binding === native.binding && binding === inspected.binding &&
      isDeepStrictEqual(a, inspected.approval) && isDeepStrictEqual(history, inspected.snapshot()));
    const row = state();
    // Never infer issuer settlement from a local stage, even after restart.
    if (action === "status") {
      const outcome = history.last === "verified" && row.spent && row.outcome === "verified" ? "verified"
        : !history.last && !row.spent && row.outcome === "unused" ? "unused" : "unknown";
      authorize();
      live();
      return JSON.stringify({operation, head: a.head, tree: a.tree, last: history.last ?? "unused", stopped: history.stopped, outcome});
    }
    const current = () => {
      authorize();
      live();
      const minimum = native.confirm();
      const now = publisher.now();
      requireProof(Number.isSafeInteger(now) && now >= minimum && now >= a.issuedAt && now < a.expiresAt);
    };
    const prior = row.outcome;
    requireProof(action === "publish" ? !history.last && !history.stopped && !row.spent && row.outcome === "unused"
      : row.spent && history.last && history.last !== "claim" && (prior === "unknown" || (prior === "verified" && history.last === "verified")));
    current();
    attempted = true;
    const lease = issuer.begin(operation, action);
    let answer: Answer | undefined;
    let settled: Settlement;
    try {
      current();
      requireProof(typeof lease.send === "function" && typeof lease.finish === "function" && state().spent === 1);
      const result = await run(lease.store, a, handoff(lease, current));
      current();
      requireProof(result.operation === operation && result.head === a.head && result.tree === a.tree &&
        native.snapshot().last === result.last);
      answer = Object.freeze(result);
    } finally {
      settled = lease.finish(answer);
    }
    current();
    const final = state();
    requireProof(final.spent && final.outcome === settled.outcome);
    if (action === "publish") {
      requireProof(answer.last === "verified" && answer.outcome === "verified" && settled.outcome === "verified");
    } else {
      requireProof(settled.outcome === prior && answer.observation && answer.observation === settled.observation);
    }
    return JSON.stringify({...answer, outcome: settled.outcome});
  } catch (error) {
    if (error instanceof ProtocolFailure) throw error;
    if (preflight) return held();
    throw new ProxyError("denied", held());
  }
}

export class ProtocolFailure extends ProxyError {}
