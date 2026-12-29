# Queue a reviewed head and identify its entry

## Status

Proposed.

## Context

A release can authorize queue entry for one reviewed head while prohibiting direct merge and auto-merge. A later rollback must leave entries belonging to other callers alone.

## Decision

Keep the legacy operations separate. Require read and merge policy throughout an uncached observation, one mutation and a fresh observation. Bind enqueue to the observed PR node and reviewed SHA with `expectedHeadOid`. Require an empty queue position before enqueue, a matching mutation echo and PR, and the same entry ID on readback. Store that evidence in the existing tool registry for the issuing agent and workspace. Only an explicit dequeue can spend it.

A CLI token refresh can switch accounts. Require a single explicitly mapped active App and bind the receipt to that App and installation. Only reuse a token from a redirect-free exchange for that installation. Compare fresh REST and GraphQL PR identities, branch names and tips before reporting the queue and entry IDs. Expose review commit IDs and page boundaries on the existing read tool.

The local App entry ID can survive an installation change. Return a nonsecret fingerprint of the entry ID, App ID and installation ID on reviewed PR reads. Require the same fingerprint on enqueue and dequeue and return it on both receipts. Recheck the App, policy, agent, workspace and plugin and invocation lifetimes through settlement. Confirm a merge only from consistent closed state, explicit merge flag, timestamp and merge commit SHA.

## Consequences

Restart or reload loses rollback authority. Dequeue addresses a PR node, so even exact before and after observations cannot exclude a concurrent replacement. The caller needs exclusive coordination and independent reconciliation of uncertain effects. Neither operation retries or falls back to another credential or merge method.
