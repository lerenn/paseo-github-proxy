# Scoped Git credentials for workflow changes

## Status

Accepted

## Context

A normal Git write credential has Contents write access, but GitHub also requires Workflows write access to push changes under `.github/workflows/`. Automatically adding it to all Git write credentials would enlarge the capability of ordinary pushes and fetches.

## Decision

Require an explicit workflow credential request, an exact repository in the proxy's opt-in list, and the same policy permissions as an ordinary Git write. Request Workflows write from the App installation for that repository alone. Cache those credentials separately from regular Git credentials.

## Consequences

The default credential scopes stay the same. A daemon operator can enable workflow pushes on individual repositories, and a caller must request the scope separately. Removing the opt-in prevents further issuance. GitHub may still accept previously issued tokens until they expire or are revoked.
