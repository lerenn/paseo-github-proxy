# Separate App administration, repository observations and reviewed publication

## Status

Proposed.

## Context

An installation token cannot authenticate an App-only installation lookup. A cached repository response can outlive a permission change. The repository response, the App settings and local policy each cover a different part of a prospective write. Files alone cannot attest an independent decision or serialize withdrawal with a sender.

## Decision

Reject App-only installation routes at REST validation, before source selection or cache lookup. Keep App authentication confined to the existing administrator connection check. Retain the repository permissions object and add conservative evidence about this response.

Require a protected, synchronous host binding for the reviewed publisher. Its only inputs from the agent remain the operation identifier and action. A local dependency check takes only an action. Match the authenticated caller, native descriptor and journals to the protected issuer before admitting a lease. Leave decision capture, review verification, issuance, durable uniqueness and withdrawal with the independent host. Keep authenticated transport inside the existing Proxy.

## Consequences

The default entry cannot publish from files alone. Existing operator deployments need the protected host before using the tool. There is no new endpoint or grant. A lost settlement holds the operation even if the local journal reached its final stage. Reconciliation requires separate admission and cannot convert uncertainty into a verified publication. See [operator requirements and recovery](../reviewed-publication.md).
