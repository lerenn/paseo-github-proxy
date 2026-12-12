# Default workflow write repository filter

## Status

Accepted. Supersedes the repository opt-in requirement in the [scoped Git credential decision](2026-12-12-scoped-workflow-git-credentials.md).

## Context

Operators can choose to permit explicit workflow credential requests across their repositories and exclude only specific ones.

## Decision

Provide denylist and allowlist modes for exact repository names. Default to an empty denylist. Preserve populated lists from the previous release as allowlists. Continue to require an explicit credential request, ordinary Git write policy, and the App installation's Workflows write grant.

## Consequences

The default repository filter permits explicit requests for any repository that passes the ordinary policy. Operators can exclude individual repositories or use an allowlist for a tighter configuration. Ordinary credentials retain their existing scopes.
