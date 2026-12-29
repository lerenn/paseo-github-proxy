import type { Action } from "../shared/actions";
import type { Config, SourceId } from "../shared/config";
import type { ActivityStatus, Overview } from "../shared/state";
import type { ActivityLog } from "./activity";
import { appName, appOwners, resolveApp, type AppEntry } from "../shared/config";
import { appKey, type AppDirectory } from "./apps";
import { AppExchangeError, AuthError, chooseSources, type FetchFn, type Installation, type TokenSource } from "./auth";
import { cacheKey, isFresh, type CacheEntry, type ResponseCache } from "./cache";
import { classifyGraphql, classifyRest, type Classified } from "./classify";
import { canonicalRestPath, parseOwner, parseRepo, PathError } from "./path";
import { evaluate, ownerAllowed, ownerDenial, type Decision } from "./policy";
import { parseUniqueJson, parseUniqueObject } from "./read-owner";
import { detectLimit, limitMessage, parseRateLimit, resourceOf, SearchQueue, type RateLimitTracker } from "./ratelimit";

interface OwnerRead {
  readonly url: string;
  check(key: string): void;
  consume(response: Awaited<ReturnType<FetchFn>>): Promise<string>;
}
export type ClientContext = Readonly<{
  kind: "client";
  caller: string;
  tool: string;
  ownerRead: OwnerRead;
}>;
export type ProxyContext = CallContext | ClientContext;
export interface CallContext {
  kind?: "agent";
  ownerRead?: never;
  /** Internal, per-invocation permission checks for a trusted evidence transaction. */
  retainEvidenceCheck?: (scope: string, check: () => void) => void;
  beforeEvidenceRead?: (identity?: string) => void;
  agentId: string;
  agentTitle: string;
  tool: string;
}

export type ProxyErrorKind = "denied" | "rate_limited" | "auth" | "http" | "invalid";

/** An error whose message is written for the agent. */
export class ProxyError extends Error {
  constructor(
    readonly kind: ProxyErrorKind,
    message: string,
    readonly status: number | null = null,
    /** GitHub's own answer body, for an "http" error: the client API passes it on. */
    readonly upstreamBody: string | null = null,
    /** What denied the call (kind "denied"): the rule ("rule #2", null for the default policy) and the action. */
    readonly denial: { rule: string | null; action: Action | null } | null = null,
  ) {
    super(message);
  }
}

export interface ProxyResponse {
  status: number;
  data: unknown;
  /** How it was served. */
  served: "upstream" | "cache" | "revalidated" | "stale";
  link: string | null;
  etag?: string | null;
  contentType?: string;
  source: SourceId | null;
  evidenceIdentity?: string;
  /** Label of the GitHub App whose credentials served (or keyed the cached answer of) the call. */
  app: string | null;
}

export interface ProxyDeps {
  config: () => Config;
  /** The gh CLI credential. */
  gh: TokenSource;
  /** The GitHub Apps and their token sources. */
  apps: AppDirectory;
  fetch: FetchFn;
  cache: ResponseCache;
  tracker: RateLimitTracker;
  activity: ActivityLog;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  apiBase?: string;
}

export interface PublicationFence {
  send: (fetch: FetchFn) => FetchFn;
  token(stage: "app-token" | "app-exchange" | "app-response" | null): void;
  check(): void;
  dispatch(): void;
}
interface Prepared {
  ownerRead?: OwnerRead;
  publication?: PublicationFence;
  /** One active App installation, no cache, redirects, retries or fallback on a reviewed queue call. */
  queue?: { check(identity: string, recheck: () => void): void; dispatch?(): void };
  method: string;
  url: string;
  body?: string;
  classified: Classified;
  resource: string;
  cacheable: boolean;
  /** Require one upstream JSON response without redirects, fallback or retries. */
  fresh?: boolean;
  evidence?: boolean;
  beforeEvidenceRead?: CallContext["beforeEvidenceRead"];
  retainEvidenceCheck?: CallContext["retainEvidenceCheck"];
  /** The owners the call touches: they decide which GitHub App serves it. */
  owners: string[];
  /** Overrides the Accept header (raw diffs, for example). Part of the cache key. */
  accept?: string;
  /** What a write makes stale: cached reads whose key contains one of these fragments are dropped. */
  invalidates?: string[];
  /** Set by the settings UI to force one App (owner discovery), bypassing the active source. */
  via?: { app: string };
}

/** A credential a call may use: the gh CLI, or the GitHub App that serves the call's owner. */
interface Credential {
  key: string;
  evidenceIdentity?: string;
  installation?: Installation;
  source: SourceId;
  label: string;
  /** The App label, for the activity log. */
  app: string | null;
  token: TokenSource | null;
  /** Why it cannot be used, written for the agent. */
  problem?: string;
}

export interface DryRun {
  allowed: boolean;
  message: string;
  repo: string;
  actions: Action[];
  rule: string | null;
}

