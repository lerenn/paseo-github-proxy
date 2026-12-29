import { reviewedStore, publicationStore } from "./publication-store";
import { ScriptWatches } from "./watch";
import path from "node:path";
import { ActivityLog } from "./activity";
import { AppPool } from "./apps";
import { GhCliSource, type FetchFn } from "./auth";
import { ResponseCache } from "./cache";
import { ClientApi, ClientApiServer, gitCredentialsAvailable } from "./clientapi";
import { deferredStartToken } from "./deferred-start";
import { GitCredentials } from "./gitcred";
import { GitHelperFallbacks } from "./githelpers";
import { installHelper, type HelperInstall } from "./helper-install";
import { staleKeyTest } from "./events";
import { GithubProxy } from "./proxy";
import { RateLimitTracker } from "./ratelimit";
import { ConfigStore, dataDir } from "./store";
import { SubscriptionStore } from "./subscriptions";
import { WakeService, type AgentSender } from "./wakeups";
import { WebhookReceiver, WebhookServer } from "./webhook";

export const nodeFetch: FetchFn = async (url, init) => {
  const res = await fetch(url, { method: init.method, headers: init.headers, ...(init.redirect ? { redirect: init.redirect } : {}), ...(init.body !== undefined ? { body: init.body } : {}), signal: AbortSignal.timeout(30_000) as never });
  return { status: res.status, headers: res.headers, text: () => res.text(),
    originalBytes: () => res.url === url && !res.redirected && res.body
      ? res.body as unknown as AsyncIterable<Uint8Array> : null };
};

/** Everything the server entry wires together. */
export function createRuntime(dir = dataDir(), fetchFn: FetchFn = nodeFetch) {
  const store = new ConfigStore(dir);
  const cache = new ResponseCache(path.join(dir, "cache.json"));
  const tracker = new RateLimitTracker();
  const activity = new ActivityLog();
  const gh = new GhCliSource();
  const apps = new AppPool(store, fetchFn);
  const proxy = new GithubProxy({ config: () => store.get(), gh, apps, fetch: fetchFn, cache, tracker, activity });
  const roots = {
    approvals: "/run/proxy-approvals", journal: "/var/lib/proxy-publish", ledger: "/var/lib/proxy-publish-generations",
  };
  const publisher = publicationStore(roots, Date.now);
  const reviewed = reviewedStore(path.resolve(dir, "reviewed-topics"), roots, Date.now);
  const lifetime = new AbortController();
  const subscriptions = new SubscriptionStore(path.join(dir, "subscriptions.json"));

  // The Paseo SDK handle comes with every hook, tool and RPC context; keep the latest one for the webhook listener.
  let paseo: AgentSender | null = null;
  const wake = new WakeService({ subs: subscriptions, paseo: () => paseo, log: (m) => console.error(`[github-proxy] ${m}`) });
  const receiver = new WebhookReceiver({
    secrets: () => store.webhookSecrets(),
    apps: () => store.apps(),
    // Invalidation first (reads are fresh as soon as the event is accepted), then the wake-ups.
    onEvent: async (parsed) => {
      cache.invalidateWhere(staleKeyTest(parsed));
      if (parsed.wake) watches.dispatch(parsed.wake);
      return parsed.wake ? await wake.dispatch(parsed.wake) : 0;
    },
    log: (m) => console.error(`[github-proxy] ${m}`),
  });
  const webhooks = new WebhookServer(receiver, () => store.webhookSecrets().length, (m) => console.error(`[github-proxy] ${m}`));

  const git = new GitCredentials({ proxy, workflowWriteFilter: () => store.get(), apps: () => store.apps(), credentials: (id) => store.appCredentials(id), fetch: fetchFn });
  // The helper is written to the data directory, and only when something will use it (client API and injection on).
  let helper: HelperInstall = { path: null, error: "" };
  const ensureHelper = (): HelperInstall => {
    const { clientApi: c } = store.get();
    if (c.enabled && c.injectEnv) helper = installHelper(dir);
    return helper;
  };
  const watches = new ScriptWatches(proxy, () => {
    const status = webhooks.status();
    return status.listening && status.appsWithSecret > 0;
  });
  const clientApi = new ClientApiServer(
    new ClientApi({ proxy, git, watches, token: () => store.clientToken(), deferredStartToken: () => deferredStartToken(dir), log: (m) => console.error(`[github-proxy] ${m}`) }),
    () => !!store.clientToken(),
    () => {
      const { clientApi: c } = store.get();
      if (!c.enabled || !c.injectEnv) return { found: true, error: "" };
      const h = ensureHelper();
      return { found: h.path !== null, error: h.error, gitAvailable: gitCredentialsAvailable(store.apps()) };
    },
    (m) => console.error(`[github-proxy] ${m}`),
  );

  return {
    publisher, reviewed, lifetime, git, gitFallbacks: new GitHelperFallbacks(), clientApi, ensureHelper, store, cache, tracker, activity, gh, apps, proxy, subscriptions, wake, webhooks,
    /** Remembers the SDK handle of the context a hook, tool or RPC runs in. */
    capturePaseo(handle: AgentSender | undefined): void {
      if (handle) paseo = handle;
    },
    dispose: () => {
      lifetime.abort();
      cache.flush();
      void webhooks.stop();
      void clientApi.stop();
    },
  };
}
export type Runtime = ReturnType<typeof createRuntime>;
