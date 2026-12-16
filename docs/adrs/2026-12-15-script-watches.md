# Script watches on the client API

## Status

Proposed

## Context

Scripts can check GitHub through the client API but cannot receive agent prompts.
A check followed by a subscription can miss a review during the check.

## Decision

Offer a bounded, one-shot SSE response to an authenticated POST. Reuse webhook
normalization, subscription matching and the subscribe_events policy. Register
all filters before acknowledging readiness. Invalidate the cache before waking
clients. Send only a wake marker and recheck authorization before delivery.

## Consequences

The connection owns the subscription. Clients re-arm before each fresh check
and keep a polling fallback for unavailable listeners and missed deliveries.
No new broker, persistent state or dependency on a particular workflow engine
is required. Each outstanding watch consumes a socket for up to 15 minutes.
