# Share the registered GitHub API handler with an optional read owner

## Status

Proposed.

## Context

An embedding host may need the complete bytes for a specific authorized GitHub read. Agent tools render text and can shorten large responses. Reimplementing the tool in a host would duplicate schema validation, path handling and policy enforcement.

## Decision

Create one registry on the existing runtime. The SDK supplies agent context and retains its normal tool descriptions, cache policy and rendering. Only explicitly shared registrations can serve a client. The standalone plugin binds no owner and exposes no additional service or RPC. The optional PR evidence controller retains its own admission checks.

An embedding host can select `createProxy(owner)` as its sole server contribution. The owner binds once and returns a synchronous disposer. Its port offers `invoke(name, scope, input)` and the equivalent `github_api(scope, input)`. Both accept only explicit repository REST GETs through `github_api`. The client uses the registered schema and handler with a separate identity. Only the active GitHub App can serve the call. Existing allowlist, policy and rate limits apply.

The trusted owner authenticates the principal and commits the exact request before invocation. It supplies a unique 32-character lowercase hexadecimal ID, scope and SHA-256 of the UTF-8 bytes of `JSON.stringify(input)`. It must enforce ordering, expiration, durable single use and revocation. Its synchronous `current` check must remain true through `witness` and the final check. The owner handles refusal, including a failed final check, and decides whether the response satisfies its application requirements.

## Consequences

The port returns original bytes and a receipt bound to the request and response digest. It requires a fresh HTTP 200 JSON object with complete framing and at most 7,000,000 bytes. It refuses range responses, pagination, redirects, ambiguous JSON and changes of authority. There is no client fallback, automatic retry or cache reuse. The activity log distinguishes client calls by the `client:` prefix.

The in-memory request ID set covers one runtime. The host must preserve its own claims across restarts and confirm settlement before acting. A receipt does not establish application-level correctness or human approval. Disposing the contribution invalidates the port.