/** The GitHub front door: owner allowlist, policy, cache with ETags, rate limits, auth source selection, activity log. */
export class GithubProxy {
  private readonly clock: () => number;
  private readonly base: string;
  private readonly searches: SearchQueue;

  constructor(private readonly deps: ProxyDeps) {
    this.clock = deps.clock ?? Date.now;
    this.searches = new SearchQueue(this.clock, deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))));
    this.base = deps.apiBase ?? "https://api.github.com";
  }

  // ---- public entry points -------------------------------------------------------------------

  async rest(ctx: ProxyContext, input: { method: string; path: string; query?: Record<string, string | number | undefined>; rawQuery?: string; body?: unknown; actions?: Action[]; accept?: string; fresh?: boolean; publication?: PublicationFence; queue?: Prepared["queue"] }): Promise<ProxyResponse> {
    input.publication?.check();
    const method = input.method.toUpperCase();
    let path: string;
    let qs: string;
    let url: string;
    let classified: Classified;
    try {
      // One string for everything: classification, policy, cache key and fetch. `path` never holds a query string.
      path = canonicalRestPath(input.path, method);
      const params = new URLSearchParams(input.rawQuery ?? "");
      for (const [k, v] of Object.entries(input.query ?? {})) if (v !== undefined && v !== "") params.set(k, String(v));
      qs = params.toString();
      url = this.target(path, qs);
      classified = classifyRest(method, path, input.body, qs);
    } catch (error) {
      if (error instanceof PathError) this.refuse(ctx, { repo: "", owners: [], actions: input.actions ?? [] }, error.message);
      throw error;
    }
    // A curated tool states what it does; only github_api is classified from the path.
    if (input.actions) classified.actions = input.actions;
    const body = input.body === undefined ? undefined : JSON.stringify(input.body);
    if (ctx.kind === "client" && (!ctx.ownerRead || input.publication || input.fresh || input.actions || input.accept || input.rawQuery ||
        ctx.tool !== "github_api" || method !== "GET" || body !== undefined || url !== ctx.ownerRead.url ||
        !classified.repo || classified.actions.length !== 1 || classified.actions[0] !== "generic_api_read"))
      throw new ProxyError("denied", "Authenticated read mismatch");
    if (input.queue && (ctx.kind === "client" || method !== "GET" || body !== undefined || !classified.repo || input.publication))
      throw new ProxyError("denied", "Reviewed queue policy requires a repository GET. Do not retry.");
    const fresh = !!input.queue || input.fresh;
    const evidence = ctx.kind !== "client" && ctx.tool === "github_pr_evidence";
    return this.run(ctx, {
      method, url, ...(body !== undefined ? { body } : {}), classified, resource: resourceOf(path),
      queue: input.queue, fresh, cacheable: method === "GET" && !fresh && !input.publication && !evidence && !ctx.ownerRead,
      publication: input.publication, ownerRead: ctx.ownerRead, evidence,
      beforeEvidenceRead: evidence ? ctx.beforeEvidenceRead : undefined,
      retainEvidenceCheck: evidence ? ctx.retainEvidenceCheck : undefined,
      owners: classified.owners, ...(input.accept ? { accept: input.accept } : {}),
      invalidates: invalidationOf(classified.repo, path),
    });
  }

  /**
   * `actions` (and `owner` when there is no repo) are for curated tools, whose document is fixed in code: they state what
   * the call does, and the document is not parsed for scoping. Only `github_api` is classified from the document.
   */
  async graphql(ctx: ProxyContext, input: { query: string; variables?: Record<string, unknown>; repo?: string; actions?: Action[]; owner?: string; fresh?: boolean; publication?: PublicationFence; queue?: Prepared["queue"] }): Promise<ProxyResponse> {
    input.publication?.check();
    if (ctx.kind === "client") throw new ProxyError("denied", "GraphQL unavailable to this client");
    let classified: ReturnType<typeof classifyGraphql>;
    try {
      if (input.repo) parseRepo(input.repo);
      if (input.owner) parseOwner(input.owner);
      classified = classifyGraphql(input.query, input.repo ?? "", input.variables);
    } catch (error) {
      if (error instanceof PathError) this.refuse(ctx, { repo: "", owners: [], actions: input.actions ?? [] }, error.message);
      throw error;
    }
    if (input.actions) {
      classified.actions = input.actions;
      if (input.owner) classified.owners = [input.owner.toLowerCase()];
      if (input.owner || input.repo) delete classified.unscoped;
    }
    if (classified.info.operation === "subscription") {
      return this.refuse(ctx, classified, "Denied: GraphQL subscriptions are not supported.");
    }
    const body = JSON.stringify({ query: input.query, ...(input.variables ? { variables: input.variables } : {}) });
    return this.run(ctx, { method: "POST", url: `${this.base}/graphql`, body, classified, resource: "graphql",
      publication: input.publication, queue: input.queue, fresh: !!input.queue || input.fresh,
      cacheable: !input.fresh && !input.publication && !input.queue && classified.info.operation === "query",
      owners: classified.owners, invalidates: classified.info.operation === "query" ? [] : [...(classified.repo ? [`/repos/${classified.repo}`] : []), "/graphql"] });
  }

  /** Never accept a caller-selected App for a reviewed export. */
  publicationApp(repo: string) {
    const owner = parseRepo(repo).owner.toLowerCase();
    const matches = this.deps.apps.list().filter(app => appOwners(app).includes(owner));
    if (matches.length !== 1) throw new ProxyError("auth", "App binding unavailable");
    const {appId, installationId} = matches[0];
    return {appId, installationId};
  }

  /** Pin both the explicit owner mapping and the actual token source for the entire operation. */
  publicationGuard(a: {repo: string; appId: string; installationId: string}, actions: Action[]) {
    const owner = parseRepo(a.repo).owner.toLowerCase();
    const resolve = () => {
      const config = this.deps.config();
      const apps = this.deps.apps.list().filter(app => appOwners(app).includes(owner));
      const decision = this.judgeAction(a.repo, actions);
      if (!decision.allowed) throw new ProxyError("denied", "Publication denied", null, null,
        { action: decision.action, rule: decision.rule ? "rule #" + (decision.rule.index + 1) : null });
      const app = apps[0];
      if (config.activeSource !== "app" || config.fallbackOnRateLimit || apps.length !== 1 ||
          app.appId !== a.appId || app.installationId !== a.installationId) throw new ProxyError("auth", "App binding unavailable");
      const source = this.deps.apps.source(app.id);
      if (source.id !== "app" || source.configured() !== true) throw new ProxyError("auth", "App not configured");
      return source;
    };
    const source = resolve();
    return () => {
      if (resolve() !== source) throw new ProxyError("auth", "App changed");
    };
  }

  /** Same checks as a real call, nothing sent to GitHub: for the "test this call" box. */
  dryRun(input: { kind: "rest" | "graphql"; method?: string; path?: string; query?: string; repo?: string; body?: unknown }): DryRun {
    let classified: Classified;
    try {
      if (input.repo) parseRepo(input.repo);
      classified = input.kind === "graphql" ? classifyGraphql(input.query ?? "", input.repo ?? "", undefined) : classifyRest(input.method ?? "GET", input.path ?? "/", input.body, input.query ?? "");
    } catch (error) {
      if (error instanceof PathError) return { allowed: false, message: error.message, repo: "", actions: [], rule: null };
      throw error;
    }
    const verdict = this.judge(classified);
    return { allowed: verdict.allowed, message: verdict.allowed ? "Allowed." : verdict.message, repo: classified.repo, actions: classified.actions, rule: verdict.rule };
  }

  /** The decision for a curated tool: it knows its repo and actions without parsing a path. */
  judgeAction(repo: string, actions: Action[]): Decision | { allowed: false; message: string; action: null; rule: null } {
    return this.judgeParts(repo, repo ? [repo.split("/")[0]!] : [], actions);
  }

  /**
   * A cached GET used by the settings UI (owner and repository pickers), not by agents: it is read-only, goes through the
   * active source, cache and rate-limit tracking, and is not logged as agent activity. Callers apply the owner allowlist and policy to what they return.
   * `via.app` asks one GitHub App (by id) to answer, as installation endpoints are per App.
   */
  async lookup(path: string, query: Record<string, string | number> = {}, via?: { app: string }): Promise<unknown> {
    const params = new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)]));
    const qs = params.toString();
    canonicalRestPath(path);
    const p: Prepared = { method: "GET", url: this.target(path, qs), classified: classifyRest("GET", path), resource: resourceOf(path), cacheable: true, owners: [], ...(via ? { via } : {}) };
    return (await this.fetchThrough(p)).data;
  }

  /**
   * The URL of a call, built once from the validated path. It is parsed back and must name the configured API host,
   * carry exactly this path and exactly this query, and no fragment: anything else is refused, never sent.
   */
  private target(path: string, qs: string): string {
    const url = `${this.base}${path}${qs ? `?${qs}` : ""}`;
    const base = new URL(this.base);
    const parsed = new URL(url);
    const expected = `${base.pathname.replace(/\/+$/, "")}${path}`;
    if (parsed.origin !== base.origin || parsed.pathname !== expected || parsed.search !== (qs ? `?${qs}` : "") || parsed.hash !== "" || parsed.username || parsed.password) {
      throw new PathError(`Denied: the path ${JSON.stringify(path.slice(0, 80))} does not resolve to itself on ${base.origin}. Rule: only a path that the HTTP client leaves unchanged is sent. Do not retry this call as is: pass a plain path.`);
    }
    return url;
  }

  // ---- internals -----------------------------------------------------------------------------

  private judge(classified: Classified): { allowed: boolean; message: string; rule: string | null; action: Action | null } {
    const verdict = this.judgeParts(classified.repo, classified.owners, classified.actions, classified.unscoped);
    return { allowed: verdict.allowed, message: verdict.message, rule: verdict.rule ? `rule #${verdict.rule.index + 1}` : null, action: verdict.action };
  }

  private judgeParts(repo: string, owners: string[], actions: Action[], unscoped?: string): Decision | { allowed: false; message: string; action: null; rule: null } {
    const config = this.deps.config();
    const wildcard = config.allowedOwners.map((o) => o.trim()).includes("*");
    if (unscoped && !wildcard) return { allowed: false, message: `Denied: ${unscoped}. Do not retry this call as is.`, action: null, rule: null };
    for (const owner of owners) {
      if (!ownerAllowed(config.allowedOwners, owner)) return { allowed: false, message: ownerDenial(config.allowedOwners, owner), action: null, rule: null };
    }
    if (owners.length === 0 && !wildcard && config.allowedOwners.length === 0) {
      return { allowed: false, message: ownerDenial(config.allowedOwners, ""), action: null, rule: null };
    }
    const target = repo || (owners[0] ? `${owners[0]}/` : "");
    return evaluate(config.policy, target, actions);
  }

  private record(ctx: ProxyContext, c: Classified, status: ActivityStatus, extra: { httpStatus?: number | null; source?: SourceId | null; app?: string | null; detail?: string; started: number }): void {
    this.deps.activity.add({
      // Existing activity schema uses these columns for all callers.
      agentId: ctx.kind === "client" ? "client:" + ctx.caller : ctx.agentId,
      agentTitle: ctx.kind === "client" ? "Client " + ctx.caller : ctx.agentTitle,
      tool: ctx.tool,
      repo: c.repo || c.owners.join(", "),
      action: c.actions.join("+"),
      status,
      httpStatus: extra.httpStatus ?? null,
      source: extra.source ?? null,
      app: extra.app ?? null,
      detail: extra.detail ?? "",
      ms: Math.max(0, this.clock() - extra.started),
    });
  }

  /**
   * Policy check for a curated tool that does not call GitHub (github_subscribe): owner allowlist and policy for the
   * stated actions, the outcome in the activity log. Throws a denial written for the agent.
   */
  authorize(ctx: CallContext, repo: string, actions: Action[], detail = ""): void {
    if (repo) {
      try {
        parseRepo(repo);
      } catch (error) {
        if (error instanceof PathError) this.refuse(ctx, { repo: "", owners: [], actions }, error.message);
        throw error;
      }
    }
    const classified: Classified = { repo, owners: repo ? [repo.split("/")[0]!.toLowerCase()] : [], actions };
    const verdict = this.judge(classified);
    if (!verdict.allowed) this.refuse(ctx, classified, verdict.message, verdict);
    this.record(ctx, classified, "allowed", { detail, started: this.clock() });
  }

  private refuse(ctx: ProxyContext, c: Classified, message: string, by?: { rule: string | null; action: Action | null }): never {
    this.record(ctx, c, "denied", { detail: message, started: this.clock() });
    throw new ProxyError("denied", message, null, null, by ? { rule: by.rule, action: by.action } : null);
  }

  private async run(ctx: ProxyContext, p: Prepared): Promise<ProxyResponse> {
    const started = this.clock();
    const verdict = this.judge(p.classified);
    if (!verdict.allowed) {
      this.record(ctx, p.classified, "denied", { detail: verdict.message, started });
      throw new ProxyError("denied", verdict.message, null, null, { rule: verdict.rule, action: verdict.action });
    }
    const diagnostics: string[] = [];
    try {
      const response = await this.fetchThrough(p, (detail) => diagnostics.push(detail));
      const status: ActivityStatus = response.served === "cache" ? "cached" : response.served === "revalidated" ? "revalidated" : "allowed";
      this.record(ctx, p.classified, response.served === "stale" ? "cached" : status, {
        httpStatus: response.status,
        source: response.source,
        app: response.app,
        detail: [response.served === "stale" ? "served stale: rate limited" : "", ...diagnostics].filter(Boolean).join(" · "),
        started,
      });
      return response;
    } catch (error) {
      let e = error instanceof ProxyError ? error : p.publication
        ? new ProxyError("invalid", "Local publication check failed")
        : new ProxyError("http", (error as Error).message);
      // Generic errors can suggest retrying or switching merge methods. Neither is safe here.
      if (p.queue && e.kind !== "denied" && e.kind !== "invalid")
        e = new ProxyError(e.kind, `Reviewed queue request failed${e.status ? " (HTTP " + e.status + ")" : ""}. Stop and report. Do not retry.`, e.status);
      this.record(ctx, p.classified, e.kind === "denied" ? "denied" : e.kind === "rate_limited" ? "rate_limited" : "error", { httpStatus: e.status, detail: p.ownerRead ? "owner read " + e.kind : p.publication ? "publication " + e.kind : [e.message, ...diagnostics].join(" · "), started });
      throw e;
    }
  }

  /** The App that serves a call: the one claiming its owners, else the default one. Owners of two Apps cannot be mixed. */
  private appFor(owners: string[]): { app: AppEntry | null; problem?: string } {
    const apps = this.deps.apps.list();
    const found = new Map<string, AppEntry>();
    for (const owner of owners.length ? owners : [""]) {
      const app = resolveApp(apps, owner);
      if (!app) {
        return { app: null, problem: owner ? `No GitHub App serves the owner "${owner}". Ask the user to assign it to an App, or mark a default App, in GitHub Proxy → Auth.` : "No default GitHub App is set. Ask the user to mark one in GitHub Proxy → Auth." };
      }
      found.set(app.id, app);
    }
    if (found.size > 1) return { app: null, problem: `This call spans owners (${owners.join(", ")}) served by different GitHub Apps. Do not retry as is: split it into one call per owner.` };
    return { app: [...found.values()][0] ?? null };
  }

  private ghCredential(): Credential {
    return { key: "gh", source: "gh", label: "gh CLI", app: null, token: this.deps.gh };
  }

  private appCredential(p: Prepared): Credential {
    const { app, problem } = p.via ? { app: this.deps.apps.list().find((a) => a.id === p.via!.app) ?? null, problem: "That GitHub App no longer exists." } : this.appFor(p.owners);
    if (!app) return { key: "app:", source: "app", label: "GitHub App", app: null, token: null, problem: problem ?? "No GitHub App is configured. Ask the user to add one in GitHub Proxy → Auth." };
    return this.boundApp(app);
  }

  private boundApp(app: AppEntry): Credential {
    return { key: appKey(app.id), evidenceIdentity: JSON.stringify([app.id, app.appId, app.installationId]), source: "app", label: `GitHub App "${appName(app)}"`, app: appName(app), token: this.deps.apps.source(app.id) };
  }

  /** The credentials to try, in order: the active source, then the other one when fallback is on. */
  private credentials(p: Prepared, config: Config): Credential[] {
    if (p.queue) {
      const [owner] = p.owners;
      const apps = this.deps.apps.list();
      const matches = apps.filter(a => appOwners(a).includes(owner));
      const app = matches[0];
      if (config.activeSource !== "app" || p.owners.length !== 1 || matches.length !== 1 ||
          !app.id?.trim() || apps.filter(a => a.id === app.id).length !== 1 ||
          ![app.appId, app.installationId].every(v => typeof v === "string" && /^[1-9]\d{0,19}$/.test(v)))
        throw new ProxyError("denied", "Reviewed queue policy requires one active GitHub App explicitly mapped to the owner with a valid installation. Do not retry.");
      const credential = this.boundApp(app);
      const { appId, installationId } = app;
      if (credential.token?.id !== "app")
        throw new ProxyError("denied", "Reviewed queue policy requires a matching App token source. Do not retry.");
      return [{ ...credential, installation: { appId, installationId } }];
    }
    if (p.evidence) {
      if (p.method !== "GET" || config.activeSource !== "app") {
        throw new ProxyError("denied", "Evidence requires a read through the selected GitHub App. Stop and report. Do not retry.");
      }
      return [this.appCredential(p)];
    }
    if (p.ownerRead) {
      if (config.activeSource !== "app") throw new ProxyError("denied", "App source required");
      const app = this.appCredential(p);
      p.ownerRead.check(app.key);
      return [app];
    }
    if (p.via) return [this.appCredential(p)];
    if (p.fresh) return [config.activeSource === "gh" ? this.ghCredential() : this.appCredential(p)];
    const gh = this.ghCredential();
    const app = this.appCredential(p);
    const [first, second] = config.activeSource === "gh" ? [gh, app] : [app, gh];
    return config.fallbackOnRateLimit ? [first, second] : [first];
  }

  private async fetchThrough(p: Prepared, reportLimit?: (detail: string) => void): Promise<ProxyResponse> {
    const config = this.deps.config();
    const now = this.clock();
    const creds = this.credentials(p, config);
    const choice = chooseSources({
      candidates: creds.map((c) => ({ key: c.key, configured: !!c.token && !c.problem && (c.token.configured() as boolean) })),
      tracker: this.deps.tracker,
      resource: p.resource,
    });
    const byKey = new Map(creds.map((c) => [c.key, c]));
    const keyOf = (c: Credential) => cacheKey(p.method, p.url, p.accept ? `${p.body ?? ""}|${p.accept}` : p.body, c.key);
    const entryOf = (c: Credential | undefined) => (p.cacheable && c ? this.deps.cache.get(keyOf(c)) : undefined);
    const usable = choice.order.map((k) => byKey.get(k)!);

    // A fresh answer is looked up under the identity that would serve the call, never another one.
    const primary = usable[0];
    const primaryEntry = entryOf(primary);
    if (primary && primaryEntry && isFresh(primaryEntry, config.cacheTtlSeconds, now)) return this.fromEntry(primaryEntry, "cache", null, primary);

    // While nothing can be used, a stale answer of a credential this call may use beats an error.
    const stale = (): { entry: CacheEntry; cred: Credential } | undefined => {
      for (const c of creds) {
        const e = c.problem ? undefined : entryOf(c);
        if (e) return { entry: e, cred: c };
      }
      return undefined;
    };
    if (usable.length === 0) {
      const s = stale();
      if (s) return this.fromEntry(s.entry, "stale", null, s.cred);
      const b = choice.blocked;
      const blocking = b ? byKey.get(b.key) : undefined;
      if (b?.reason === "rate_limited" && b.until && blocking) throw new ProxyError("rate_limited", limitMessage(blocking.label, b.until, now), 429);
      throw new ProxyError("auth", blocking?.problem ?? `The ${blocking?.label ?? "selected credential"} is not configured. Ask the user to set it up in GitHub Proxy → Auth.`, 401);
    }

    let lastLimit: { cred: Credential; until: number } | null = null;
    for (const cred of usable) {
      try {
        const out = await this.searches.run(cred.key, p.resource, (pace) =>
          this.send(cred, p, () => entryOf(cred), keyOf(cred), pace, reportLimit),
        );
        if (out.kind === "limited") {
          lastLimit = { cred, until: out.until };
          continue;
        }
        if (p.evidence && p.retainEvidenceCheck) {
          const { key, evidenceIdentity } = cred;
          if (!evidenceIdentity) throw new ProxyError("denied", "Missing evidence identity.");
          // Retain the exact read classification and App identity, never the token.
          p.retainEvidenceCheck(JSON.stringify(p.classified), () => this.checkEvidencePolicy(p, evidenceIdentity, key));
        }
        return out.response;
      } catch (error) {
        if (error instanceof AuthError) {
          if (usable.length > 1 && cred !== usable[usable.length - 1]) continue;
          throw new ProxyError("auth", error.message, 401);
        }
        throw error;
      }
    }
    const s = stale();
    if (s) return this.fromEntry(s.entry, "stale", lastLimit?.cred.source ?? null, s.cred);
    throw new ProxyError("rate_limited", limitMessage(lastLimit!.cred.label, lastLimit!.until, this.clock()), 429);
  }

  private fromEntry(entry: CacheEntry, served: ProxyResponse["served"], source: SourceId | null, cred: Credential): ProxyResponse {
    return { status: entry.status, data: parseBody(entry.body, entry.contentType), served, link: entry.link, etag: entry.etag, contentType: entry.contentType, source, app: cred.app };
  }

  // Host authority and the proxy's own owner, read and installation policy can change independently.
  // No await is allowed between this check and dispatch. A changed policy never selects a fallback.
  private confirmEvidence(p: Prepared, cred: Credential): void {
    if (p.queue) {
      if (!cred.evidenceIdentity || !cred.installation || !cred.token) throw new ProxyError("denied", "Missing queue installation. Do not retry.");
      const { evidenceIdentity, key, token } = cred;
      const recheck = () => this.checkEvidencePolicy(p, evidenceIdentity, key, token);
      recheck();
      p.queue.check(evidenceIdentity, recheck);
      return;
    }
    if (!p.evidence) return;
    if (!p.beforeEvidenceRead || !cred.evidenceIdentity) throw new ProxyError("denied", "Missing evidence authority.");
    p.beforeEvidenceRead(cred.evidenceIdentity);
    this.checkEvidencePolicy(p, cred.evidenceIdentity, cred.key);
  }

  private checkEvidencePolicy(p: Prepared, identity: string, key: string, queueToken?: TokenSource): void {
    const verdict = this.judge(p.classified);
    if (!verdict.allowed) throw new ProxyError("denied", verdict.message, null, null, { rule: verdict.rule, action: verdict.action });
    const [current] = this.credentials(p, this.deps.config());
    if (current.source !== "app" || current.key !== key || current.evidenceIdentity !== identity ||
        (queueToken && current.token !== queueToken) ||
        current.problem || current.token?.configured() !== true) {
      throw new ProxyError("denied", "Evidence authorization changed. Stop and report. Do not retry.");
    }
  }

  private async send(cred: Credential, p: Prepared, readEntry: () => CacheEntry | undefined, key: string, pace: () => Promise<void>, reportLimit?: (detail: string) => void): Promise<{ kind: "ok"; response: ProxyResponse } | { kind: "limited"; until: number }> {
    const tokenSource = cred.token!;
    for (let attempt = 0; attempt < 2; attempt++) {
      const blocked = this.deps.tracker.blockedUntil(cred.key, p.resource);
      if (blocked !== null) return { kind: "limited", until: blocked };
      const entry = readEntry();
      const queuedSearch = p.resource === "search" || p.resource === "code_search";
      if (queuedSearch && entry && isFresh(entry, this.deps.config().cacheTtlSeconds, this.clock())) {
        return { kind: "ok", response: this.fromEntry(entry, "cache", null, cred) };
      }
      p.publication?.check();
      let token: string;
      if (p.publication) {
        p.publication.token("app-token");
        try {
          token = await tokenSource.token(true);
        } catch (error) {
          if (error instanceof AppExchangeError) {
            p.publication.token(error.phase);
            throw new ProxyError("http", error.timeout ? "Timeout" : "Transport unavailable");
          }
          if (error instanceof AuthError || error instanceof ProxyError) throw error;
          if (error instanceof Error && error.name === "TimeoutError") throw new ProxyError("http", "Timeout");
          throw new ProxyError("auth", "App token unavailable");
        }
        p.publication.token(null);
      } else if (p.ownerRead) {
        p.ownerRead.check(cred.key);
        token = await tokenSource.token(true);
      } else {
        this.confirmEvidence(p, cred);
        token = p.fresh ? await tokenSource.token(true, cred.installation) : await tokenSource.token();
        if (p.queue && !token?.trim()) throw new ProxyError("auth", "Missing App token.");
        this.confirmEvidence(p, cred);
      }
      await pace();
      const cooldown = this.deps.tracker.blockedUntil(cred.key, p.resource);
      if (cooldown !== null) return { kind: "limited", until: cooldown };
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: p.accept ?? "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "paseo-github-proxy",
      };
      if (p.ownerRead) {
        p.ownerRead.check(cred.key);
        if (!this.judge(p.classified).allowed) throw new ProxyError("denied", "Policy changed");
        headers["Accept-Encoding"] = "identity";
        headers["Cache-Control"] = "no-store, no-cache";
      }
      if (p.body !== undefined) headers["Content-Type"] = "application/json";
      if (p.fresh) headers["Cache-Control"] = "no-store, no-cache";
      if (entry?.etag) headers["If-None-Match"] = entry.etag;
      this.searches.markStart(cred.key, p.resource);
      let res: Awaited<ReturnType<FetchFn>>;
      let text: string;
      const transport = (error: unknown) => p.publication
        ? new ProxyError("http", error instanceof Error && error.name === "TimeoutError" ? "Timeout" : "Transport unavailable")
        : error;
      if (p.publication) {
        p.publication.check();
        p.publication.dispatch();
        p.publication.check();
      }
      this.confirmEvidence(p, cred);
      try {
        const send = p.publication ? p.publication.send(this.deps.fetch) : this.deps.fetch;
        p.queue?.dispatch?.();
        res = await send(p.url, { method: p.method, headers, ...(p.publication || p.evidence || p.ownerRead || p.fresh ? {redirect: "error" as const} : {}), ...(p.body !== undefined ? { body: p.body } : {}) });
      } catch (error) { throw transport(error); }
      this.confirmEvidence(p, cred);
      const now = this.clock();
      try {
        if (p.ownerRead) {
          if (res.status === 200) text = await p.ownerRead.consume(res);
          else {
            const stream = res.originalBytes?.();
            if (stream && "cancel" in stream && typeof stream.cancel === "function") {
              try { await stream.cancel(); } catch { /* leave denied */ }
            }
            text = "";
          }
        } else text = res.status === 304 ? "" : await res.text();
      }
      catch (error) { throw transport(error); }
      p.publication?.check();
      this.confirmEvidence(p, cred);
      const reading = parseRateLimit(res.headers, now);
      this.deps.tracker.record(cred.key, reading && { ...reading, resource: res.headers.get("x-ratelimit-resource") ?? p.resource });

      if (!p.publication && !p.evidence && !p.ownerRead && !p.fresh && res.status === 401 && attempt === 0) {
        tokenSource.invalidate();
        continue;
      }
      const verdict = detectLimit(res.status, res.headers, text, now);
      if (verdict.limited) {
        const primary = !verdict.secondary && reading?.remaining === 0 && reading.resetAt === verdict.until;
        if (!primary) this.deps.tracker.block(cred.key, verdict.until);
        const reason = primary ? "primary limit" : verdict.secondary ? "secondary limit or Retry-After" : "unspecified throttle";
        const fields = ["retry-after", "x-ratelimit-resource", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]
          .flatMap((name) => {
            const value = res.headers.get(name);
            return value === null ? [] : [`${name}=${value.slice(0, 100)}`];
          });
        reportLimit?.([`${cred.label} upstream HTTP ${res.status} (${reason}, ${p.resource})`, ...fields].join(" · "));
        return { kind: "limited", until: verdict.until };
      }
      if (p.ownerRead) {
        if (res.status !== 200) throw new ProxyError("http", "Read refused", res.status);
        p.ownerRead.check(cred.key);
        if (!this.judge(p.classified).allowed) throw new ProxyError("denied", "Policy changed");
      }
      if (res.status === 304 && entry) {
        this.deps.cache.touch(key, now);
        return { kind: "ok", response: this.fromEntry(entry, "revalidated", cred.source, cred) };
      }
      if (p.publication && (res.status < 200 || res.status >= 300))
        throw new ProxyError("http", "Publication request rejected", res.status);
      if (res.status >= 400) throw new ProxyError("http", httpMessage(res.status, text), res.status, text);

      const contentType = res.headers.get("content-type") ?? (p.fresh ? "" : "application/json");
      if (p.cacheable) {
        this.deps.cache.set({ key, etag: res.headers.get("etag"), status: res.status, body: text, contentType, link: res.headers.get("link"), fetchedAt: now });
      } else if (p.method !== "GET") {
        // A write changes what the reads of that repo (or account) will say, whoever asked.
        for (const fragment of p.invalidates ?? (p.classified.repo ? [`/repos/${p.classified.repo}`] : [])) this.deps.cache.invalidate(fragment);
      }
      if (p.fresh && (res.status !== 200 || res.headers.get("content-range") !== null || res.headers.get("location") !== null ||
          res.headers.get("warning") !== null || (res.headers.get("age") ?? "0") !== "0" ||
          !/^application\/(?:vnd\.github\+)?json(?:;|$)/i.test(contentType))) {
        throw new ProxyError("http", "Incomplete upstream response. Stop and report. Do not retry.", res.status);
      }
      let data: unknown;
      try {
        data = p.queue && p.method !== "GET" ? parseUniqueObject(text) : p.fresh ? parseUniqueJson(text) : parseBody(text, contentType);
      } catch {
        throw new ProxyError("http", "Malformed or ambiguous response. Stop and report. Do not retry.");
      }
      return { kind: "ok", response: { status: res.status, data, served: "upstream", link: res.headers.get("link"), etag: res.headers.get("etag"), contentType, source: cred.source, app: cred.app, ...(p.evidence || p.fresh ? { evidenceIdentity: cred.evidenceIdentity } : {}) } };
    }
    throw new ProxyError("auth", `GitHub rejected the credentials of the ${cred.label} (HTTP 401). Ask the user to check GitHub Proxy → Auth.`, 401);
  }

  overview(): Omit<Overview, "events"> {
    const config = this.deps.config();
    const now = this.clock();
    const warnings: string[] = [];
    const apps = this.deps.apps.list();
    const rows = [
      { source: "gh" as const, key: "gh", label: "gh CLI", owners: [] as string[], default: false, configured: this.deps.gh.configured() as boolean },
      ...apps.map((a) => ({ source: "app" as const, key: appKey(a.id), label: appName(a), owners: appOwners(a), default: a.default, configured: this.deps.apps.source(a.id).configured() as boolean })),
      // With no App yet, one placeholder keeps the "GitHub App: not configured" card.
      ...(apps.length === 0 ? [{ source: "app" as const, key: "app:", label: "GitHub App", owners: [] as string[], default: false, configured: false }] : []),
    ];
    const sources = rows.map((r) => {
      const limits = this.deps.tracker.limits(r.key);
      const blockedUntil = this.deps.tracker.blockedUntil(r.key);
      for (const l of limits) {
        if (l.limit > 0 && l.remaining / l.limit <= 0.1 && l.resetAt > now) warnings.push(`${r.source === "gh" ? "gh CLI" : `GitHub App "${r.label}"`}: ${l.resource} is nearly exhausted (${l.remaining}/${l.limit} left).`);
      }
      return { ...r, active: config.activeSource === r.source, blockedUntil, limits };
    });
    if (config.allowedOwners.length === 0) warnings.push("No allowed owner yet: every call is refused until you add one in Policy.");
    return { now, sources, stats: this.deps.activity.stats(this.deps.cache.size), allowedOwnersEmpty: config.allowedOwners.length === 0, warnings };
  }
}

