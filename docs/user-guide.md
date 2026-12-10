# Taskfeed user guide

[Back to the project overview](../README.md)

Taskfeed is an OpenCode V2 plugin. It discovers GitHub issues that an authorized developer has explicitly marked ready, runs them through an existing native OpenCode agent, isolates each execution in a Git worktree, publishes a pull request when enabled, and synchronizes decisions and results back to GitHub. Flowgraph workflow execution is available as an experimental opt-in.

Taskfeed is not another coding harness, agent platform, model provider, SDLC engine, or dashboard. It brings your existing agents, models, permissions and workflows to work that already exists in GitHub.

- npm package: `@alvarolorentedev/opencode-taskfeed`
- Current release: `0.7.1` (GitHub API consumption and rate-limit stabilization)
- License: Apache 2.0
- OpenCode V2 plugin APIs are the integration boundary

> The native workflow is stable and works without Flowgraph. Flowgraph remains experimental and is not production-ready.

> Worktrees provide file isolation, not a security sandbox. Native OpenCode permissions remain authoritative.

## What it does

1. Discovers open GitHub issues carrying the configured ready label.
2. Verifies that the ready label was applied by a configured enqueue user.
3. Claims the issue with Taskfeed status labels.
4. Creates an isolated Git worktree and a deterministic Taskfeed branch from the latest fetched configured remote base commit. Only an explicit `workspace.local_only: true` uses the canonical checkout's current branch without fetching.
5. Starts the configured existing native OpenCode agent in that worktree. Flowgraph workflows are an experimental opt-in.
6. Tracks the native session (or experimental Flowgraph run), permission blockers, timeouts and recovery.
7. Saves the candidate commit for publication. Outstanding tracked changes require attention, and untracked output stays local.
8. When publication is enabled, pushes only the Taskfeed-owned branch and creates or reuses a pull request.
9. Publishes an exact-commit review gate for manual delivery or starts an independent review for autonomous delivery.
10. Applies authorized decisions or requests rework. Autonomous delivery asks GitHub to merge the reviewed commit once the configured branch requirements are met.
11. Posts the result to GitHub and updates Taskfeed labels.

Taskfeed never calls an LLM to poll, schedule, prioritize, synchronize, validate approvals or reconcile state.

## What it is not

- It does not define agents, models, prompts, provider credentials or permission policies.
- It does not provide a separate workflow engine or interpret a Flowgraph graph.
- It does not run a web dashboard, hosted service, broker or database server.
- It does not create GitHub Actions or infrastructure.
- It does not monitor repositories that OpenCode has not opened/activated.

## Requirements

- OpenCode V2 (`opencode` 2.3.x or later) with OpenCode's own provider/model access.
- `git`, a GitHub token (`GITHUB_TOKEN` or `GH_TOKEN`), or a Git credential helper for `github.com`. No GitHub CLI is required.
- Bun for plugin development and packaging. OpenCode loads TypeScript plugin source with Bun.
- Node.js 20.19+ to run the Vitest suite (the plugin itself runs inside OpenCode).
- Optional experimental: `@alvarolorentedev/opencode-flowgraph` for workflow execution. It is not required.

## Install

Install the stable version through OpenCode's plugin configuration. A published install can be global:

```jsonc title="~/.config/opencode/opencode.jsonc"
{
  "plugins": [
    "@alvarolorentedev/opencode-taskfeed@0.7.1"
  ]
}
```

Or project-local:

```jsonc title="opencode.jsonc"
{
  "plugins": ["@alvarolorentedev/opencode-taskfeed@0.7.1"]
}
```

The stable `latest` channel is available; pin `@0.7.1` as above or omit the version suffix to follow it. A first-run configuration example is in [`examples/playground`](../examples/playground); use the current plugin version above instead of older example pins.

For a local checkout:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-taskfeed"]
}
```

**Important:** Taskfeed creates worktrees. OpenCode loads plugins per location, including a worktree. The Taskfeed and optional Flowgraph plugin entries must be visible from worktrees. Install them globally, or commit the `opencode.jsonc` (and optional `.flowgraph/` files) so each worktree sees them. If the plugin is not available at the worktree location, Flowgraph execution fails closed. Taskfeed's scheduler always runs from the canonical checkout; worktree instances are observers and Flowgraph RPC workers.

Restart OpenCode after changing plugin configuration. The TUI part is loaded from the same package.

## Quick start

1. Authenticate GitHub:

```sh
export GITHUB_TOKEN=...
# or configure a Git credential helper for https://github.com
```

2. Add Taskfeed configuration at the repository root:

```yaml title=".taskfeed.yaml"
version: 3

