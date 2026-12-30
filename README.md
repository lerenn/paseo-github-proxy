# Paseo GitHub Proxy

A [Paseo](https://paseo.sh) plugin that gives every agent policy-controlled, cached and rate-limit-aware GitHub tools, instead of each agent running `gh` or `curl` on its own.

- **One front door.** The `github_*` tools are added to every agent automatically.
- **Full by default, restrictable.** A fresh install allows every action. Switch to Read-only or PR workflow in one tap in the Policy tab, and add deny rules per action and per repository.
- **Fewer API calls.** A shared in-memory and on-disk cache with ETag revalidation, so many agents asking the same thing cost one request.
- **Rate limits handled.** Live remaining/limit per credential source, a "retry at HH:MM" error to the agent when exhausted, one limit per GitHub App, optional fallback to the other credential source.
- **Clear denials.** The agent is told which rule denied a call and why, so it stops retrying.
- **Parity with `gh`.** Pull requests, issues, commits, files, releases, workflow runs and logs, labels, gists, projects, secret names and variables, rulesets, organizations and notifications, each as a typed tool with its own policy action. [docs/gh-parity.md](docs/gh-parity.md) lists every `gh` command and what is left out and why.
- **Optional webhooks.** Off by default. With a webhook listener, GitHub pushes events to the plugin: cached reads are invalidated at once, and agents can ask to be woken when checks finish (on a PR, a commit, a branch or a tag), a review or comment arrives (optionally mentioning a handle), a PR or a merge queue group is merged, a branch or tag is pushed or a release is published (`github_subscribe`).
- **Optional client API.** Off by default. A local endpoint (its own port, loopback by default, optional bearer token) for the `gh` shim (`GH_PROXY_URL`) and a git credential helper, so `gh` and `git push` over HTTPS go through the same policy, cache and rate limits. [docs/client-api.md](docs/client-api.md).
- **A full-screen page** (sidebar → GitHub Proxy) with Overview, Auth, Policy and Activity tabs.

The logic is a TypeScript port of an internal Go service (GitHub App JWT and installation tokens, REST/GraphQL access, ETag cache, rate-limit handling, policy and owner allowlist). It runs inside the plugin server: no external service.

## Install

Requires Paseo 0.16.2 or later.

```bash
paseo plugin install github:lerenn/paseo-github-proxy
```

Then open **GitHub Proxy** in the sidebar (or Command Center → "Open GitHub Proxy").

## Set up

### 1. Choose a credential source (Auth tab)

**Local `gh` CLI.** Run `gh auth login` on the machine where the Paseo daemon runs, then press **Check gh** in the Auth tab. The plugin reads the token with `gh auth token` (cached for five minutes) and stores nothing.

**GitHub Apps.** A GitHub App is installed by one account, so one App cannot serve both an organization and a user: add one App per owner. Create each App with the permissions you need (for the PR workflow: Contents, Pull requests, Issues, Checks and Metadata read; write where you want writes), install it on your account or organization, then enter:

| Field | Where to find it |
| --- | --- |
| App ID | The App's settings page |
| Installation ID | The number at the end of the installation URL (`/settings/installations/<id>`) |
| Private key | Generate one on the App's settings page and paste the PEM |

The key is write-only: it is saved to `secrets.json` (mode `0600`) in the plugin's data directory (`$PASEO_HOME/plugin-data/lerenn/paseo-github-proxy`), never written to `config.json`, never logged, and never sent back to the app (the UI only sees a short fingerprint). Paseo has no secret vault for plugins, so this file is the protection: keep the daemon's home private.

Each App has an **Organization or user** (the account it is installed on, for example `acme`: it is the App's name everywhere and is served by the App automatically), the three fields above, an optional **Also serves** dropdown for extra owners covered by the same installation, and a **Default App** switch. The default App is the catch-all for owners no App claims, and for calls that name no owner; turning it on for one App turns it off for the others. An owner belongs to one App only (matched case-insensitively), and saving an App that claims an owner another App serves is refused with the owner and the App named. **Test connection** checks the App step by step, on the saved credentials or on what you typed in the form (nothing is saved, and the stored key is used unless you typed one): the key signs a JWT, GitHub knows the App ID, the installation id exists (with the account it is on and its permissions), a token is issued (with its expiry), the token works (with the remaining rate limit), and the Organization or user and extra owners match the installation. Each failure comes with a diagnosis; when the installation id is wrong, the App's real installations are listed and one tap fills the field. The token and key are never shown. Each App keeps its own installation token, its own rate limit (shown per App in Overview) and its own cache entries; the Activity tab shows which App served each call.

Pick **one active source**: the `gh` CLI, or the GitHub Apps (each call then uses the App of its owner). Optionally turn on **Fall back to the other source on rate limit**. If an owner has no App (and there is no default App), the agent is told that no App serves that owner and not to retry, unless the fallback lets `gh` answer.

Upgrading a policy: an action added after your policy was saved is allowed where an implying action is (`create_branch` where `create_pr` is, `manage_labels` where `update_pr` is, `subscribe_events` where `comment` is); destructive and admin actions are never implied. See `docs/policy.md`.

Upgrading: a single App saved by an earlier version becomes one **default** App labelled "GitHub App" on first start, with its key moved to the new secrets layout; nothing needs to be re-entered. Apps saved with a label: if the label is a valid GitHub account name and the App claimed no owner, it becomes the organization; otherwise the label stays as a display name and the owners stay as they were (set the organization when you want it claimed).

### 2. Allow owners (Policy tab)

Open the **Allowed owners** dropdown and check the GitHub users and organizations agents may act on. The list comes from the active source (the gh user and their organizations, or the accounts the Apps are installed on, each App asked in turn); type a name to add one that is not listed. Checking **All owners (`*`)** clears the others. This is a safety net on top of the policy. The default is `*`, which allows every owner; replace it with specific owners to restrict agents. **If you clear the list, every call is refused.**

### 3. Set the policy (Policy tab)

Presets:

| Preset | Allows |
| --- | --- |
| **Read-only** | read, generic API read |
| **PR workflow** | the above + comment, review, create issue, create PR, update PR, create branch, manage labels, manage notifications |
| **Full** (default on a fresh install) | everything: every action of the catalog, including generic API read and write |

A saved policy is never widened by an update; only a fresh install (no saved policy) starts on Full. To go back to the safe default, open the Policy tab and pick **Read-only**.

Then adjust the default permissions in one checklist dropdown (checked means allowed), and add rules. A rule has an effect (allow or deny), repositories, actions (both checkable dropdowns) and an optional reason shown to the agent. The repository dropdown lists the repositories of the allowed owners that the policy lets agents read (first 100 per owner, cached; if listing fails you still can type); type a pattern such as `acme/*` or `acme/web-*` for the rest. A matching **deny** rule always wins, then an **allow** rule, then the defaults.

Examples:

- Read-only everywhere, but agents may comment and open PRs in your sandbox repos: preset *Read-only* + allow rule `lerenn/sandbox-*` for `comment, create_pr`.
- PR workflow everywhere, never merge or delete branches in prod: preset *PR workflow* + deny rule `acme/prod` for `merge, delete_branch, force_push`, reason "humans merge prod".
- Everything allowed except force pushes: preset *Full* + deny rule `*` for `force_push`.

Actions: `read`, `comment`, `review`, `create_issue`, `create_pr`, `update_pr`, `merge`, `delete_branch`, `force_push`, `create_branch`, `write_file`, `manage_labels`, `manage_release`, `manage_actions`, `manage_variables`, `create_repo`, `edit_repo`, `manage_gists`, `manage_notifications`, `manage_project`, `subscribe_events`, `generic_api_read`, `generic_api_write`. The reads of every tool are `read`; file writes, releases, workflow runs, variables, repository creation and edits, gists and projects are separate actions, none in the PR workflow preset. The generic `github_api` tool is classified from the request: a `PUT .../pulls/N/merge` needs `merge` **and** `generic_api_write`, so the generic tool never bypasses a rule on a specific action. REST paths must be plain: dot segments, encoded dots or slashes, `//`, `?` or `#` in the path and absolute URLs are refused (query goes in `params`), so the checked owner is always the fetched one. The **Test this call** box shows the verdict for any REST path or GraphQL document without sending it.

The same tab holds the **cache TTL** (30 s by default) and the **Forbid direct use of gh/curl/raw GitHub** checkbox, which adds an instruction to every agent's system prompt and tool descriptions to use the `github_*` tools. It is a soft rule, not a sandbox. The instruction says the `github_*` tools win over a project AGENTS.md that allows `gh`, unless you explicitly ask for `gh`. On Paseo 0.16 it is saved in the system prompt when an agent is created, so only agents created after you turn it on get it; from 0.17 it is also added each time a session opens. With the Client API on, gh and git can still go through the plugin. The Behaviour card warns when a forbid rule is on while the Client API, or its per-session setup, is off.

The **Block gh/curl commands (hard)** checkbox (off by default) goes further than the soft rule: when an agent asks permission to run a shell command that runs `gh`, or `curl` or `wget` against github.com, api.github.com or githubusercontent.com, the plugin denies the request with a message that points to the `github_*` tools and says not to retry. It matches command words after pipes, `&&`, `;`, subshells, env prefixes, `sudo` and `bash -c`, so `git` and `grep gh` pass. Denials appear in the Activity tab as `hard rule`. Its limits: it only sees commands the agent raises a permission request for, so an agent in a bypass or auto-approve mode never triggers it; it is pattern matching, not a sandbox, so a script file or a command built at run time gets through. For a real block, add network or egress rules on the daemon machine.

### 4. Webhooks and wake-ups (optional, Auth tab)

Off by default. With it off, nothing listens and reads stay fresh by TTL and ETag revalidation as before.

1. Open a saved GitHub App and press **Generate** under *Webhook secret*. The value is shown once; it is stored only in `secrets.json` (mode 0600) and the screen only ever learns "set" or "not set".
2. In the Auth tab turn on **Receive GitHub webhooks**, pick a port (default 8787) and a bind address (default `0.0.0.0`, every interface, as needed behind a Kubernetes Service or a tunnel in another container; set `127.0.0.1` to keep it on this machine when the tunnel or proxy runs on the same host). Every delivery still needs a valid per-App signature, so do not expose `/healthz` publicly.
3. In the GitHub App's settings set the Webhook URL, the same secret, content type `application/json`, and, under *Permissions and events*, subscribe the App to these events: `check_run`, `check_suite`, `issue_comment`, `merge_group`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `push`, `release`, `status` and `workflow_run` (optionally `issues` and `pull_request_review_thread`, which only refresh the cache). The App needs read access to Pull requests, Issues, Checks, Actions, Commit statuses, Contents and Metadata for GitHub to send them; `merge_group` needs a merge queue on the repository.

**GitHub needs a public URL.** The listener is at `http://<this machine>:<port>/webhook` (or the address you bound) on the daemon machine; the plugin does not create a tunnel. Put a tunnel or reverse proxy in front of it (for example `cloudflared tunnel --url http://127.0.0.1:8787`) and give GitHub that public address ending in `/webhook`. `GET /healthz` answers `ok`.

What the listener accepts: only `POST /webhook` (bodies up to 1 MiB) with a valid `X-Hub-Signature-256` (HMAC-SHA256 over the raw body, constant-time compare). Every App's secret is tried; the App that matches signed it, and the event's owner must be one that App serves (its organization and extra owners, or the owners only the default App serves), otherwise `403` with no detail. `ping` and events the plugin does not use answer `200` and do nothing. A repeated `X-GitHub-Delivery` id is dropped. The Auth tab shows whether it listens, the last delivery time and counters (accepted, ignored, duplicates, bad signature, wrong owner). With the listener on, the Overview tab also shows events received, delivered to a subscriber (woke at least one agent, counted once per event), ignored (accepted with no subscriber, so it only refreshed the cache; also pings and event types the plugin does not use) and rejected (bad signature, wrong owner, repeated delivery), with a per-minute chart of the last 30 minutes. Counters reset when the plugin restarts. Secrets, payloads and signatures are never logged.

**Fresh cache.** An accepted event drops the cached reads it makes stale: pull request, issue, comment, review, commit, check and workflow reads of that repository, its repository page, GraphQL and search answers (a push drops the repository). It invalidates rather than patches. A read racing with an event can still store the old answer until the next event or the TTL; ETag revalidation remains the fallback.

**Wake-ups.** `github_subscribe` lets an agent say "wake me when X". A subscription has a `repo`, at least one of these `events`, and optional filters:

| Event | Fires when | Filters that make sense |
| --- | --- | --- |
| `checks_completed` | a check run, check suite, workflow run or commit status finished, with or without a PR | `sha`, `branch`, `tag`, `workflow`, `conclusion`, `pr` |
| `review_submitted` | a PR review was submitted | `pr`, `conclusion` (`approved`, `changes_requested`, `commented`), `mentions` |
| `comment_added` | a comment on an issue, PR or PR review | `pr`, `mentions` |
| `pr_opened`, `pr_merged`, `pr_closed` | a PR was opened or reopened, merged, or closed unmerged | `pr`, `branch` (the base branch) |
| `pr_auto_merge` | auto-merge was enabled or disabled | `pr`, `conclusion` (`enabled`, `disabled`) |
| `merge_queue_checks_requested` | a merge queue group started | `pr`, `branch` |
| `merge_queue_destroyed` | a merge queue group ended | `pr`, `branch`, `conclusion` (`merged`, `invalidated`, `dequeued`) |
| `push` | a branch or tag was pushed (not deleted) | `branch`, `tag`, `sha` |
| `release_published` | a release was published | `tag` |

Filters: `repo` and `events` always; `conclusion`, `branch`, `tag`, `workflow` and `mentions` must all match when given; `pr` and `sha` are an either-or (an event for that PR or that commit), and `sha` applies to `check_run`, `check_suite`, `workflow_run` and `status` events too. `branch` and `tag` accept a trailing `*` as a prefix (`v*`); a `branch` filter never matches a tag push and a `tag` filter never matches a branch push, but a workflow run only names its ref, so there either one matches by name. `workflow` is the workflow, check run or status context name (case-insensitive, exact). `mentions` is a list of strings (`@codex`): the comment or review text must contain one, case-insensitively, and it is matched on the webhook payload only, with no GitHub call; the text is never put in the prompt. Typical waits: main CI by commit (`checks_completed`, `sha`), main CI by branch (`branch: main`, `workflow`), a tag build (`checks_completed`, `tag`), a merge queue (`merge_queue_destroyed`, `pr`, `conclusion: ["merged"]`).

One-shot by default, `persistent` keeps firing. It expires after 6 hours by default; `ttl_hours` (for example 24 for a CI wait) sets it up to 168 hours (7 days); at most 20 per agent. Subscriptions are kept in `subscriptions.json`, tied to the agent, and listed (with Unsubscribe) in the Activity tab. When an event matches, the agent gets a short prompt through the Paseo SDK (`paseo.agents.ref(id).send(...)`, steering a running turn rather than interrupting it) with the event, repository, PR, branch or tag and a hint to read details with the `github_*` tools. The only GitHub text in it is a title and a ref name, each cut short, on one line and quoted; comment and review bodies are never sent. Wake-ups are limited to 6 per agent per minute, and the subscriptions of an archived or missing agent are dropped. The `subscribe_events` action is in the PR workflow and Full presets and denied in the Read-only preset (it changes nothing on GitHub, but it makes the plugin prompt the agent; allow it with a rule if read-only agents need it). Note that a pull request has one `checks_completed` event per finished check suite, so use a `conclusion` filter or re-check with `github_checks` after the wake-up.

### 5. Client API for gh and git (optional, Auth tab)

For tools that are not the `github_*` tools: the `gh` shim of a lab image and `git fetch` / `git push` over HTTPS. In the Auth tab turn on **Serve the client API** (port `8788`, bind `127.0.0.1` by default). It is a separate server from the webhook listener: it is never reachable through the webhook tunnel, serves only `/v1/*` and `/healthz`, and with no token answers loopback peers only and refuses to start on another bind address. Optionally generate a bearer token (shown once, stored in `secrets.json`). The git credential helper is added after the machine's own helpers (it does not replace them: where they have a credential they win and the policy does not gate git) and only when a GitHub App is configured; it never blocks git, it answers nothing when it cannot issue a token.

- `GET|POST|PATCH|PUT|DELETE /v1/rest/{path...}` and `POST /v1/graphql` (with `X-Proxy-Repo`) run the same pipeline as the tools: owner allowlist, policy, per-owner App, rate limits, cache, activity log. A denial is `403 {"error":"policy_denied","rule":...,"action":...,"message":...}`.
- `POST /v1/git-credential` answers `https://github.com/<owner>/<repo>` with `x-access-token` and an installation token of the App serving the owner, limited to that repository: read-only unless the policy allows Write file and Create branch there. The helper protocol cannot tell a fetch from a push, so the policy decides.
- Workflow file pushes require a per-command request with `GH_PROXY_WORKFLOW_WRITE=1 git push`. In **Policy → Git workflow writes**, the repository filter defaults to an empty denylist and can be switched to an allowlist. See [Git workflow writes](docs/client-api.md#git-workflow-writes).
- The git credential helper (`server/git-credential-helper.mjs`, embedded in the plugin and written to its data directory as `git-credential-helper.mjs`) is the git credential helper. With **Use in new agent sessions** on (default), new sessions get `GH_PROXY_URL`, `GH_PROXY_TOKEN` and, when a GitHub App is configured, the git configuration through `GIT_CONFIG_*`: the plugin helper goes first (so the policy decides read or write) and the machine's own github.com helpers are kept after it as fallbacks. It affects only sessions opened afterwards, and is independent of the soft and hard rules (those are about raw access; this path goes through the policy).

Details, the routes, what the lab image needs and what differs from the old Go proxy: [docs/client-api.md](docs/client-api.md).

## Tools

Related operations are grouped behind one tool with an `operation` input (for example `github_actions` or `github_releases`), so an agent sees about thirty tools rather than a hundred. Each operation states its own action, so one tool can need `read` for one operation and `manage_actions` for another. `docs/gh-parity.md` maps every `gh` command to a tool.

| Tool | What it does | Action |
| --- | --- | --- |
| `github_pr_evidence` | Optional host integration only. Verifies a host-assigned PR step with fresh GitHub App reads. The default plugin does not offer this tool. |
| `github_policy` | What you may do on a repo (every action allowed or denied, with the reason) and the active rate-limit state. | — |
| `github_repo_info` | Numeric repository ID, details, raw permissions and permission evidence. Optional readme and languages. | `read` |
| `github_list_branches` | List branches. | `read` |
| `github_delete_branch` | Delete a branch. | `delete_branch` |
| `github_list_prs` | List pull requests. | `read` |
| `github_get_pr` | One pull request with merged, auto_merge and verified merge_queue state. Include paged files, commits, paged reviews with commit IDs, comments, threads or the raw diff. Request files and diff separately. For files, follow files_pagination.next_page from page 1 with fixed per_page and unchanged head and base pins. Match the distinct filenames to changed_files. A large response may omit patch previews or the PR body (patches_omitted, body_omitted). Shortened previews carry patch_truncated. [Reviewed queue reads](#reviewed-merge-queue) allow reviews only. | `read` |
| `github_create_pr` | Open a pull request. | `create_pr` |
| `github_update_pr` | Edit, close or reopen a pull request. | `update_pr` |
| `github_pr_manage` | [Enqueue a reviewed head or roll it back](#reviewed-merge-queue), manage auto-merge, mark ready or draft, update the branch, request reviewers, reply or resolve review threads. | read and merge for enqueue/dequeue. Other operations use update_pr, merge, comment or review |
| `github_merge_pr` | Merge a pull request; pass sha to refuse if the branch moved. | `merge` |
| `github_review_pr` | Approve, request changes or comment, with optional line comments. | `review` |
| `github_comment` | Comment on an issue or pull request. | `comment` |
| `github_edit_comment` | Edit or delete an issue, pull request or review comment. | `update_pr` |
| `github_list_issues` | List issues. | `read` |
| `github_get_issue` | One issue, optionally with comments. | `read` |
| `github_create_issue` | Open an issue. | `create_issue` |
| `github_update_issue` | Edit, close or reopen an issue or PR; set, add or remove labels and assignees; lock or unlock. | `update_pr` |
| `github_checks` | Check runs and commit status of a ref or pull request. | `read` |
| `github_commits` | List commits, get one (files or raw diff), compare two refs. | `read` |
| `github_publish_commit` | [Publish a reviewed commit](docs/reviewed-publication.md) from a private workspace export to an absent topic or advance an open same-repository PR from its exact reviewed head. Status reads the receipt. | read, generic_api_read, plus write_file, create_branch and generic_api_write for publication. PR updates also require update_pr |
| `github_contents` | Read files and directories, list file paths in pages, write or delete files, or create a branch. For tree pages, keep the same repo and pass tree_sha as ref and next_offset as tree_offset until next_offset is null. Each page is marked truncated when the tree spans multiple pages. Check the combined count against total_paths. | read, write_file or create_branch, by operation |
| `github_search` | Search issues, PRs, code, repos or commits. Needs a repo, org or user scope. | `read` |
| `github_releases` | List, get, create, edit, delete releases; delete an asset. | read or manage_release, by operation |
| `github_actions` | Workflows, runs, jobs, the end of job logs, artifacts and caches; re-run, cancel, dispatch, enable, disable, delete. | read or manage_actions, by operation |
| `github_labels` | List, get, create, edit, delete repository labels. | read or manage_labels, by operation |
| `github_repo_manage` | Create or fork a repository, edit its description, homepage, topics or default branch, sync a fork. | create_repo, edit_repo or merge, by operation |
| `github_repo_config` | Rulesets, branch protection, environments, deploy keys, secret names, variables; set or delete variables, delete secrets. `branch_rules` returns an array or `{"status":"plan_unavailable","message":"…"}` when GitHub requires a plan upgrade or public visibility. | read or manage_variables, by operation |
| `github_account` | Users, organizations, members, teams, repositories of an owner, your account and organizations, notifications, mark as read. | read or manage_notifications, by operation |
| `github_gists` | List, get, create, edit, delete gists. | read or manage_gists, by operation |
| `github_project` | List and view GitHub Projects (v2), list items; add an item, set a field. | read or manage_project, by operation |
| `github_subscribe` | Ask to be woken by a GitHub event instead of polling: subscribe, list, unsubscribe. Needs the webhook listener. | subscribe_events (subscribe only) |
| `github_api` | REST or GraphQL for what the others do not cover. REST GET accepts URL-encoded inline key=value pairs such as `/repos/owner/name/pulls?state=open`. Nonempty `params` override matching keys. | generic_api_read / generic_api_write + the specific action |

Where optional, `repo` defaults to the agent's working directory (`origin` remote).

### Reviewed merge queue

Start with `github_get_pr` and `reviewed_queue=true`. Only `reviews` may be included. Save the top-level `queue_binding` and compare it on every page, subsequent read and receipt. This nonsecret fingerprint identifies the local configuration entry, App ID and installation ID. It grants no permissions. Exactly one active GitHub App must explicitly serve the owner. The CLI, default-only mappings and credential fallback are excluded.

For admission, require `mergeable=true` on the reviewed PR. A blocked PR can report `true`, `false` or `null`. Stop on false, unknown, conflicting evidence or enabled auto-merge. The reviewed read never changes auto-merge.

Read CI with `github_checks` using the explicit `repo`, full approved head SHA as `ref` and saved `queue_binding`. Check the returned pins and evaluate every row. `complete: true` confirms inventory completeness only. When `statuses_present: false`, the pending aggregate reflects an empty status list. Check runs and required contexts still matter. The read stops on partial data, conflicting commit or check links, pagination, more than 100 rows in either inventory, or oversized output.

Use `github_pr_manage` after review, checks and approvals on the exact head. Both queue operations require `read` and `merge`, the saved `queue_binding`, an explicit `repo`, PR `number`, target branch `base` and the full 40-character lowercase head `sha`. Use an open, ready, same-repository PR targeting a branch with a queue. Auto-merge must be off.

- `enqueue` requires an unqueued PR. It passes the verified PR node ID and `expectedHeadOid` to `enqueuePullRequest` for an atomic head check. Save `queue_entry_id` from the fresh post-mutation readback. It must match the entry returned by the mutation.
- `dequeue` is an explicit rollback. Supply the same inputs and that `queue_entry_id`. The same agent and workspace must have a matching verified enqueue in this plugin runtime. One attempt consumes the record. GitHub removes by PR ID only. A replacement entry or head change can race the request, so dequeue is **not atomic**. The result identifies the entry observed before removal.

Both operations check the repository, PR, head, target branch and tip, queue and membership before and after the write. A queued result confirms membership at readback. Keep monitoring the merge separately. On a denial, changed state or incomplete evidence, stop. A dispatched write may have taken effect. Reconcile independently without retrying or switching credentials. These operations never enable auto-merge or merge directly. Legacy `auto_merge` and `disable_auto_merge` remain separate.

#### Verify a queue entry and reviews

`github_get_pr` uses `read` alone. It fetches fresh PR, queue and requested review data through the active source without cache, redirects, retries or fallback. Keep `reviewed_queue=true` to require the same App path. Compare `merge_queue.queue_entry_id`, `merge_queue.queue_id`, `pull_request_id`, repository IDs, PR number, branch names and both SHAs with the enqueue receipt. A different entry at the same position is a replacement. A read grants no rollback authority. Stop on `UNKNOWN`, missing fields, any mismatch or an error.

For a confirmed merge, require a closed PR with explicit `merged=true`, a valid `merged_at` and the actual `merge_commit_sha`. Compare the target and head to the approved pins. Partial evidence or conflicting merge fields stop the read. The proxy omits the test merge SHA on an open PR.

Use `include: ["reviews"]` with `page` starting at 1 and a fixed `per_page` (1–100, default 100). The `reviews` array retains each review's user, state, body and submission time and adds `id` and the original `commit_id`. Compare that SHA with the exact reviewed head. Earlier reviews can belong to other commits. Supplied review links must identify the same PR and review. Every pagination link, including the last, must name this PR’s reviews with the same page size and no extra filters.

`reviews_pagination.complete` is true only when this response contains the whole history. For multiple pages require `page_complete` on each page, follow each `next_page` in order, and check unchanged PR pins, unique review IDs and consistent `last_page` values. Stop on missing or conflicting evidence. A short final page has `has_more: false`. A full page without a next link has `has_more: null` and needs an earlier explicit matching last page. Pages are separate observations. A clipped result cannot certify reviews.

### Installation diagnostics and repository permissions

Generic REST calls cannot use App JWTs. The Proxy refuses App-only installation lookups and management requests before it checks the cache or selects a token. An authorized administrator can use **Auth → Test connection** for a configured App. This separate check covers that App and installation. It cannot certify a particular repository write. The settings picker retains its installation-token lookup at `/installation/repositories`.

`github_repo_info` preserves the returned `permissions` value, including any extra fields. A missing value stays absent. The additional `permission_evidence.repository_push` is `denied` for explicit false in that response, `reported_true` for explicit true and `unknown` otherwise. It describes the repository response only.

`served` distinguishes a new body (`upstream`), a reused body (`cache`), a previously stored body validated by a conditional request (`revalidated`) and an older rate-limit fallback (`stale`). `request_source` identifies the source type of an upstream or validation request and is null for cache and stale results. Neither the age of the original grant nor the identity behind the body is verified. `identity_verified` remains false. `installation_grants` and `publisher_write` remain unknown. A grant shown in App settings and an allowed local policy also leave effective publication capability unverified.

## How a call is handled

1. Owner allowlist, then policy (denials name the rule and reason).
2. Cache: fresh within the TTL → served locally. Otherwise a conditional request with `If-None-Match`; a `304` costs no rate limit and restarts the clock.
3. Auth source: the active one, then the other if fallback is on. With Apps, the App is chosen by the owner of the call (the App claiming it, else the default App); a call spanning owners of two Apps is refused. A credential that is rate limited is skipped until its reset.
4. Rate limit: upstream searches share a queue across agents per credential. The proxy spaces regular searches by at least 3 seconds and code searches by at least 7 seconds. These are local pacing intervals. GitHub's authenticated limits are 30 and 10 requests per minute, respectively. Primary exhaustion pauses its resource bucket. Secondary or unspecified throttles pause the credential. With nothing left to try, the proxy serves a stale cached answer or returns a retry time. Activity details retain the upstream status and rate-limit headers, including when fallback succeeds.
5. Writes invalidate the cached reads of that repository, and so does a verified webhook event for it (see Webhooks). Cached answers are keyed by credential (`gh` or the App), so an answer fetched with one identity is never served to another.

### Optional embedding interface

A trusted host can use [the shared tool registry](docs/adrs/2026-12-24-shared-tool-registry.md) to receive complete bytes for previously authorized repository GETs through `github_api`. The host supplies authentication and durable claims. The default installation exposes no client port. Agent tools and the optional PR evidence controller keep their existing interfaces.

## Website

`website/` is a static site (home, getting started, how it works, reference) published to GitHub Pages by `.github/workflows/pages.yml` when `website/**` changes on `main`. It needs Pages enabled with source "GitHub Actions" in the repository settings. No custom domain is configured; the canonical URLs in the pages and sitemap use `https://lerenn.github.io/paseo-github-proxy/`.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run lint   # typecheck + mobile audit
```

Tests mock GitHub and `gh`; no network and no real credentials are used. See [AGENTS.md](AGENTS.md) and [docs/](docs/).

## Known limits

- Plugin tools reach agents through Paseo's agent-tool mechanism (`defineAgentTool`), which Paseo exposes to the agent as MCP tools.
- The soft rule cannot stop an agent that has a shell from running `gh`; it is an instruction.
- The hard rule only sees permission requests (nothing in bypass mode) and matches command text; it is not a sandbox. Block egress to GitHub on the daemon machine for a real block.
- GraphQL scoping is best effort: it checks the repo you pass and `owner:` literals in the query; node-ID queries are refused unless every owner is allowed.
- Webhooks need a public URL that you provide. Wake-ups need the plugin to hold a Paseo SDK handle: it takes one from the first session open or screen request after a daemon restart, so an event arriving before that is not delivered to the agent (its subscription is kept).
- The client API serves the routes `gh` needs, not the old proxy's dataset routes or `/v1/watch`; git write tokens cannot be limited to branches (see docs/client-api.md).
- Activity and counters are in memory (reset on plugin restart); config and cache persist.

### Workspace-free Playbooks dependency reads

The optional [deferred-start service](docs/client-api.md#playbooks-deferred-start-service) lets an operator-installed check read PR dependency evidence through GitHub Proxy before a workspace exists. It uses a dedicated loopback bearer and the existing GitHub read policy.

Scripts can [watch GitHub events](docs/client-api.md#script-watches) through
the client API using a one-shot SSE subscription. This requires the webhook
listener and the `subscribe_events` permission.
