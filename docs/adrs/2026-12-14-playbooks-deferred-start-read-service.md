# Playbooks deferred-start GitHub read service

## Status

Accepted

## Context

Playbooks can evaluate prerequisites before creating a workspace or agent. The
evaluation still needs policy-governed GitHub reads and a fixed audit identity.

## Decision

Add an opt-in loopback Client API route with a dedicated bearer and fixed service
identity. The route allows a limited set of repository GET requests and delegates
to the existing `github_api` REST policy and cache. It returns pagination indices
so the consumer can fetch each page through the same rules.

## Consequences

Operators can configure the service without a Paseo SDK upgrade and can rotate
its credential separately from the interactive Client API. Playbooks and profile
integrations retain ownership of reservations, dependency discovery and readiness
policy.