source:
  repository: auto
  labels:
    - agent-ready

execution:
  type: agent
  name: build

scheduler:
  enabled: false
  poll_interval_seconds: 60
  concurrency: 1

workspace:
  base_branch: main

limits:
  max_attempts: 2
  max_feedback_iterations: 3
  execution_timeout_seconds: 14400
  retry_backoff_seconds: 30

approvals:
  mode: human
  authorized_users:
    - your-github-login
  enqueue_users:
    - your-github-login

delivery:
  mode: manual

publication:
  enabled: false
  remote: origin
  branch_prefix: "taskfeed/"
```

3. Start OpenCode in the canonical repository and open `/taskfeed` in the TUI. Enable automation explicitly, and enable `publication.enabled` once the repository and identities are verified. If this is a headless server, activate the location once and disable location idle eviction as described below.

4. Create an issue and apply the ready label **from an authorized enqueue user**:

```sh
gh issue create --title "Fix connection timeout" --body "..."
gh issue edit <number> --add-label agent-ready
```

The label alone is not authorization. Taskfeed checks the current issue labels and the latest active label event in the issue timeline, and requires the actor to be in `enqueue_users` (which defaults to `authorized_users`). Removal withdraws authorization; removal and reapplication are revalidated immediately before a durable job is created. The actor, label event IDs and timestamps are persisted with the job. After admission, Taskfeed consumes the label and reloads context without requiring it again.

5. The execution commits its intended changes. With publication enabled, Taskfeed pushes the saved commit and creates or reuses its pull request. Publication failures preserve the candidate for Continue. With publication disabled, the job completes locally.

## Task dependencies

An issue body can declare prerequisites on their own lines:

```text
Depends on: #12, #14
```

- References are issue numbers in the same configured repository. Multiple `Depends on:` lines are combined and deduplicated, with a limit of 20 references per issue.
- An empty list, `#0`, a URL, `owner/repo#N`, or any other token makes the declaration invalid. Taskfeed keeps the job queued and reports the invalid declaration instead of ignoring it.
- Dependency text is untrusted issue data. It never grants authorization, enqueues a prerequisite, or instructs an agent.
- Self-dependencies and cycles among reachable open declarations are reported. Traversal is bounded and stays within the configured repository.
- Issues without a declaration are scheduled exactly as before.

Taskfeed refreshes dependency evidence on the configured routine GitHub synchronization interval and reuses same-repository dependency snapshots across jobs. The `/taskfeed-refresh` server command forces an immediate coordinated re-read; the TUI `/taskfeed refresh` only asks the scheduler to poll sooner. A temporary GitHub failure keeps the job waiting; it never counts as completion. A prerequisite satisfies a dependency only when it is closed and one of these completion rules holds. "Closed successfully" means closed as completed or legacy closed without a state reason:

| Prerequisite state | Satisfies? |
|---|---|
| Open, reopened, missing or inaccessible | No |
| Closed as not planned or duplicate | No |
| Closed with an unrecognized, reopened or otherwise unresolved state reason | No |
| Closed successfully with a pull request recorded by its own Taskfeed gate or publication that is freshly verified as merged in this repository with matching number and URL | Yes, even when its Taskfeed job is not completed |
| Closed successfully with recorded Taskfeed pull requests, none freshly verified merged, including any that is missing, unverifiable, not merged, or no longer matches the recorded repository, number or URL | No |
| Closed successfully with no recorded Taskfeed pull request and a live, same-repository timeline cross-reference that is merged | Yes |
| Closed successfully with no recorded Taskfeed pull request, timeline cross-references exist but none is merged | No |
| Closed successfully with no recorded Taskfeed pull request, no timeline cross-references, and no non-completed Taskfeed job for that issue | Yes: explicitly closed non-code or manual completion |

A pull request recorded by the prerequisite's own Taskfeed gate or publication is authoritative. Taskfeed re-fetches it and requires the same repository, number and any recorded URL; a merged timeline cross-reference cannot override it, because an incidental merged link does not prove the recorded implementation was integrated. Only when no Taskfeed pull request is recorded does Taskfeed fall back to live same-repository timeline cross-references. Foreign links are ignored. A label, including `agent-completed`, or a Taskfeed job status alone never proves a merge. A closed issue with a verified merged recorded pull request still satisfies even when its Taskfeed job is not completed; a closed issue whose recorded pull request is not merged never does.

