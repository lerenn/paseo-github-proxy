import type { ServerResponse } from "node:http";
import { z } from "zod";
import { WAKE_KINDS, type WakeEvent } from "./events";
import { matches, subscriptionSchema } from "./subscriptions";
import type { CallContext, GithubProxy } from "./proxy";
import type { ClientReply } from "./clientapi";

const request = z.object({
  filters: z.array(z.object({
    repo: z.string().min(1).max(256).toLowerCase(),
    events: z.array(z.enum(WAKE_KINDS)).min(1).max(WAKE_KINDS.length),
    pr: z.number().int().positive().optional(),
    sha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional(),
    branch: z.string().min(1).max(200).optional(),
    tag: z.string().min(1).max(200).optional(),
  }).strict()).min(1).max(100),
}).strict();

const error = (status: number, code: string): ClientReply => ({
  status, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: code }),
});

// A script owns one connection for all its filters. No persisted subscriptions or agent prompts.
export class ScriptWatches {
  private readonly listeners = new Set<(ev: WakeEvent) => void>();

  constructor(private readonly proxy: Pick<GithubProxy, "authorize">, private readonly available: () => boolean) {}

  dispatch(event: WakeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  open(ctx: CallContext, body: Buffer): ClientReply {
    if (body.length > 65536) return error(413, "too_large");
    let payload: unknown;
    try { payload = JSON.parse(body.toString()); } catch { return error(400, "bad_request"); }
    const result = request.safeParse(payload);
    if (!result.success) return error(400, "bad_request");
    const filters = result.data.filters.map(({ pr, ...filter }) => subscriptionSchema.parse({
      ...filter, number: pr ?? null, id: "stream", agentId: ctx.agentId, createdAt: 0, expiresAt: 0,
    }));
    const authorize = () => {
      for (const repo of new Set(filters.map(f => f.repo))) this.proxy.authorize(ctx, repo, ["subscribe_events"], "script watch");
    };
    authorize();
    if (!this.available()) return error(503, "webhooks_unavailable");
    if (this.listeners.size >= 200) return error(429, "watch_limit");
    return {
      status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" },
      body: "",
      stream: (res: ServerResponse) => {
        if (res.destroyed) return;
        const listener = (ev: WakeEvent) => {
          if (!filters.some(f => matches(f, ev))) return;
          cleanup();
          // Policy can change while waiting. Never send payloads, identifiers, or comment text.
          try { authorize(); } catch { res.end("data: denied\n\n"); return; }
          res.end("data: wake\n\n");
        };
        const cleanup = () => {
          this.listeners.delete(listener);
          clearTimeout(expiry);
          clearInterval(heartbeat);
        };
        const expiry = setTimeout(() => { cleanup(); res.end(); }, 15 * 60_000);
        const heartbeat = setInterval(() => {
          if (!this.available() || !res.write(": keepalive\n\n")) { cleanup(); res.end(); }
        }, 15_000);
        res.once("close", cleanup);
        this.listeners.add(listener);
        res.write("data: ready\n\n");
      },
    };
  }
}
