# Preserve the final slash in matching reference prefixes

**Status** Proposed. Supersedes only the trailing slash rule in [REST path canonicalization](2026-11-26-rest-path-canonicalization.md) for this GET route.

## Context

GitHub [matches references by prefix](https://docs.github.com/en/rest/git/refs#list-matching-references). Removing the slash from `heads/feature/` can broaden the result to include `heads/featureX`.

## Decision

Pass the HTTP method into path validation. On `GET /repos/{owner}/{repo}/git/matching-refs/{prefix}/`, treat one final slash as part of the supplied prefix. Require one or more literal, nonempty components consisting of ASCII letters, digits, underscores, hyphens or plus signs, with dots between groups. Encoded components and interior empty segments remain ineligible.

## Consequences

The tool, client and dry run classify the same path. The original owner, repository and `generic_api_read` checks apply. The proxy uses the original URL for caching and forwarding, so the two prefixes stay distinct. All other routes and methods keep their existing validation.
