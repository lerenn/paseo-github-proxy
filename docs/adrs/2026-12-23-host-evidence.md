# Fresh pull request evidence for trusted hosts

## Status

Proposed.

## Context

A reviewer can need an exact set of commits, checks, reviews and workflow jobs from one App installation. A cached page, a different identity or a changed assignment can invalidate the result.

## Decision

Keep the default entry and ordinary tools unchanged. An embedding host can explicitly supply an authenticated controller to the named server contribution. The controller authorizes a caller and reserves a single attempt. The caller supplies only the assignment reference and sequence. The controller supplies the approved repository and commit pairs, optional follow-up lines and a synchronous status check covering the owner, worker, policy, approvals, holds, watches and expiry.

The Proxy binds the tool to its existing runtime. It checks the current authorization at each read, after waits and before the controller commits. Only fresh read operations through the selected GitHub App qualify. Pagination, repository, PR, workflow and commit checks fail closed. Before accepting the result, the Proxy rechecks its own current read policy and selected installation for every repository used in the transaction. It checks page counts before requesting another page and validates the workflow list before requesting jobs. An uncounted full final page requires an earlier explicit last-page link. Denied evidence cannot fall back to another source or an earlier response.

## Consequences

The controller must authenticate original records independently, fence concurrent attempts and keep durable reservations and stops across crashes. Its commit must run synchronously in a fenced transaction. The plugin cannot supply those guarantees on its own. There is no controller setting, new credential, client API method or automatic activation. Disposing the contribution invalidates its outstanding evidence tools. Existing client requests retain their response format.
