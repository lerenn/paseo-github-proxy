import type { RateLimitView } from "../shared/state";

export interface HeaderLike {
  get(name: string): string | null;
}

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Reads GitHub's `x-ratelimit-*` headers. Null when the response carries none. */
export function parseRateLimit(headers: HeaderLike, now: number): RateLimitView | null {
  const limitHeader = headers.get("x-ratelimit-limit");
  const remainingHeader = headers.get("x-ratelimit-remaining");
  const resetHeader = headers.get("x-ratelimit-reset");
  if (!limitHeader || !remainingHeader || !resetHeader) return null;
  const limit = Number(limitHeader);
  const remaining = Number(remainingHeader);
  const reset = Number(resetHeader);
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || !Number.isFinite(reset)) return null;
  return { resource: headers.get("x-ratelimit-resource") ?? "core", limit, remaining, resetAt: reset * 1000, observedAt: now };
}

/** Serializes upstream searches and paces starts independently for each quota bucket. */
export class SearchQueue {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly starts = new Map<string, number>();

  constructor(
    private readonly clock: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async run<T>(credential: string, resource: string, send: (pace: () => Promise<void>) => Promise<T>): Promise<T> {
    const interval = resource === "search" ? 3000 : resource === "code_search" ? 7000 : 0;
    if (!interval) return send(async () => {});
    const bucket = `${credential}:${resource}`;
    const task = (this.tails.get(credential) ?? Promise.resolve()).then(() => send(async () => {
      const remaining = (this.starts.get(bucket) ?? -Infinity) + interval - this.clock();
      if (remaining > 0) await this.sleep(remaining);
    }));
    const settled = task.then(() => {}, () => {});
    this.tails.set(credential, settled);
    try {
      return await task;
    } finally {
      if (this.tails.get(credential) === settled) this.tails.delete(credential);
    }
  }

  markStart(credential: string, resource: string): void {
    if (resource === "search" || resource === "code_search") this.starts.set(`${credential}:${resource}`, this.clock());
  }
}

export interface LimitVerdict {
  /** True when this response says "stop": a primary or secondary limit. */
  limited: boolean;
  /** Epoch ms until which the source (or the resource) should not be used. */
  until: number;
  secondary: boolean;
}

/** Decides from a 403/429 response whether GitHub is rate-limiting us, and until when. */
export function detectLimit(status: number, headers: HeaderLike, body: string, now: number): LimitVerdict {
  const none: LimitVerdict = { limited: false, until: 0, secondary: false };
  if (status !== 403 && status !== 429) return none;
  const retryAfter = Number(headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && headers.get("retry-after")) return { limited: true, until: now + retryAfter * 1000, secondary: true };
  const info = parseRateLimit(headers, now);
  if (info && info.remaining === 0 && info.resetAt > now) return { limited: true, until: info.resetAt, secondary: false };
  if (/secondary rate limit|abuse detection/i.test(body)) return { limited: true, until: now + 60_000, secondary: true };
  if (status === 429) return { limited: true, until: now + 60_000, secondary: false };
  return none;
}

/** Remembers the last rate-limit reading per credential (`gh` or `app:<id>`) and resource, and which credentials are refused until when. */
export class RateLimitTracker {
  private readings = new Map<string, RateLimitView>();
  private blocks = new Map<string, number>();

  constructor(private readonly clock: () => number = Date.now) {}

  record(source: string, view: RateLimitView | null): void {
    if (view) this.readings.set(`${source}:${view.resource}`, view);
  }

  /** Refuse the source (every resource) until the given time. */
  block(source: string, until: number): void {
    this.blocks.set(source, Math.max(until, this.blocks.get(source) ?? 0));
  }

  /** Epoch ms until which the source is refused for the resource, or null if it can be used. */
  blockedUntil(source: string, resource = "core"): number | null {
    const now = this.clock();
    const explicit = this.blocks.get(source);
    if (explicit !== undefined && explicit > now) return explicit;
    const reading = this.readings.get(`${source}:${resource}`);
    if (reading && reading.remaining <= 0 && reading.resetAt > now) return reading.resetAt;
    return null;
  }

  limits(source: string): RateLimitView[] {
    const now = this.clock();
    // A window that has reset is full again: show it as such rather than a stale low count.
    return [...this.readings.entries()]
      .filter(([key]) => key.startsWith(`${source}:`))
      .map(([, r]) => (r.resetAt <= now ? { ...r, remaining: r.limit } : r))
      .sort((a, b) => a.resource.localeCompare(b.resource));
  }

  clear(source: string): void {
    this.blocks.delete(source);
    for (const key of [...this.readings.keys()]) if (key.startsWith(`${source}:`)) this.readings.delete(key);
  }
}

/** The resource bucket a path counts against. */
export function resourceOf(path: string): string {
  if (path === "/search/code") return "code_search";
  if (path.startsWith("/search/")) return "search";
  if (path === "/graphql") return "graphql";
  return "core";
}

export function limitMessage(label: string, until: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((until - now) / 60_000));
  return `GitHub rate limit reached for the ${label} credentials. Retry at ${formatClock(until)} (in about ${minutes} min). Do not retry before then; use cached or already fetched data meanwhile.`;
}