/** The cached reads a REST write makes stale: its repository, else its account or collection (/orgs/acme, /gists, /notifications). */
function invalidationOf(repo: string, path: string): string[] {
  if (repo) return [`/repos/${repo}`];
  const parts = path.split("/").filter(Boolean);
  const keep = parts[0] === "orgs" || parts[0] === "users" ? 2 : 1;
  return parts.length ? [`/${parts.slice(0, keep).join("/")}`] : [];
}

function parseBody(body: string, contentType: string): unknown {
  if (!body) return null;
  if (/json/i.test(contentType)) {
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }
  return body;
}

function httpMessage(status: number, body: string): string {
  let detail = body.slice(0, 600);
  try {
    const parsed = JSON.parse(body) as { message?: string; errors?: unknown };
    detail = parsed.message ?? detail;
    if (parsed.errors) detail += ` ${JSON.stringify(parsed.errors).slice(0, 300)}`;
  } catch {
    /* keep the raw text */
  }
  const hint = status === 404 ? " (not found, or the credentials cannot see it)" : status === 403 ? " (forbidden: the credentials lack this permission)" : "";
  const queue = status === 405 && /merge queue/i.test(detail) ? " This repository only merges through its merge queue, so do not retry the direct merge. Use github_pr_manage with operation auto_merge (it adds the pull request to the queue), then check github_get_pr (merged, merge_queue) or wait with github_subscribe." : "";
  return `GitHub answered HTTP ${status}${hint}: ${detail}${queue}`;
}