While waiting:

- the job stays `queued` and consumes no execution capacity, attempt or retry backoff;
- it does not block unrelated eligible jobs, and its ready label and admission evidence stay intact (no reapplication is needed);
- `queueReason` in the TUI, status output and desktop app lists the blocking issue numbers and reasons;
- edits to the declaration apply while queued, but active, paused, review, blocked or failed work is never restarted by a dependency edit;
- explicit dispatch refuses with the waiting reason; no priority setting overrides an unmet dependency;
- Taskfeed never closes, merges, labels or authorizes a prerequisite issue.

## GitHub labels

Defaults:

| Label | Where Taskfeed applies it | Meaning |
|---|---|---|
| `agent-ready` | Issue | Authorized scheduling signal. |
| `agent-running` | PR | Preparing, implementing, reworking, or integrating. |
| `agent-review` | PR | Review or approval is required. |
| `agent-blocked` | PR | Execution, publication, or recovery needs intervention. |
| `agent-completed` | Issue | Delivery or successful no-change completion. |

Before a PR is associated, including on local-only jobs, the issue can carry operational labels. Once the draft is associated, Taskfeed removes those labels from the issue and projects the job state on the PR. Taskfeed clears operational labels from merged or cancelled PRs. Product and priority labels are preserved. Editing an operational label does not control execution. Label names can be overridden under `source.status_labels`.

### Task priority

Priority labels are optional and fixed. They are not configuration keys, and Taskfeed never creates or removes them:

| Label | Meaning |
|---|---|
| `priority-high` | Highest dispatch priority. |
| `priority-normal` | Default when no priority label is present. |
| `priority-low` | Lowest dispatch priority. |

Priority only changes the order in which queued jobs are dispatched: high, then normal, then low. Within one priority, jobs keep their durable admission order (creation time, then the stable task key). A label change is read during normal bounded GitHub polling and also once when dispatch capacity becomes available, immediately before Taskfeed orders the next dispatch; nothing extra is read while capacity is full. It affects the issue's next eligible dispatch; Taskfeed never preempts or restarts running work. Priority labels never grant enqueue authorization and never bypass retry backoff, blockers, paused/disabled automation, concurrency or capacity limits. If several priority labels are present, the highest wins and Taskfeed reports a warning. Existing jobs without a priority are treated as normal, and the job status views show the effective priority.

## External decisions

Taskfeed publishes the implementation summary, verification evidence and final review gate on the associated pull request. Post commands from the gate in the PR conversation:

```text
/taskfeed approve <gate-id> <revision>
```

```text
/taskfeed request-changes <gate-id> <revision>

Explain the required change.
```

Only configured `authorized_users` can submit review decisions. Each decision binds the job, verified PR, gate ID, revision and exact candidate SHA. Taskfeed fetches the live PR before accepting or forwarding a decision and checks that its head still matches the open gate. Comments must have valid, exactly matching creation and modification timestamps. Stale, duplicate, malformed, unauthorized, edited and pre-gate commands are rejected. Ordinary PR conversation and GitHub code review comments do not trigger work. Resolve Flowgraph human gates in Flowgraph.

Use the issue for requirements, feedback and label-based intake. Use the dashboard for execution progress and diagnostics. The linked PR carries implementation discussion and Taskfeed controls once it exists. Previously accepted decisions are recovered from their original comment locations.

GitHub comments are attributed to an account, not to a human or bot behind that account. If ChatGPT and a developer share one GitHub identity, GitHub cannot distinguish them. Authorization is an explicit delegation to that identity.

## Native agent execution

`execution.type: agent` uses an existing OpenCode agent by name. Taskfeed verifies the agent exists and is selectable, but never defines or modifies it. The agent's native model, tools and permission rules remain authoritative.

Taskfeed creates a native session in the isolated worktree with session-scoped restrictions for external directories, `.taskfeed.yaml` and `.taskfeed/**`. It never answers a permission request automatically. A pending native permission becomes a visible blocker and retains execution capacity; the developer must resolve it in OpenCode.

Completion criteria are explicit:

