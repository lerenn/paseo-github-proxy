import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { appKey, resolveApp } from "./apps";
import { canonicalRestPath } from "./path";
import type { NamedRegistry } from "./named-tools";
import type { Runtime } from "./runtime";
import type { ClientContext } from "./proxy";
import type { ReadScope, ReadInput, ReadBinding, ReadReceipt, ProxyOwner } from "./read-port";

type Port = ClientContext["ownerRead"];
const maxBytes = 7_000_000;
const seenOwners = new WeakSet<Runtime>();
const hash = (v: Uint8Array | string) => createHash("sha256").update(v).digest("hex");
const digest = (v: unknown) => hash(JSON.stringify(v));
function need(v: unknown): asserts v {
  if (!v) throw Error("Authenticated read unavailable");
}
function frozen<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) frozen(v);
  }
  return value;
}

// JSON.parse alone collapses duplicate keys. Check exact decoded keys at each
// object depth, including escaped spellings, before allowing settlement.
export function parseUniqueJson(text: string): unknown {
  const v = JSON.parse(text, (_, value) => {
    need(
      typeof value !== "number" ||
        (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))),
    );
    return value;
  });
  const stack: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    const t = token[0];
    if (t === "{") {
      need(stack.length < 256);
      stack.push(new Set());
      continue;
    }
    if (t === "}") {
      stack.pop();
      continue;
    }
    let i = token.index! + t.length;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== ":") continue;
    const k = JSON.parse(t),
      seen = stack.at(-1);
    need(seen && !seen.has(k));
    seen.add(k);
  }
  need(stack.length === 0);
  return v;
}

export function parseUniqueObject(text: string) {
  const v = parseUniqueJson(text);
  need(v && typeof v === "object" && !Array.isArray(v));
  return v as Record<string, unknown>;
}

// Read and measure the original body before any projection, cache or text clipping.
async function complete(res: Parameters<Port["consume"]>[0], current: () => void) {
  const stream = res.originalBytes?.();
  need(stream);
  const parts: Buffer[] = [];
  let data: Buffer | undefined;
  try {
    current();
    const h = res.headers;
    need(res.status === 200 && ["content-range", "location", "link", "warning"].every((k) => h.get(k) === null));
    need(/^identity$/i.test(h.get("content-encoding") ?? "identity") && (h.get("age") ?? "0") === "0");
    need(/^application\/(?:vnd\.github\+)?json(?:;\s*charset=utf-8)?$/i.test(h.get("content-type") ?? ""));
    const len = h.get("content-length"),
      transfer = h.get("transfer-encoding");
    need(
      len !== null
        ? /^[1-9]\d*$/.test(len) && Number(len) <= maxBytes && transfer === null
        : /^chunked$/i.test(transfer ?? ""),
    );
    const sha = createHash("sha256");
    let count = 0;
    for await (const part of stream) {
      current();
      need(part instanceof Uint8Array && part.byteLength && parts.length < 65536);
      count += part.byteLength;
      need(count <= maxBytes && (len === null || count <= Number(len)));
      const copy = Buffer.from(part);
      sha.update(copy);
      parts.push(copy);
    }
    current();
    need(count > 0 && (len === null || count === Number(len)));
    const sha256 = sha.digest("hex");
    data = Buffer.concat(parts, count);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    need(
      hash(text) === sha256 && !text.includes("… truncated (") && !text.includes("(note: served from an older cache"),
    );
    parseUniqueObject(text);
    current();
    return { bytes: new Uint8Array(data), sha256 };
  } finally {
    data?.fill(0);
    for (const part of parts) part.fill(0);
    if ("cancel" in stream && typeof stream.cancel === "function")
      try {
        await stream.cancel();
      } catch {}
  }
}

