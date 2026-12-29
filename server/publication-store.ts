import { mkdirSync, closeSync, constants as F, fstatSync, fsyncSync, lstatSync, openSync, readSync, readdirSync,
  realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { approvalSchema, decode, digest, operationId, requireProof, targetSchema, type Target, type Approval } from "./publication-source";

export const stages = ["claim", "tree-intent", "tree", "commit-intent", "commit", "ref-intent", "ref", "verified"] as const;
export type Stage = typeof stages[number];
const event = z.strictObject({
  binding: z.string().regex(/^[0-9a-f]{64}$/), stage: z.enum(stages), at: z.number().int().positive(),
  previous: z.string(), id: z.string(),
});
type Event = z.infer<typeof event>;
const stopped = z.strictObject({
  binding: z.string().regex(/^[0-9a-f]{64}$/), previous: z.string().regex(/^[0-9a-f]{64}$/),
  phase: z.string().regex(/^[a-z-]{1,24}$/), delivery: z.enum(["local","before-dispatch","dispatch-intent","response"]),
  reason: z.enum(["denied","auth","rate_limited","invalid","http","transport","timeout","proof-or-storage"]),
  http: z.number().int().min(100).max(599).optional(),
});
export type Stop = Omit<z.infer<typeof stopped>, "binding"|"previous">;

export interface Publication<T extends Target = Approval> {
  readonly binding: string;
  approval: T;
  source(): Buffer;

  history(): Stage[];
  confirm(): number;
  snapshot(): {last?:Stage; stopped?:Stop};
  consume(): void;
  append(stage: Stage): void;
  stop(detail: Stop): void;
  diagnostic(): Stop | undefined;
}
export interface PublicationStore {
  open(operation: string, inspection?: boolean): Publication;
}

/** Never follow a caller-supplied path. Refuse devices, shared links and oversized reads. */
function read(file: string, limit: number, owner?: number, privateFile = false) {
  const before = lstatSync(file);
  requireProof(before.isFile() && before.size > 0 && before.size <= limit);
  const fd = openSync(file, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    requireProof(s.ino === before.ino && s.dev === before.dev && s.isFile() && s.nlink === 1 && s.size > 0 && s.size <= limit);
    if (owner !== undefined) requireProof(s.uid === owner && !(s.mode & 0o022));
    if (privateFile) requireProof((s.mode & 0o077) === 0);
    const data = Buffer.alloc(s.size + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (!n) break;
      used += n;
    }
    requireProof(used === s.size);
    return data.subarray(0, used);
  } finally { closeSync(fd); }
}

function persistDirectory(dir: string) {
  const fd = openSync(dir, F.O_DIRECTORY | F.O_NOFOLLOW | F.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * The operator supplies a protected root, private journal and independently
 * retained ledger. Permissions alone cannot attest isolation or prevent rollback.
 * No initialization, ticket generation or reset through the plugin.
 */
export interface Locations { approvals: string; journal: string; ledger: string }
export function publicationStore(roots: Locations, now: () => number, operatorUid?: number): PublicationStore {
  return { open(operation, inspection = false) {
    requireProof(/^[a-f0-9]{64}$/.test(operation) && process.platform === "linux");
    const dir = path.join(roots.approvals, operation);
    const stores = [roots.ledger, roots.journal].map(root => path.join(root, operation));
    const uid = process.getuid!();
    const operator = operatorUid ?? 0;
    requireProof(operatorUid !== undefined || uid !== operator);

    const check = () => {
      for (const root of [roots.journal, roots.ledger]) {
        const s = lstatSync(root);
        requireProof(s.isDirectory() && s.uid === operator && !(s.mode & 0o022));
      }
      requireProof(realpathSync(dir) === dir && stores.every(p => realpathSync(p) === p));
      for (let p = dir; ; p = path.dirname(p)) {
        const s = lstatSync(p);
        requireProof(s.isDirectory() && s.uid === operator && !(s.mode & 0o022));
        if (p === roots.approvals) break;
        requireProof(p !== path.dirname(p));
      }
      const dirs = stores.map(p => lstatSync(p, {bigint: true}));
      for (const s of dirs) requireProof(s.isDirectory() && s.uid === BigInt(uid) && (s.mode & 0o777n) === 0o700n);
      requireProof(dirs[0].dev !== dirs[1].dev || dirs[0].ino !== dirs[1].ino);
      // Withdrawal may remove the active descriptor. Inspection alone can
      // consult an independently retained copy, never a dispatch credential.
      const current = path.join(dir, "descriptor.json");
      if (inspection && !lstatSync(current, {throwIfNoEntry:false})) {
        return read(path.join(dir, "archive.json"), 4096, operator);
      }
      return read(current, 4096, operator);
    };
    const raw = check();
    const approval = approvalSchema.parse(JSON.parse(decode(raw)));
    requireProof(operationId(approval) === operation);
    const binding = digest(raw);
    const current = () => requireProof(digest(check()) === binding);
    return journal(operation, approval, binding, stores, now, operator, inspection, current,
      () => read(path.join(dir, "source.json"), approval.bytes));
  }};
}

function journal<T extends Target>(operation: string, approval: T, binding: string, stores: string[],
    now: () => number, operator: number, inspection: boolean, current: () => void, loadSource: () => Buffer): Publication<T> {
    const uid = process.getuid!();
    const expectedId = (s: Stage) => s === "claim" ? operation : s.startsWith("tree") ? approval.tree : approval.head;
    function inspect(store: string): Event[] {
      const names = readdirSync(store);
      const closed = names.includes("stopped");
      if (closed) names.splice(names.indexOf("stopped"), 1);
      if (names.includes("ready")) {
        requireProof(!closed && names.length === 1 && decode(read(path.join(store, "ready"), 64, operator)) === binding);
        return [];
      }
      requireProof(names.length >= 1 && names.length <= stages.length);
      const events: Event[] = [];
      for (const stage of stages.slice(0, names.length)) {
        const bytes = read(path.join(store, stage), 1024, uid);
        const row = event.parse(JSON.parse(decode(bytes)));
        const prior = events.at(-1);
        requireProof(row.binding === binding && row.stage === stage && row.id === expectedId(stage) &&
          row.previous === (prior ? digest(JSON.stringify(prior)) : binding) &&
          row.at >= (prior?.at ?? approval.issuedAt) && row.at < approval.expiresAt);
        requireProof(JSON.stringify(row) === decode(bytes));
        events.push(row);
      }
      return events;
    }
    function diagnostic() {
      const events = history();
      const [a,b] = stores.map(store => {
        if (!readdirSync(store).includes("stopped")) return undefined;
        const row = stopped.parse(JSON.parse(decode(read(path.join(store,"stopped"),1024,uid))));
        requireProof(events.length && events.at(-1)?.stage !== "verified" && row.binding === binding &&
          row.previous === digest(JSON.stringify(events.at(-1))));
        return row;
      });
      requireProof(JSON.stringify(a) === JSON.stringify(b));
      if (!a) return;
      const {binding: _, previous: __, ...detail} = a;
      return detail;
    }
    let observed = approval.issuedAt;
    function history() {
      const [a,b] = stores.map(inspect);
      requireProof(JSON.stringify(a) === JSON.stringify(b));
      current();
      observed = Math.max(observed, a.at(-1)?.at ?? approval.issuedAt);
      return a;
    }
    function timestamp(prior?: Event) {
      const t = now();
      requireProof(Number.isSafeInteger(t) && t >= (prior?.at ?? approval.issuedAt) && t < approval.expiresAt);
      return t;
    }
    function put(stage: Stage, prior?: Event, at = timestamp(prior)) {
      const row: Event = { binding, stage, at, previous: prior ? digest(JSON.stringify(prior)) : binding, id: expectedId(stage) };
      requireProof(!inspection && stage === stages[prior ? stages.indexOf(prior.stage) + 1 : 0]);
      event.parse(row);
      current();
      persist(stage, row);
      requireProof(history().at(-1)?.stage === stage);
    }
    function persist(name: string, row: object) {
      requireProof(!inspection);
      for (const store of stores) {
        const fd = openSync(path.join(store, name), F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW, 0o600);
        try {
          writeFileSync(fd, JSON.stringify(row));
          fsyncSync(fd);
        } finally { closeSync(fd); }
        persistDirectory(store);
      }
    }
    return {
      approval, binding, diagnostic,
      confirm() { requireProof(!inspection); current(); return observed; },
      snapshot() {
        // A second handle can move both stores between two valid scans.
        // Confirm the same chain around the stop and never mix snapshots.
        const first = history();
        const detail = diagnostic();
        requireProof(JSON.stringify(first) === JSON.stringify(history()));
        return {last:first.at(-1)?.stage, stopped:detail};
      },
      stop(detail) {
        const prior = history().at(-1);
        requireProof(prior && prior.stage !== "verified" && !diagnostic());
        const row = stopped.parse({binding, previous:digest(JSON.stringify(prior)), ...detail});
        persist("stopped", row);
        requireProof(diagnostic());
      },
      source() {
        requireProof(!inspection);
        return loadSource();
      },
      history: () => history().map(row => row.stage),
      consume() {
        requireProof(!inspection && !history().length);
        const at = timestamp();
        // Only one unlink can win. Loss between unlink and claim fails closed.
        for (const store of stores) {
          unlinkSync(path.join(store, "ready"));
          persistDirectory(store);
        }
        put("claim", undefined, at);
      },
      append(stage) {
        const rows = history();
        requireProof(rows.length && stages[rows.length] === stage && !diagnostic());
        put(stage, rows.at(-1));
      },
    };
}

// One permanent directory per creation or expected old head, shared across
// callers and restarts. A partial mkdir/write sequence is a spent reservation.
export function reviewedStore(root: string, legacy: Locations, now: () => number) {
  // A readable marker can survive a failed sync or close. Only this runtime
  // knows which settlements returned successfully. Never rebuild it from disk.
  const acknowledged = new Map<string, string>();
  function directory(id: string) {
    requireProof(process.platform === "linux" && /^[a-f0-9]{64}$/.test(id));
    return path.join(root, id);
  }
  function own(dir: string) {
    const stat = lstatSync(dir);
    requireProof(stat.isDirectory() && stat.uid === process.getuid!() &&
      (stat.mode & 0o777) === 0o700 && realpathSync(dir) === dir);
  }
  function exclusive(file: string, value: string) {
    const fd = openSync(file, F.O_WRONLY | F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
  }
  function noLegacy(target: Target) {
    // Legacy descriptors always occupy the original topic namespace.
    const id = operationId({...target, fastForward: undefined});
    for (const base of Object.values(legacy))
      requireProof(!lstatSync(path.join(base, id), {throwIfNoEntry:false}));
  }
  function open(id: string, source?: Buffer) {
    const dir = directory(id);
    const uid = process.getuid!();
    const stores = ["ledger", "journal"].map(name => path.join(dir, name));
    function descriptor() {
      own(root);
      own(dir);
      stores.forEach(own);
      return read(path.join(dir, "target.json"), 4096, uid, true);
    }
    const raw = descriptor();
    const target = targetSchema.parse(JSON.parse(decode(raw)));
    const binding = digest(raw);
    requireProof(operationId(target) === id && digest(JSON.stringify(target)) === binding);
    return journal(id, target, binding, stores, now, uid, !source, () => {
      if (source) noLegacy(target);
      requireProof(digest(descriptor()) === binding);
    }, () => { requireProof(source); return source; });
  }
  return {
    exportBytes(workspace: string, target: Target) {
      // Only a server-resolved workspace root and a validated digest. No input path.
      requireProof(process.platform === "linux" && process.getuid!() !== 0 &&
        path.isAbsolute(workspace) && realpathSync(workspace) === workspace && /^[0-9a-f]{64}$/.test(target.sha256));
      const file = path.join(workspace, ".reviewed-" + target.sha256 + ".json");
      return read(file, target.bytes, process.getuid!(), true);
    },
    has(id: string) { return !!lstatSync(directory(id), {throwIfNoEntry:false}); },
    inspect(id: string) { return open(id); },
    // The last remote observation alone never promotes a lost settlement.
    settle(id: string, binding: string) {
      const dir = directory(id);
      own(dir);
      exclusive(path.join(dir, "settled"), binding);
      persistDirectory(dir);
      acknowledged.set(id, binding);
    },
    settled(id: string, binding: string) {
      if (acknowledged.get(id) !== binding) return false;
      const file = path.join(directory(id), "settled");
      if (!lstatSync(file, {throwIfNoEntry:false})) return false;
      return decode(read(file, 64, process.getuid!(), true)) === binding;
    },
    reserve(target: Target, source: Buffer) {
      const id = operationId(target);
      const dir = directory(id);
      noLegacy(target);
      mkdirSync(root, {recursive:true, mode:0o700});
      own(root);
      persistDirectory(path.dirname(root));
      mkdirSync(dir, {mode:0o700});
      persistDirectory(root);
      const data = JSON.stringify(target);
      exclusive(path.join(dir,"target.json"), data);
      for (const name of ["ledger","journal"]) {
        const store = path.join(dir,name);
        mkdirSync(store, {mode:0o700});
        exclusive(path.join(store,"ready"), digest(data));
        persistDirectory(store);
      }
      persistDirectory(dir);
      return open(id, source);
    },
  };
}
