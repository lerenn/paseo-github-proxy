import { z } from "zod";

// Validate these signals on the source object, before a slim view drops them.
const no = z.literal(false).optional(), yes = z.literal(true).optional();
export const readEvidence = z.object({
  error: z.never().optional(), errors: z.never().optional(),
  incomplete_results: no, incomplete: no, partial: no, truncated: no,
  complete: yes, page_complete: yes, has_more: no, next_page: z.null().optional(),
});

// REST links are optional evidence, never request destinations. Only fold the repository name.
function canonical(url: string) {
  return url.replace(/^https:\/\/(?:api\.github\.com\/repos|github\.com)\/[^/]+\/[^/]+/, prefix => prefix.toLowerCase());
}

export function matchesUrl(value: unknown, expected: string) {
  return value === undefined || (typeof value === "string" && canonical(value) === canonical(expected));
}

export function matchesRepo(value: { full_name?: unknown; url?: unknown } | null | undefined, repo: string) {
  return typeof value?.full_name === "string" && value.full_name.toLowerCase() === repo.toLowerCase() &&
    matchesUrl(value.url, "https://api.github.com/repos/" + repo);
}
