# Fast-forward a reviewed PR topic

## Status

Proposed.

## Context

A correction to an existing PR must preserve the branch and exact reviewed Git objects. An earlier read and a non-force REST ref update leave a race when the old tip moves.

## Decision

Keep creation and legacy approvals unchanged. For standalone reviewed updates require the PR number and default base SHA. Check the same repository, open PR, topic and protections before each write. Use one GitHub [updateRefs](https://docs.github.com/en/graphql/reference/git#updaterefs) operation with the verified sole parent as beforeOid, the exact commit as afterOid and force disabled. Neither ID may be zero. Reuse the publication policy, App, dispatch checks and durable receipts. Require update_pr on updates.

## Consequences

One attempt consumes the repository, topic and old head across callers. A rejected or ambiguous write stays spent. The atomic condition covers the ref. Other policy and PR observations can change, so the caller still needs exclusive ownership, exact authorization, live readback and fresh checks on the saved head. An update never opens a PR or falls back to branch creation.
