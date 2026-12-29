import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import { z } from "zod";
import { parseRepo } from "./path";

export function requireProof(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid publication evidence");
}
export const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
export const decode = (data: Buffer) => new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const numeric = z.string().regex(/^[1-9][0-9]{0,19}$/);
const branch = z.string().max(128).regex(/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/);
export const requestSchema = z.strictObject({
  operation: hex, action: z.enum(["publish", "status", "reconcile"]),
});
export const approvalSchema = z.strictObject({
  version: z.literal(1), origin: z.literal("https://github.com"), generation: hex,
  custody: z.literal("isolated-durable-v1"), action: z.literal("create-reviewed-topic"),
  repo: z.string().max(140), repositoryId: z.number().int().positive(),
  agentId: id, workspaceId: id, appId: numeric, installationId: numeric,
  base: branch, topic: branch.regex(/^(feat|fix|docs|chore|test|refactor)\//), expected: z.literal("absent"),
  parent: sha, tree: sha, head: sha, bytes: z.number().int().positive().max(8 << 20), sha256: hex,
  issuedAt: z.number().int().positive(), expiresAt: z.number().int().positive(),
});
export type Approval = z.infer<typeof approvalSchema>;
// The standalone path records facts about an attempted publication, never an
// operator-issued descriptor. The caller cannot select its identity or App.
export const targetSchema = approvalSchema.omit({
  version:true, custody:true, action:true, generation:true, expected:true,
}).extend({
  // Only standalone reviewed calls may update an existing PR. The verified
  // commit's sole parent is the expected old topic head.
  fastForward: z.strictObject({
    pr: z.number().int().positive(),
    baseSha: sha.regex(/^(?!0{40}$)/),
  }).optional(),
});
export type Target = z.infer<typeof targetSchema>;
export const reviewedSchema = targetSchema.omit({
  origin:true, agentId:true, workspaceId:true, appId:true, installationId:true, issuedAt:true, expiresAt:true,
}).describe("Approved pins only. The Proxy reads the matching private export from the authenticated workspace.");
export function operationId(a: Target) {
  parseRepo(a.repo);
  requireProof(a.repo === a.repo.toLowerCase() && !a.repo.toLowerCase().endsWith(".git") && a.base !== a.topic && a.head !== a.parent);
  requireProof(a.expiresAt > a.issuedAt && a.expiresAt - a.issuedAt <= 86_400_000);
  // Keep the original creation key. All successors proposed for the same
  // old ref compete for one slot, even across PR numbers, callers and restarts.
  if (a.fastForward) requireProof(![a.head, a.parent].includes("0".repeat(40)));
  return digest(JSON.stringify([a.origin, a.repositoryId, a.topic, ...(a.fastForward ? [a.parent] : [])]));
}

const payload = z.strictObject({
  version: z.literal(1), prior: z.string().max(65536), commit: z.string().max(65536),
  base: z.array(z.strictObject({ path: z.string(), mode: z.enum(["100644","100755","120000","160000"]), sha })).max(25000),
  files: z.array(z.strictObject({ path: z.string(), mode: z.enum(["100644","100755"]), content: z.string() })).min(1).max(64),
});
type Leaf = { mode: string; sha: string };
type Directory = Map<string, Leaf | Directory>;

function objectId(kind: string, value: string | Buffer) {
  return createHash("sha1").update(kind + " " + Buffer.byteLength(value) + "\0").update(value).digest("hex");
}

function put(root: Directory, path: string, value: Leaf, change: boolean) {
  const parts = path.split("/");
  requireProof(path.length <= 512 && parts.length <= 32);
  let dir = root;
  for (const [i, name] of parts.entries()) {
    requireProof(/^[a-zA-Z0-9_.-]+$/.test(name) && !name.endsWith(".") && name.toLowerCase() !== ".git");
    const old = dir.get(name);
    if (i + 1 === parts.length) {
      requireProof(!old || (change && !(old instanceof Map) && old.mode.startsWith("100") &&
        (old.sha !== value.sha || old.mode !== value.mode)));
      dir.set(name, value);
    } else {
      const next = old ?? new Map<string, Leaf | Directory>();
      requireProof(next instanceof Map);
      dir.set(name, next);
      dir = next;
    }
  }
}

function treeId(dir: Directory): string {
  const entries = Array.from(dir, ([name, node]) => {
    const folder = node instanceof Map;
    const {mode, sha} = folder ? {mode: "40000", sha: treeId(node)} : node;
    return { key: name + (folder ? "/" : ""), data: Buffer.concat([Buffer.from(mode + " " + name + "\0"), Buffer.from(sha, "hex")]) };
  });
  entries.sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return objectId("tree", Buffer.concat(entries.map(e => e.data)));
}

function person(line: string, role: string) {
  const match = /^([^<>\r\n]+) <([^<>\s]+)> (\d{10}) ([+-])(\d\d)(\d\d)$/.exec(line.slice(role.length));
  requireProof(line.startsWith(role) && match && +match[5] <= 14 && +match[6] < 60);
  const local = +match[3] + (match[4] === "+" ? 1 : -1) * (+match[5]*3600 + +match[6]*60);
  const date = new Date(local * 1000).toISOString().slice(0,19) + match[4] + match[5] + ":" + match[6];
  return { name: match[1], email: match[2], date };
}

/** Consume this very buffer. Never reopen the export by path after checking its digest. */
export function verifySource(a: Target, bytes: Buffer) {
  requireProof(bytes.length === a.bytes && digest(bytes) === a.sha256);
  const {base, files, commit, prior} = payload.parse(JSON.parse(decode(bytes)));
  requireProof(objectId("commit", prior) === a.parent && objectId("commit", commit) === a.head);
  const root: Directory = new Map();
  for (const row of base) put(root, row.path, row, false);
  const baseTree = treeId(root);
  requireProof(prior.startsWith("tree " + baseTree + "\n"));
  const seen = new Set<string>();
  const original = new Map(base.map(row => [row.path.toLowerCase(), row.path]));
  let total = 0;
  for (const {path, mode, content} of files) {
    total += Buffer.byteLength(content);
    requireProof(total <= 4 << 20 && !content.includes("\0") && Buffer.from(content).toString() === content);
    requireProof(!seen.has(path.toLowerCase()) && !/(^|\/)\.(github|gitmodules)(\/|$)/i.test(path));
    requireProof((original.get(path.toLowerCase()) ?? path) === path);
    seen.add(path.toLowerCase());
    put(root, path, {mode, sha: objectId("blob", content)}, true);
  }
  requireProof(treeId(root) === a.tree);
  const [tree, parent, author, committer, blank, ...rest] = commit.split("\n");
  requireProof(tree === "tree " + a.tree && parent === "parent " + a.parent && blank === "" && rest.join("\n").trim());
  return {
    tree: { base_tree: baseTree, tree: files.map(f => ({...f, type: "blob"})) },
    commit: { tree: a.tree, parents: [a.parent], author: person(author, "author "),
      committer: person(committer, "committer "), message: rest.join("\n") },
  };
}