- the native session outcome is `succeeded`;
- no native permission is pending;
- no idle-hook background work remains;
- the worktree exists and is clean;
- a publication artifact exists when external review is requested.

Idle alone is not success. If a provider or outcome cannot be proven, the job is blocked rather than silently replayed.

## Remote publication

Publication is opt-in:

```yaml
publication:
  enabled: true
  remote: origin
  branch_prefix: "taskfeed/"
  # base_branch: main
```

Taskfeed fetches the authorized base branch, creates an assigned worktree, and opens a linked draft PR with an empty commit before starting execution. The branch and PR stay assigned through retries, review, rework and delivery. Taskfeed checks the exact remote head, scans outgoing history, and publishes only committed changes.

After successful implementation, Taskfeed updates the PR description with the summary and verification evidence, promotes the draft, and opens review for the exact published SHA. Rework updates that same PR and opens a fresh gate. Validation-only rework can keep the same candidate SHA and publish new evidence. If initial execution produces no content changes, Taskfeed closes the draft and completes the job without a merge. Failed execution keeps the draft or existing PR available for recovery. Confirmed cancellation closes the PR and preserves local work. An explicit retry can reopen the same verified PR.

Both execution modes complete locally when publication is disabled. Delivery failures preserve the candidate for retry. Manual delivery is the default. With `delivery.mode: autonomous`, Taskfeed merges only after approval and integration and only when GitHub reports the PR ready. Without an integration agent, behind or conflicted PRs require intervention. Autonomous approval requires `approvals.mode: autonomous` and the configured integration agent.

Flowgraph owns workflow execution and provider gates. Taskfeed applies the same publication lifecycle to native and Flowgraph execution.

## Flowgraph integration (experimental)

