# Let the authorized caller publish a reviewed topic

## Status

Proposed. Supersedes the issuer prerequisite for standalone publication in the 23 and 24 December reviewed publication decisions. Existing host operation contracts remain in force.

## Context

The caller already has an authenticated workspace, explicit repository permissions and a reviewed export. Requiring a separately provisioned operation prevents that caller from publishing through the ordinary plugin entry.

## Decision

Accept exact pins and destination on the existing tool. Read one digest-named private export in the authenticated workspace. Passing large exports through agent messages risks disclosing source and truncating the request. The workflow retains its human gates and independent review and QA. Paseo identifies the caller. The Proxy selects the configured App and checks the existing actions before reserving a destination. It shares the commit reconstruction, protection checks, intent journal and live readback with host publication. A receipt identifies the attempt and conveys no authority.

## Consequences

The workflow must enforce its own approval before invoking the tool. There is no tool parameter for granting permission. Anyone already allowed the required repository actions can initiate publication within this policy. Protect the shared receipt directory and workspace export. The original caller can inspect local status. Require both the completed journal and a matching settlement record acknowledged by the current runtime after persistence. After restart status is unknown even for a readable record. Standalone receipts provide local duplicate protection within that store, without an independent rollback witness. Keep bound issuers authoritative for their deployments. Uncertain effects stay spent. Preserve receipts and stop writes before any rollback.
