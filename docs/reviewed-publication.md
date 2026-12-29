# Publishing a reviewed commit

The optional Linux publisher creates a new topic or fast-forwards the existing unprotected topic of an open PR by one reviewed commit. It cannot merge, edit PR metadata, tag, deploy, override rules or change credentials. A push can still expose objects publicly, trigger repository automation and consume quota. Review these effects before approval.

## Agent publication

The standalone Linux entry supports an already authorized agent. It gets caller and workspace identity from Paseo and checks current repository policy. The workflow must enforce its own human decision, independent review and all applicable fresh isolated live QA for this exact revision and destination. Where policy excludes separate QA for verified plugin-only work, record it as inapplicable. Require full live QA for mixed or uncertain work and verify delivery live in all cases. The Proxy cannot authenticate a workflow decision from tool arguments. Never supply approval flags, credentials, caller or App IDs, source, paths or an operation ID to initiate a publication.

### Prepare a private export

From a trusted complete clone of the candidate repository, use the reviewed exporter from this plugin revision. During preparation, independent review and applicable live QA use only `--summary` with the full commit ID. It computes the exact bytes in memory and emits only pins and a file count. Require a clean checkout, including untracked files. After human approval, the publication step alone creates the private export at the canonical workspace root.

```sh
node /path/to/plugin/scripts/export-commit.mjs FULL_SHA --summary
# Only during the approved publication step
node /path/to/plugin/scripts/export-commit.mjs FULL_SHA --workspace ABSOLUTE_WORKSPACE_ROOT
```

The exporter reads local Git objects with network protocols disabled. With `--workspace` it creates a new private `.reviewed-<sha256>.json` directly under the workspace root and reports only a summary on stderr. Without either option the existing export command writes private source to stdout. Do not use that mode for agent publication. Keep the export out of Git, logs and agent messages. The file contains parent metadata, base paths and changed contents.

Compare the new summary with the approved pins before dispatch. If the root is the checkout, only the newly created file at the exact digest name may appear as untracked during handoff. Never ignore other changes or edit ignore rules. After verified delivery remove only this step’s unchanged export and confirm a clean checkout. Preserve evidence and stop on uncertainty.

The agent and the non-root daemon must share that workspace and be able to read the same private file. The Proxy accepts an owner-only regular file owned by the service UID, with one link. It rejects symlinks, missing or changed bytes, and unsupported exports. If the approved exporter or shared workspace is unavailable, stop. Do not substitute inline source.

Supported changes are additions and modifications of regular UTF-8 files, at most 64 files, 4 MiB total content, 8 MiB export, 25,000 base leaves, ASCII path components and one unsigned SHA-1 commit with ordinary author and committer headers. Deletions, gitlinks or symlink changes, workflow changes and other changes below `.github` are refused. Unsupported metadata or any normalization changing the returned SHA stops the operation.

### Approve and publish

Check the whole change and destination independently. Present each reviewed object to the human after applicable live QA. The caller must match the exact decision, comment, scope and current assignment before sending each request. Require the separate human gates for PR creation and final heads where applicable.

Call `github_publish_commit` once with `action` set to `publish` and the unchanged `reviewed` object. No separate publisher or issuer participates.

| Field | Required value |
|---|---|
| `repo`, `repositoryId` | Lowercase owner/name and numeric `id` from `github_repo_info` |
| `base`, `topic` | Current default branch and destination topic, both short names |
| `parent`, `tree`, `head` | Full lowercase Git IDs of the sole parent, reviewed tree and reviewed commit |
| `bytes`, `sha256` | Exact UTF-8 byte length and lowercase SHA-256 of the private export |
| `fastForward` | Omit for creation. For an update include exactly `{"pr": 7, "baseSha": "<full default branch SHA>"}` with the actual number and base pin. |

For creation, the topic must be absent and `parent` must be the current default tip. For a fast-forward, `parent` must be the current PR head. Preserve the same PR, repository, topic and base. Confirm exclusive ownership, no queue or auto-merge, and permission to update before requesting a fresh decision for the exact old and new heads, PR and all export pins. Never create a replacement branch or PR. Use the same supported topic prefixes and export limits for both operations.

Require an explicit upstream `NOT_QUEUED` result from `github_get_pr`. A missing or unknown queue state blocks the update. Before every update write and after successor readback, the publisher independently requires a fresh GraphQL response for the same repository, PR, topic, head and base, with queue membership false, no queue entry and no auto-merge request. Missing, conflicting or partial evidence stops the attempt. Queue state can change after observation.

