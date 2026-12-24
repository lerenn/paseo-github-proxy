import { isDeepStrictEqual } from "node:util";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { GithubProxy } from "./proxy";
import { createKit } from "./toolkit";
import { evidenceTool } from "./pr-evidence";

const id = z.string().regex(/^\S+$/).max(255);
const integer = z.number().int().positive();
const sha = z.string().regex(/^[0-9a-f]{40}$/).refine(v => !/^0+$/.test(v));
const pin = z.strictObject({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), number: integer, head: sha, base: sha,
});
const input = z.strictObject({ run: id, epoch: integer });
const binding = input.extend({
  owner: id, workspace: id, project: id, step: id, attempt: integer, worker: id,
  generation: id, grant: id, policy: id, gates: id, watches: id, assignment: id,
  authorized: z.literal(true), held: z.literal(false), revoked: z.literal(false),
  expires: integer, app: z.string().regex(/^[a-f0-9]{64}$/),
  pins: z.array(pin).nonempty().max(64),
  markers: z.array(z.string().min(1).max(512).regex(/^[^\r\n]+$/)).max(64).optional(),
});
type Caller = { owner: string; workspace: string };
export type Selection = z.infer<typeof input> & Caller;
export type EvidenceBinding = z.infer<typeof binding>;
export type EvidenceRead = (query: unknown, beforeRead: (app?: string) => void) => Promise<string>;

// The trusted controller owns authentication, durable single-use claims, holds and fencing.
// No part of this interface is a plugin RPC, a setting, session metadata or an agent argument.
export interface EvidenceSession {
  /** Revalidate every required fact at the authoritative source. Unknown means refuse. */
  current(): EvidenceBinding | undefined;
  prepare(read: EvidenceRead, guard: () => void): Promise<() => string>;
  hold(): void;
}
export interface EvidenceController {
  /** A routing hint only. Admission and every read require separate verification. */
  attached(caller: Caller): boolean;
  begin(selection: Selection, ctx: AgentToolContext): EvidenceSession | undefined;
}
function requireActive(value: unknown): asserts value {
  if (!value) throw Error("No current evidence authorization");
}

export function evidenceSessionTool(proxy: GithubProxy, controller: EvidenceController,
  caller: Caller, active: () => boolean): AgentToolDefinition | undefined {
  try {
    if (!active() || controller.attached({ ...caller }) !== true) return;
  } catch { return; }
  return defineAgentTool({
    name: "github_pr_evidence",
    description: "Verify a completed, host-assigned PR review step. Stop on any refusal. Never retry or use another source.",
    input,
    async execute(args, ctx) {
      let session: EvidenceSession | undefined;
      let open = true, collecting = true, busy = false, stopped = false, reads = 0;
      const checkCaller = () => requireActive(active() && !ctx.signal.aborted &&
        ctx.agent.id === caller.owner && ctx.agent.workspaceId === caller.workspace);
      try {
        checkCaller();
        const selection = { ...input.parse(args), ...caller };
        session = controller.begin({ ...selection }, ctx);
        requireActive(session);
        const first = binding.parse(session.current());
        const pins = first.pins.map(p => p.repo.toLowerCase() + "#" + p.number);
        requireActive(first.run === selection.run && first.epoch === selection.epoch &&
          first.owner === caller.owner && first.workspace === caller.workspace &&
          first.owner !== first.worker && new Set(pins).size === pins.length);
        // Permissions for earlier repositories may change during later reads or host work.
        const checks = new Map<string, () => void>();
        const guard = () => {
          checkCaller();
          requireActive(open && !stopped && isDeepStrictEqual(first, binding.parse(session!.current())) &&
            Date.now() < first.expires);
          for (const check of checks.values()) check();
          requireActive(Date.now() < first.expires);
        };
        guard();
        const commit = await session.prepare(async (request, beforeRead) => {
          try {
            guard();
            requireActive(collecting && !busy && typeof beforeRead === "function");
            busy = true;
            const tool = evidenceTool(createKit({
              proxy, softRule: false, remoteOf: async () => { throw Error("Explicit repository required"); },
              retainEvidenceCheck(scope, check) { checks.set(scope, check); },
              beforeEvidenceRead(app) {
                guard();
                requireActive(app === undefined || app === first.app);
                beforeRead(app);
                guard();
              },
            }), first.markers);
            const query = tool.input.parse(request);
            const target = pin.strip().parse(query);
            requireActive(first.pins.some(p => isDeepStrictEqual(p, target)));
            const reply = await tool.execute(query, ctx);
            guard();
            requireActive(!reply.isError && reply.text && JSON.parse(reply.text).provider === first.app);
            reads++;
            return reply.text;
          } catch (error) {
            stopped = true;
            throw error;
          } finally { busy = false; }
        }, guard);
        collecting = false;
        guard();
        requireActive(!busy && reads > 0 && checks.size > 0 && typeof commit === "function");
        // No wait between the final check and the controller's synchronous fenced transaction.
        const text = commit();
        requireActive(typeof text === "string");
        return { text };
      } catch {
        open = false;
        try { session?.hold(); } catch { console.error("[github-proxy] evidence hold requires reconciliation"); }
        return { isError: true, text: "PR evidence denied or unavailable under the active policy. Stop, report to the owner and do not retry." };
      } finally { open = false; }
    },
  });
}