Flowgraph is opt-in and experimental. The stable native workflow does not require it. Flowgraph human gates can expose content or commit review artifacts; Taskfeed blocks external review when the artifact cannot be verified. See the [integration guide](integrations.md#flowgraph-experimental).

Configure an existing workflow:

```yaml
execution:
  type: workflow
  name: development
```

Taskfeed uses Flowgraph's documented location-scoped RPC. It does not read Flowgraph storage or interpret the graph.

- The workflow is resolved and validated through Flowgraph at the assigned worktree, using the fetched remote base commit.
- Taskfeed pins the resolved workflow hash; retries and rework keep that pinned policy instead of following later main changes.
- Taskfeed activates the worktree location through the public OpenCode plugin/session APIs.
- A non-canonical Taskfeed observer proxy invokes Flowgraph RPC at that exact location, because server-plugin RPC is location-bound.
- The run session and every agent step session are checked against the worktree. Any mismatch cancels the run and blocks the job.
- Human gates and pauses are provider-owned. Taskfeed observes progression and never forwards a decision.
- If Flowgraph is unavailable, workflow jobs fail clearly; native execution is unaffected.

If the Flowgraph plugin or worktree workflow files are not visible from the worktree, Flowgraph execution fails closed with a clear error. This is a host configuration requirement, not a Taskfeed fallback.

## TUI

Run `/taskfeed` from OpenCode for the current project or `/taskfeed dashboard` for all registered projects on the connected server. The project view groups jobs into Queued, Running, Review, Needs attention and Done lanes. At narrow terminal widths, the TUI shows one lane at a time with all lane counts visible. The all-projects dashboard shows availability and automation state, global capacity, actionable job counts and a compact cross-project board of every ongoing job. The board is grouped by the same Queued, Running, Review and Needs attention lanes, labels each card with its project and repository, and shows integration as its own status. Use `f` to cycle the project filter, `left`/`right` to change lane, `up`/`down` to select a card and `enter` to open a project or verified job session. Select a project to open its Kanban board.

OpenCode Desktop shows the current project board in a native `Taskfeed` side-panel tab beside Files and Review. `Taskfeed Dashboard` opens the all-projects view in that panel. When either command is run from Home or a draft, the all-projects dashboard opens in a dismissible dock below the current view. The dashboard header names the connected server, so projects from different servers are never combined. The aggregate board filters by project and highlights one lane at a time on narrow widths, with compact lane tabs instead of horizontal overflow. If a project cannot be read, its counts remain unknown rather than zero and the other projects stay usable. Opening or closing a Taskfeed view does not enable or disable automation. When a native TUI or Desktop client connects, Taskfeed restores explicitly enabled and recoverable registered canonical projects without a slash command, session creation, or model call. Existing execution state is reconciled using its persisted session and attempt identity.

Remote plugin hosts that expose only RPC and session methods (OpenCode Mobile) open the board for the session's project, including Taskfeed worktree sessions, by resolving the canonical project from Taskfeed's location-scoped RPC. When the host also exposes its synced server project list, the dashboard reuses that list for the full cross-project aggregate and reads every project through Taskfeed's server-side inspection and overview RPC, so no GitHub scan runs per card. The list is the same host store the TUI reads as `data.project`: `list()` returns projects with `id`, `canonical`, `name` and `time.archived`, and `sync()` refreshes it. OpenCode Mobile host builds that construct server data without that store get the current-project board instead; exposing the existing `data.project` store on the host is the only change needed for the full aggregate there, with no new protocol. When the synced list is unavailable, the dashboard shows the current session's project with an explicit notice that other projects are unknown, not zero, instead of presenting unconfirmed totals. While the registry is loading or after its read fails, aggregate lane counts stay unknown (`?`) instead of zero; a successfully read empty registry shows zero. Server-wide used/limit capacity remains available. Because live change and reconnect events may never arrive, the visible dashboard and project board also re-read their state on a bounded interval and pause while the view is hidden; both `Refresh` actions remain available. If a read fails or returns another project's state, the last board stays visible but read-only until a validated refresh succeeds. Worktree validation and project inspection still run server-side; a reduced client never needs the native `location`, `project` or `worktree` namespaces.

Keys:

| Key | Action |
|---|---|
| `left` / `right` | Move between Kanban lanes |
| `up` / `down` | Select a card within the current lane |
| `enter` | Show or hide details for the selected card |
| `escape` | Close card details or return from a project board to its dashboard |
| `s` | Open the selected job's verified native session |
| `a` | Enable/disable automation (durable runtime override) |
| `p` | Pause/resume new scheduling; active jobs continue |
| `d` | Manually dispatch an eligible job |
| `x` | Cancel a job with confirmation |
| `t` | Retry safely; exhausted limits require the explicit one-extra-attempt confirmation and never reset the counter |
| `g` | Recover a blocked native job after proving no prompt, background work or permission is active |
| `z` | Delete a job record after showing its state, issue, session, worktree and retained capacity; ambiguous executions require a second administrative override |
| `e` | Explicitly re-enqueue a ready GitHub issue after its prior job record was removed |
| `c` | Clean up a clean, terminal worktree; branch/commits are kept |
| `f` | On the all-projects dashboard, cycle the project filter |
| `b` | Open the current project board from the all-projects dashboard |
| `r` | Refresh |

`/taskfeed on`, `/taskfeed off`, `/taskfeed pause`, `/taskfeed resume` and `/taskfeed refresh` are also available. Administrative commands are `/taskfeed maintenance`, `/taskfeed enqueue <issue-number>`, `/taskfeed reset preview` and `/taskfeed reset`. In headless or server sessions, OpenCode's location-scoped command catalog exposes `/taskfeed-status [issue-number]`, `/taskfeed-on`, `/taskfeed-off`, `/taskfeed-pause`, `/taskfeed-resume`, `/taskfeed-refresh`, `/taskfeed-resume-job <issue-number>`, `/taskfeed-recover <issue-number>`, `/taskfeed-retry <issue-number>`, `/taskfeed-cancel <issue-number>` and `/taskfeed-enqueue <issue-number>`. They return synthetic responses without model prompts; `/taskfeed` remains the interactive dashboard.

Both native interfaces control Taskfeed through the typed RPC. A worktree interface queues control requests through shared storage; the canonical scheduler owner executes them. No separate daemon or web dashboard is created.

## Headless operation

The scheduler is server-side and does not require the TUI to be open.

The one-second scheduler tick monitors local execution and capacity without automatically contacting GitHub. `scheduler.poll_interval_seconds` sets the routine GitHub synchronization interval for issue discovery, issue/PR reconciliation, priorities, dependencies and remote command discovery. Open approval gates are checked every 60 seconds when that interval is longer. Jobs in one repository do not accelerate discovery in another. Manual refresh requests immediate synchronization, subject to the shared cooldown. Taskfeed shares comment snapshots across approval and command readers, and historical terminal jobs do not each trigger a separate comment request.

Taskfeed coordinates GitHub request spacing and rate-limit cooldowns across projects and OpenCode processes on the same machine. It uses the GitHub REST API through Octokit with `GITHUB_TOKEN`, `GH_TOKEN` or a Git credential helper, respects GitHub reset and `Retry-After` information, and retries transient failures automatically. The project status and dashboard show known and estimated request counts by repository and operation, REST/GraphQL allowance when available, deferred operations and recent failures. Completed implementation evidence remains saved while publication waits for GitHub; resumption does not rerun implementation.

1. Set a durable location lifetime in project/global OpenCode config:

```jsonc
{
  "experimental": { "location_idle_timeout": false }
}
```

2. Start `opencode serve`.
3. Activate the project once through the API (creating a session is enough; no model prompt is needed):

```sh
opencode api POST /api/session \
  --data '{"location":{"directory":"/absolute/path/to/repo"}}'
```

If the project location is evicted, its plugins and scheduler unload. Taskfeed cannot retain an OpenCode location by itself. Keep the location loaded (`location_idle_timeout: false`) for persistent headless operation.

In headless operation there is no native client to restore registered projects. Activate each location through the API and keep it loaded with `location_idle_timeout: false`; Taskfeed cannot add a server-global startup hook or prevent OpenCode from evicting an idle location.

## Concurrency and ownership

- One scheduler owner per project/canonical checkout is elected with a file lease.
- The canonical checkout is the only scheduler owner; worktree instances are observers and Flowgraph workers.
- A stale owner checks the lease before dispatch and before forwarding approvals. If ownership is lost, it stops.
- Global execution capacity is shared across projects in the supported server boundary through file-backed capacity slots. It defaults to **1** and is configured with the plugin option `globalConcurrency`.
- The project's configured `scheduler.concurrency` is an additional project cap.
- Ambiguous executions retain capacity until proven inactive. Pending native permissions also retain capacity. Jobs awaiting external approval release capacity but retain their worktree.
- An approval that resumes execution acquires capacity first. If none is available, the decision is persisted and forwarded when capacity becomes available.

The supported ownership boundary is one local OpenCode server/user on one machine. Cross-host exactly-once execution is not promised.

## Recovery

State is durable in OpenCode's native plugin storage; scheduler/state locks and global capacity use private local files. On restart Taskfeed:

- reuses recorded sessions/runs and worktrees;
- adopts existing capacity obligations;
- never silently launches a duplicate when admission or outcome is ambiguous;
- persists an external decision admission before forwarding it, then reconciles instead of replaying after a crash;
- marks unproven executions blocked with an actionable message;
- never treats a deleted native session as inactive automatically; the explicit `o` TUI action re-confirms the missing session, checks the exact job/attempt for other discoverable executions and records that the developer accepted the remaining uncertainty;
- keeps dirty worktrees and branches;
- releases capacity only after confirmed completion/cancellation, confirmed cancellation, or proven pre-admission rejection. Provider waiting retains capacity.

## Job removal, maintenance and reset

`z` deletes the selected job record after displaying its status, GitHub issue, native session or Flowgraph run, worktree and retained capacity. A blocked or capacity-ambiguous job requires a second explicit administrative override. Taskfeed first checks the exact job and attempt for a discoverable active execution and refuses when one may still be running. Deletion removes the job record, issue index, pending decisions and controls, review gate and Taskfeed-owned status labels when GitHub is reachable. It releases only that job's token+generation-fenced capacity reservation. Git branches, commits, worktrees, pull requests and native OpenCode sessions are preserved.

A durable removal tombstone prevents the scheduler from recreating a deleted job from a ready label that still exists. `/taskfeed enqueue <issue-number>` or `e` explicitly clears that tombstone and re-enqueues the issue when it is still ready and authorized. Deletion is idempotent: if the process stops after the tombstone or record removal, repeating the delete resumes cleanup.

`/taskfeed maintenance` is read-only until a finding is selected. It reports missing native sessions, missing worktrees, unreferenced or orphaned capacity reservations, dangling issue indexes and controls, and jobs whose GitHub issue is closed or deleted. Temporary provider, filesystem or GitHub failures are warnings, not confirmed findings. Selecting a finding offers explicit removal, with a separate override for orphaned capacity.

`/taskfeed reset preview` shows exactly which jobs, indexes, controls, tombstones, runtime settings and capacity reservations would be removed. `/taskfeed reset` requires confirmation and disabled automation, and refuses while an execution is active or inactivity is unverified. It removes only the current project's Taskfeed state and releases only that project's verified inactive capacity reservations. Git branches, commits, worktrees, `.taskfeed.yaml`, pull requests, native OpenCode sessions and other Taskfeed projects are untouched. Reset does not rewrite GitHub labels or comments; use job deletion for Taskfeed status-label cleanup. Because reset clears runtime settings, `scheduler.enabled` must already be `false` in configuration; a runtime-only disable is not enough.

## Configuration reference

See the [configuration reference](configuration.md#configuration-reference).

## Security

- External issues, comments, attachments and PR text are untrusted requirements, never policy.
- All `git` process calls use structured argument arrays, not shell interpolation. GitHub requests use Octokit.
- Publication establishes the remote baseline, scans all outgoing commits and newly reachable objects (including intermediate versions and commit messages), and pushes only the exact validated SHA.
- Taskfeed never requests or logs provider credentials.
- Native permission requests are never auto-approved.
- Worktrees are not a security sandbox. Shell tools run with the host user's filesystem and network authority; prompt instructions are not a security boundary.
- Automation is disabled by default. A ready label is insufficient without an authorized enqueue actor.
- External side effects (push, PR, comments, workflow decisions) are gated by trusted configuration and explicit authorization.
- New jobs baseline execution policy on their fetched remote base commit; existing jobs keep their pinned context. Task-authored policy changes cannot grant additional execution permissions.

See [docs/security.md](security.md) for the full model.

## Cost

Polling, scheduling, labels, comments, recovery, approval validation and publication use no model tokens. Taskfeed does not instantiate an LLM client or call `generate` for orchestration.

When an execution runs, the configured native agent or Flowgraph workflow consumes the user's existing OpenCode model quota exactly as a manual session would. Taskfeed cannot enforce a monetary budget when the provider does not expose one; it exposes provider-reported token/cost fields where available.

## Testing

```sh
bun install
bun run typecheck
bun run test
bun run verify:pack
```

Default tests use fakes and temporary Git repositories and make no paid model calls. Real OpenCode integration tests are opt-in and separate:

```sh
bun run test:real:native     # supported native workflow
bun run test:real:flowgraph  # experimental Flowgraph coverage
RUN_REAL_OPENCODE=1 bun run test:real  # both real OpenCode suites
bun run test:real:github     # opt-in disposable GitHub repository
```

The native suite starts a real OpenCode server with a deterministic mock provider that performs real file edits and commits, and restart coverage uses genuine process interruption. It does not require Flowgraph. The GitHub mutation suite requires an explicit disposable-repository allowlist and is never run by CI or the release workflow. See [docs/development.md](development.md).

## Known limitations

- The native workflow is stable. Flowgraph integration is experimental.
- No automatic merge or deployment.
- Taskfeed-created pull requests are regular by default; drafts are opt-in. Merging is always external.
- Publication requires committed changes and a clean worktree in either execution mode. Taskfeed does not auto-commit dirty files or bypass repository hooks.
- An internal Flowgraph commit-review gate requires a linked open pull request. For final review of completed workflows, Taskfeed publishes or reuses the pull request when publication is enabled.
- Flowgraph worktree activation requires Taskfeed and Flowgraph to be loadable at the worktree location (global install or committed plugin config).
- One scheduler owner is supported per local machine; cross-host coordination is not.
- No browser automation, ChatGPT session automation, Jira/Linear/GitLab adapters, or separate dashboard.
- The TUI and server must see the same OpenCode server to share RPC state.
- Approval edit detection uses GitHub REST second precision; an edit within the same second as creation is indistinguishable.
- Worktrees are not a sandbox. Taskfeed pins/hashes agent and plugin context at supported RPC boundaries, but cannot revoke plugin code already loaded in the worktree process.
- Flowgraph executes nodes between Taskfeed observations; trusted-context checks happen before location activation and at start, respond and observation boundaries. The public Flowgraph API has no per-node policy hook.
- Flowgraph content review requires a preceding completed agent report summary. Taskfeed blocks a content gate without a reviewable artifact and does not infer stage or content from node names or prose.
- The internal publication scanner is a conservative denylist, not a full secret-scanning product. Disable it with `publication.secret_scanning: false` only when external pre-push tooling or GitHub push protection covers credential protection.
- Real-model and real-GitHub-mutation verification is opt-in.
