import { z } from "zod";
import { ProxyError } from "./proxy";
import { matchesRepo, readEvidence } from "./read-evidence";
import { encPath, MAX_CHARS, type Call, type Kit } from "./toolkit";

const tree = readEvidence.extend({
  sha: z.string().regex(/^(?!0{40}$)[0-9a-f]{40}$/),
  truncated: z.literal(false),
  tree: z.array(readEvidence.extend({
    type: z.enum(["blob", "tree", "commit"]),
    path: z.string().min(1),
  })),
});

const metadata = readEvidence.extend({
  full_name: z.string().optional(), url: z.string().optional(),
  default_branch: z.string().min(1).refine(name =>
    !/[\x00-\x20\x7f~^:?*\[\\]/.test(name) && !name.includes("..") && !name.includes("@{") &&
    !name.endsWith(".") && name.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"))),
});

/** Both the default branch and the tree must pass the proxy's fresh JSON checks. */
export async function readTree(kit: Kit, call: Call, repo: string, ref: string | undefined, offset: number) {
  const base = `/repos/${repo}`;
  const read = async (path: string, query?: { recursive: 1 }) => {
    const r = await kit.proxy.rest(call.ctx, { method: "GET", path, query, actions: ["read"], fresh: true });
    if (r.status !== 200 || r.served !== "upstream" || r.link !== null)
      throw new ProxyError("http", "Incomplete or stale GitHub tree response.");
    return r;
  };
  const branch = ref === undefined ? await read(base) : undefined;
  if (branch) {
    const result = metadata.safeParse(branch.data);
    if (!result.success || (result.data.full_name !== undefined && !matchesRepo(result.data, repo)))
      throw new ProxyError("http", "Invalid default branch metadata.");
    ref = result.data.default_branch;
  }
  if (!ref) throw new ProxyError("invalid", "Missing tree ref.");
  const response = await read(`${base}/git/trees/${encPath(ref)}`, { recursive: 1 });
  if (branch && (response.source !== branch.source || response.evidenceIdentity !== branch.evidenceIdentity))
    throw new ProxyError("http", "Tree source changed after default branch resolution.");
  return treePage(response.data, offset, ref);
}

/** GitHub's recursive tree has no upstream pages. Slice only a complete response,
 * and use the returned tree object ID for every subsequent read. */
function treePage(data: unknown, offset: number, ref: string): string {
  const result = tree.safeParse(data);
  if (!result.success) throw new ProxyError("invalid", "GitHub returned an incomplete or invalid recursive tree. No paths returned.");
  const { sha, tree: entries } = result.data;
  if (offset > 0 && sha !== ref) throw new ProxyError("invalid", "The tree SHA changed during pagination.");
  if (new Set(entries.map(e => e.path)).size !== entries.length)
    throw new ProxyError("invalid", "GitHub returned duplicate tree paths.");
  const paths = entries.filter(e => e.type === "blob").map(e => e.path);
  if (offset > 0 && offset >= paths.length) throw new ProxyError("invalid", "tree_offset is outside the tree.");

  const page = { tree_sha: sha, offset, total_paths: paths.length, paths: [] as string[] };
  // Reserve at least four characters for next_offset, since the last page uses null.
  const reservedOffset = paths.length < 1000 ? null : paths.length;
  let size = JSON.stringify({ ...page, truncated: false, next_offset: reservedOffset }).length;
  let end = offset;
  while (end < paths.length) {
    size += JSON.stringify(paths[end]).length + (end === offset ? 0 : 1);
    if (size > MAX_CHARS) break;
    page.paths.push(paths[end]!);
    end++;
  }
  if (end === offset && end < paths.length) throw new ProxyError("invalid", "A single path exceeds the tree page limit.");
  return JSON.stringify({ ...page, truncated: offset > 0 || end < paths.length, next_offset: end < paths.length ? end : null });
}
