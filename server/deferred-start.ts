import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";

export const DEFERRED_START_PATH = "/v1/services/deferred-start/github_api";
export const DEFERRED_START_MAX_BODY = 4096;

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const fullSha = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value);
const readPage = (value: unknown, limit: number): number | undefined => {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value))) return;
  const page = Number(value);
  return Number.isInteger(page) && page >= 1 && page <= limit ? page : undefined;
};

export function deferredStartToken(dir: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path.join(dir, "deferred-start-broker.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return "";
    const bytes = Buffer.alloc(1025);
    const read = readSync(fd, bytes);
    if (read > 1024) return "";
    const data: unknown = JSON.parse(bytes.toString("utf8", 0, read));
    return record(data) && typeof data.token === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(data.token) ? data.token : "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function deferredStartQuery(input: unknown): { path: string; query: Record<string, string | number> } | undefined {
  if (!record(input) || Object.keys(input).some((key) => key !== "path" && key !== "params")) return;
  const endpoint = input.path;
  if (typeof endpoint !== "string") return;
  const route = /^\/repos\/[A-Za-z0-9-]+\/([A-Za-z0-9_.-]+)\/(.+)$/.exec(endpoint);
  if (!route || route[1] === "." || route[1] === "..") return;
  const resource = route[2]!;
  const params = input.params === undefined ? {} : input.params;
  if (!record(params)) return;
  const query: Record<string, string | number> = {};
  const allowed = new Set<string>();
  if (/^pulls\/[1-9][0-9]*$/.test(resource)) {
    // PR metadata is a single object.
  } else if (resource.startsWith("contents/")) {
    if (!resource.slice("contents/".length).split("/").every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment) && segment !== "." && segment !== "..")) return;
    if (!fullSha(params.ref)) return;
    allowed.add("ref");
    query.ref = params.ref;
  } else {
    if (/^actions\/workflows\/[A-Za-z0-9_-]+(?:\.ya?ml)?\/runs$/.test(resource)) {
      if (!fullSha(params.head_sha) || (params.event !== undefined && params.event !== "push")) return;
      allowed.add("head_sha");
      allowed.add("event");
      query.head_sha = params.head_sha;
      query.event = "push";
    } else if (!/^pulls\/[1-9][0-9]*\/files$/.test(resource) && !/^commits\/(?:[0-9a-f]{7,40}|[0-9a-f]{64})\/pulls$/i.test(resource)) {
      return;
    }
    allowed.add("page");
    allowed.add("per_page");
    const page = readPage(params.page ?? 1, Number.MAX_SAFE_INTEGER);
    const perPage = readPage(params.per_page ?? 100, 100);
    if (page === undefined || perPage === undefined) return;
    query.page = page;
    query.per_page = perPage;
  }
  if (Object.keys(params).some((key) => !allowed.has(key))) return;
  return { path: endpoint, query };
}

export function deferredStartNextPage(link: string | null, current: number): number | null {
  for (const entry of (link ?? "").split(",")) {
    const next = /^\s*<([^>]+)>;\s*rel="next"\s*$/.exec(entry);
    if (!next) continue;
    try {
      const page = readPage(new URL(next[1]!).searchParams.get("page"), Number.MAX_SAFE_INTEGER);
      return page !== undefined && page > current ? page : null;
    } catch {
      return null;
    }
  }
  return null;
}
