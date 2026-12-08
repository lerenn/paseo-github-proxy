# Pace GitHub searches in the proxy

## Status

Accepted

## Context

Agents share upstream credentials and can start search batches concurrently. GitHub applies separate quotas for regular and code search and also throttles bursts independently of primary quota.

## Decision

Serialize upstream searches per credential in the shared proxy. Space starts in each bucket by 3 seconds for regular search and 7 seconds for code search. Recheck cooldown and cache state on dequeue. Scope confirmed primary limits to their resource and apply secondary or unspecified throttles to the credential. Attach the upstream status and rate-limit headers to the existing Activity entry.

## Consequences

Cache hits bypass pacing. Concurrent uncached searches may take longer, and calls outside this proxy can still use the same GitHub quota. Activity records preserve evidence of throttling when fallback or stale cache serves the call.