// Only the trusted composition root supplies an owner. No service lookup or
// permission acquisition. The owner retains admission, ordering and custody.
export function bindReadOwner<S extends ReadScope>(
  rt: Runtime,
  owner: ProxyOwner<S>,
  registry: NamedRegistry,
): () => void {
  const inert = () => {};
  if (seenOwners.has(rt) || rt.lifetime.signal.aborted) return inert;
  seenOwners.add(rt);
  const lifetime = new AbortController();
  // The host also enforces durable exclusion across restarts.
  const ids = new Set<string>();
  let bound = false,
    closed = false,
    dispose = inert;
  function stop() {
    if (closed) return;
    closed = true;
    bound = false;
    lifetime.abort();
    rt.lifetime.signal.removeEventListener("abort", stop);
    try {
      dispose();
    } catch {
      /* A detached owner cannot prevent normal cleanup. */
    }
  }
  try {
    const { committed, current, witness, refuse, bind } = owner;
    need([committed, current, witness, refuse, bind].every((fn) => typeof fn === "function"));
    need(typeof registry.invoke === "function");
    const open = () => bound && !closed && !lifetime.signal.aborted && !rt.lifetime.signal.aborted;
    async function invoke(name: string, requestScope: S, request: ReadInput) {
      let binding: ReadBinding<S> | undefined, raw: Awaited<ReturnType<typeof complete>> | undefined;
      try {
        need(open() && name === "github_api");
        const scope = frozen(structuredClone(requestScope)),
          input = frozen(structuredClone(request));
        need(
          typeof scope.caller === "string" &&
            scope.caller.trim() &&
            typeof scope.generation === "string" &&
            scope.generation.trim() &&
            [scope.appId, scope.installationId].every((v) => typeof v === "string" && /^[1-9]\d*$/.test(v)) &&
            Number.isSafeInteger(scope.expires) &&
            Date.now() < scope.expires,
        );
        need(
          input.kind === "rest" &&
            input.method === "GET" &&
            input.params &&
            same(input, { kind: "rest", method: "GET", path: input.path, params: input.params }) &&
            canonicalRestPath(input.path, "GET") === input.path,
        );
        const repo = /^\/repos\/([^/]+)\/[^/]+\//.exec(input.path);
        need(
          repo &&
            Object.values(input.params).every((v) => v !== "" && (typeof v === "string" || Number.isSafeInteger(v))),
        );
        const params = new URLSearchParams(
          Object.entries(input.params).map(([k, v]): [string, string] => [k, String(v)]),
        );
        const url = "https://api.github.com" + input.path + (params.size ? "?" + params.toString() : "");
        const selected = committed.call(owner, scope, input);
        const requestDigest = digest(input);
        need(
          selected &&
            typeof selected.id === "string" &&
            /^[a-f0-9]{32}$/.test(selected.id) &&
            same(selected, { scope, id: selected.id, tool: "github_api", request: requestDigest }) &&
            !ids.has(selected.id),
        );
        const b = (binding = frozen(structuredClone(selected)));
        ids.add(b.id);
        const appOwner = repo[1].toLowerCase();
        const app = resolveApp(rt.apps.list(), appOwner);
        need(app && app.appId === scope.appId && app.installationId === scope.installationId);
        const appId = app.id,
          key = appKey(appId),
          source = rt.apps.source(appId);
        const policy = () => {
          const c = rt.store.get();
          return digest([c.allowedOwners, c.policy, c.activeSource]);
        };
        const initial = policy();
        function check(chosen = key) {
          const a = resolveApp(rt.apps.list(), appOwner);
          need(
            open() &&
              Date.now() < scope.expires &&
              chosen === key &&
              a &&
              a.id === appId &&
              a.appId === scope.appId &&
              a.installationId === scope.installationId &&
              rt.apps.source(appId) === source &&
              source.id === "app" &&
              source.configured() === true &&
              rt.store.get().activeSource === "app" &&
              policy() === initial &&
              same(scope, requestScope) &&
              same(input, request) &&
              digest(request) === b.request &&
              current.call(owner, b) === true &&
              open() &&
              Date.now() < scope.expires,
          );
        }
        check();
        const marker = randomUUID();
        let consumed = false;
        const ownerRead: Port = {
          url,
          check,
          async consume(res) {
            need(!consumed);
            consumed = true;
            raw = await complete(res, check);
            // Keep the original body in the owner closure only.
            return JSON.stringify(marker);
          },
        };
        const result = await registry.invoke(name, input, {
          kind: "client",
          authenticate() {
            check();
            return Object.freeze({ kind: "client", caller: b.scope.caller, tool: b.tool, ownerRead });
          },
        });
        check();
        need(
          result.served === "upstream" &&
            result.status === 200 &&
            result.data === marker &&
            result.source === "app" &&
            result.link === null &&
            raw &&
            hash(raw.bytes) === raw.sha256,
        );
        const receipt: ReadReceipt<S> = Object.freeze({
          ...scope,
          id: b.id,
          tool: b.tool,
          request: b.request,
          sha256: raw.sha256,
          status: 200 as const,
          fresh: true as const,
          appOnly: true as const,
          complete: true as const,
          unpaginated: true as const,
          preClip: true as const,
        });
        need(witness.call(owner, b, receipt) === true);
        check();
        return Object.freeze({ bytes: raw.bytes, receipt });
      } catch {
        raw?.bytes.fill(0);
        if (binding)
          try {
            refuse.call(owner, binding);
          } catch {
            /* held */
          }
        throw Error("Authenticated GitHub read refused. Do not retry.");
      }
    }
    const github_api = (scope: S, input: ReadInput) => invoke("github_api", scope, input);
    const remove = bind.call(owner, Object.freeze({ signal: lifetime.signal, invoke, github_api }));
    need(typeof remove === "function");
    dispose = remove;
    need(!rt.lifetime.signal.aborted);
    rt.lifetime.signal.addEventListener("abort", stop, { once: true });
    bound = true;
    return stop;
  } catch {
    stop();
    return inert;
  }
}
