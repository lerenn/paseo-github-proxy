# Reviewed commit publication

## Status

Proposed.

## Context

An inline tool request can fail without a delivery receipt. Sending repository contents through the agent also makes it harder to constrain exactly what an operator approved.

## Decision

Use an operator-bound local export and a small operation selector. Perform object verification, policy checks and App-only Git data requests inside the existing Proxy. Limit writes to one new topic. Keep two independent durable records of the consumed generation and each intent. Refuse to initialize or resume on missing proof.

## Consequences

The feature requires an isolated, trusted operator boundary. It remains unavailable on hosts without one. A transport failure can leave unreferenced objects or an uncertain branch. Read-only reconciliation can check current object identity. It cannot prove historical delivery. Protected deployments must retain the register across upgrades and rollback.