Before each update write, the Proxy rechecks the default base, topic rules and protection, open non-draft same-repository PR and old head. GitHub [updateRefs](https://docs.github.com/en/graphql/reference/git#updaterefs) compares the nonzero old SHA and installs the reviewed successor atomically with force disabled. Only the topic SHA comparison is atomic. PR state, protection and base can change between observations. Verify the saved PR and topic live after the write. Match both `github_get_pr` fields `head_repository_id` and `base_repository_id` to the approved numeric repository ID. Match `base_sha`, `head_sha` and the `github_commits` get result including `tree_sha` and the sole parent. Discard old-head checks, QA and approvals. Require fresh evidence and all applicable decisions on the saved revision. Stop on any discrepancy.

The Proxy requires a single explicit App owner mapping, active App authentication and rate-limit fallback off. It checks read, generic_api_read, generic_api_write, write_file and create_branch for the repository. PR updates also require update_pr. It refreshes the caller and workspace, reconstructs the exact Git objects from one bounded read and checks policy and cancellation on dispatch. The 30-minute attempt limit cannot extend earlier expiry. The workflow must enforce any shorter authority and cancel on withdrawal. A human decision cannot grant repository permissions.

### Receipts and stops

The Proxy reserves the numeric repository and topic once for creation and once per expected old head for updates under its private data directory in `reviewed-topics`. Changing the caller, PR number or proposed successor cannot reopen the same old head. It refuses an existing reservation, including a partial one, or matching legacy operation state. Retain the directory across restarts and upgrades. A receipt records pins and stages without storing the export. The paired logs share a storage boundary. They detect partial writes but cannot prevent someone with control of the data directory from replacing the history. Use one durable store for all callers and protect it from modification.

Only a verified result after live readback and durable settlement establishes success. Keep the returned `operation` as a receipt reference. The original caller in the same workspace may use `action: status` with that reference under current read policy. Status requires the matching marker and this runtime’s acknowledgement after successful file and directory sync and close. A restart loses that acknowledgement. Even a readable marker then yields unknown and the reservation remains spent. Status cannot cause a write or resolve ambiguity. Never retry a stopped request, delete a reservation, change transport or interpret a missing response as permission. A lost or split receipt requires investigation.

### Live regression evidence

Before rollout require independent review and applicable fresh live QA on the exact candidate. With separate authority for every live action, retain the native gate comment and approved pins, observed policy decision and isolated caller identity. For either route compare the receipt with the actual base, exact head, tree and parent and the original caller’s read-only status. Inspect existing denial and interrupted-attempt evidence for no fallback, no subsequent writes and no promotion of an uncertain outcome. Confirm that an existing reservation cannot be reused without replaying it. Where evidence is unavailable, keep the affected check open. Never exercise a held operation.

## Existing host deployments

The remaining sections apply to the legacy operation contract only. A deployment with a bound host continues to require that host. Its refusals cannot fall back to agent publication. Preflight concerns only the legacy contract. Keep existing holds, receipts, pending decisions and withdrawal controls intact.

### Operator requirements

Keep publication off on an ordinary shared installation. The existing managed plugin needs a trusted loader, authenticated tool context and a non-root service boundary isolated from agents. Protect the code, dependencies, configuration, IPC, App and approval inputs. Use independent storage for the generation register and journal. Both require atomic unlink and exclusive file creation, file sync and directory sync. Never restore the register from a journal snapshot. The plugin cannot establish these properties with file modes, or detect both domains being rolled back together.

No additional grant is implied. Require an explicit owner mapping to the selected GitHub App, rate-limit fallback off, read and generic API read permissions, and for publication also write_file, create_branch and generic_api_write. Review the exact changed files including paths and modes. The operator must independently verify author and committer metadata, scope, reviews, credentials policy, current protections, expected absence and automation. Keep the tool disabled if the installation can bypass branch protections or the host and caller cannot be trusted.

### Protected host binding

The standalone entry rejects legacy publication by operation ID, even with ready files. A trusted loader may supply `createProxy(owner, publicationHost)` on its existing runtime. The optional read owner is independent. The publication host is an in-process dependency. Never accept it from a tool argument, settings, a script or an environment variable.

Call `github_publish_commit` with only `{"action":"preflight"}` to check local dependencies. It cannot contact GitHub, issue a decision, consume an operation or prove write access. A positive result covers dependency availability only. A refusal reports the first missing dependency and an operator action. Missing trusted caller, issuer, decision custody, review archive, durable storage or withdrawal protection keeps the operation on hold.

The loader implements the exported `PublicationHost`, `PublicationIssuer` and `PublicationLease` contracts in `server/publication-host.ts`.

1. Resolve the authenticated agent, workspace and cancellation signal locally. With no operation, report dependencies only. With an operation, select the existing protected issuer for that exact assignment. Return a fixed missing-dependency code on failure. Never mint an approval in this path.
2. The issuer verifies the original live decision and independent source and QA passes over the exact export. It enforces one issuance per decision and numeric repository across all topics and generations. The native operation ID alone covers only a repository and topic. Retain the independent register across restarts. Store the exact compact UTF-8 bytes from `JSON.stringify(approvalSchema.parse(descriptor))` and their SHA-256 binding.
3. Expose read-only inspection through `statusStore` and `state()`. Serialize `begin(operation, action)` with withdrawal. Check current assignment, scope, expiry and outstanding sends. Atomically spend the attempt before returning a lease. Wrap the native store so confirmation, consumption and each append recheck live authority.
4. For each repository request, `send(url, request)` records intent and calls `request.dispatch()` synchronously once inside the current withdrawal fence. Return that exact response after accounting for the send. The callback fixes the destination, body, credential and redirect policy. It closes when the synchronous handoff ends. No network wait belongs inside the lock. Treat an unresolved send as outstanding.
5. The Proxy calls `finish(answer)` once per acquired lease, including an undefined answer on failure. Verify the matching operation, head, tree, final journal and completed sends independently. Persist the outcome before returning. A missing or mismatched settlement, interrupted admission or uncertain send stays spent. Local status reports success only when both records agree. An observation requires a separate single-use permit, current authority and an active unexpired descriptor. It preserves the prior outcome.

### Legacy operation

Use the strict schemas in server/publication-source.ts. The operation ID is lowercase SHA-256 over compact JSON of the array containing the literal origin https://github.com, numeric repository ID and short topic. The agent cannot choose a path, owner, body or branch in its tool call.

An independent operator provisions these files once, with durable parent directories. The fixed roots are operator-owned and protected against modification by agents.

* /run/proxy-approvals/ID/descriptor.json is a read-only operator decision of at most 4096 bytes. Bind version 1, custody isolated-durable-v1, action create-reviewed-topic, unique generation (64 lowercase hex digits), origin, lowercase repo, repositoryId, agentId, workspaceId, decimal strings appId and installationId, base (default branch), topic, expected absent, parent, tree, head, bytes, sha256, issuedAt and expiresAt (Unix milliseconds, maximum one day). The topic must start with feat/, fix/, docs/, chore/, test/ or refactor/. Retain the exact read-only descriptor independently as archive.json in the same protected directory for inspection after withdrawal. The archive is accepted only for local status. Revoke by fencing the sender and withdrawing the active descriptor. Never edit, reinstate or reissue a consumed or uncertain operation.
* The same directory provides source.json. Treat its contents as untrusted. Only the exact bounded, verified in-memory bytes are used. No symlinks or shared links.
* /var/lib/proxy-publish-generations/ID and /var/lib/proxy-publish/ID are separate persistent service-only directories, mode 0700. The first is the independently retained register. Each initially contains only an operator-owned file named ready with exactly the 64 lowercase hex digits of SHA-256 of the descriptor bytes, without newline. Never create these from the tool or regenerate them during restart, recovery or a plugin update. Keep an independent record of issuance. A protected operator must prevent reset or rollback and supervise any recovery. Deployment requires this boundary, not just the presence of directories.

After preflight, the agent passes an operation ID and one action to `github_publish_commit`. Use `status` for local history, `publish` once or `reconcile` for fresh read-only Git evidence about the last attempted object. Status and reconciliation require the same caller and current read permission. Remote observation requires a valid approval window and cannot promote an uncertain receipt to success. It does not show who delivered an object.

Before the first external request, the publisher consumes both tickets and persists the claim. It records an intent before each tree, commit and create-ref request and matches every returned identity before continuing. Reads use current App data with no cache. The existing default base, topic absence and empty applicable rules are sampled before each write. GitHub enforces create-only on the destination. The source branch can change between reads and writes. The final base and identity check detects observed drift but cannot undo a write. No automatic replay, redirect, CLI or rate-limit fallback is used by this operation.

The operator must serialize withdrawal with dispatch. Block new admissions, fence the active sender at the protected boundary and account for in-flight requests before acknowledging withdrawal. The last synchronous authority check follows both journal scans. The filesystem cannot make the handoff to an external transport atomic. Keep an overlapping intent spent even if the request was never observed. Never enable the tool without this exclusion guarantee. Receipt timestamps are checked against the prior event and the original window before appending. Local proof and storage failures are reported separately from transport errors. Neither category establishes delivery.

Stop on any error or missing, stale or inconsistent proof. Consult status for the last durable stage and sanitized stop detail, if recorded. A dispatch intent is ambiguous, including after process loss. Preserve both stores and reconcile independently. A missing claim never permits reinitialization. Before rollback, fence admissions and account for outstanding sends. Withdraw the active descriptor only after any independently authorized observation and final accounting. Preserve the compatible reader, original archive, register, journals and unresolved outcomes. Remove the optional binding and restore the prior source with publication disabled. Never expose a legacy file-only publisher to active descriptors.
