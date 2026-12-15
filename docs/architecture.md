# Architecture

Taskfeed owns issue admission, scheduling, capacity, worktree allocation, publication orchestration, execution observation, cancellation, retry, and visualization. OpenCode, Codex and Flowgraph execute work and own their policies. Git decides whether a push succeeds. GitHub owns repository policy, review, and merge.

| Phase | Progress |
|---|---|
| Queued | Admit an authorized issue, wait for dependencies and capacity, prepare its worktree and execution request. |
| Executing | Observe the exact provider request until success, failure, cancellation, or uncertainty is confirmed. |
| Publishing | Read the assigned worktree's committed HEAD, push that exact SHA, then find or create its GitHub PR. |
| Review | Receive authorized rework or delivery commands, coordinate automatic delivery intents, and observe the associated PR. |
| Done | Retain the completed job and its operational history. |

One typed XState v5 machine (`src/core/job.ts`) is the sole authority for the five lifecycle phases and their substates. It owns the transition vocabulary, guards, field clearing and outcome derivation; SQLite stores one versioned snapshot document (`{ version: 1, value, context }`) under the existing revision CAS and scheduler lease. A thin in-memory `Job` projection exposes the factual context and derived compatibility fields (`phase`, `outcome`, `reserved`, cancellation, request dispatch, pending delivery status and notice status) for adapters, RPC and UI; none of those mirrors is persisted. Conflict failure is an explicit context latch advanced only by machine events, never derived from transient health; explicit Retry clears it. Public `./core` `JobRecord` parsing accepts both the versioned snapshot and the flat projection; the generic `change()` patch was removed in favor of typed events.

```mermaid
stateDiagram-v2
  [*] --> queued
  state queued {
    state ready
    state cancelling
  }
  state executing {
    state admission {
      state pending
      state dispatched
    }
    state cancellation {
      state idle
      state requested
    }
  }
  state publishing {
    state active
    state cancelling
  }
  state review {
    state delivery {
      state awaiting
      state ready
      state uncertain
      state accepted
    }
    state reviewCancellation {
      state idle
      state requested
    }
  }
  state done {
    state merged
    state local
    state noChange
    state failed
    state cancelled
    state closed
    state externalChange
  }
  queued --> executing: reserve request
  executing --> publishing: execution succeeded
  executing --> queued: retry or rejected start
  executing --> review: rework/conflict failure or cancellation with PR
  executing --> done: local success, failed or cancelled
  publishing --> review: published or unchanged rework
  publishing --> done: no change or local
  review --> queued: rework, conflict or retry
  review --> done: merged, closed or external change
  done --> queued: eligible retry/re-enqueue
```

The scheduler and review driver only discover work, decide capacity/timing, perform authorized I/O and map observations/results back into typed domain events. They never apply partial job patches or maintain a second transition table. `pendingDelivery` facts exist only inside Review delivery states, cancellation is a substate, `done` stores its outcome as a substate and eligible retry is a transition out of appropriate `done` substates. Factual context—identity, authorization receipts, worktree, request ID/prompt, provider handle, candidate/PR SHA, timestamps and audit history—stays in `context`. Zod validates the persisted snapshot and external boundaries.

A transition computes and persists the next snapshot before any effect that could cross an external boundary (`RESERVE_EXECUTION`, `EXECUTION_DISPATCHED`, `PUBLICATION_CANDIDATE_RECORDED`, `DELIVERY_ATTEMPTED`, etc.). After a restart Taskfeed observes the provider, associated PR, worktree and remote branch for the persisted identity before taking another action; it never blindly replays session start, push, PR creation, merge, cancellation or worktree mutation. Retry due times are persisted facts used by reconciliation, not in-memory timers. Automatic retries remain one bounded policy in `limits.max_attempts`.

## Execution and worktrees

Each host harness owns agent permissions, tools, models and project configuration: OpenCode agents for the OpenCode plugin, and Codex profiles under `.codex/agents/` for the Codex plugin. Flowgraph owns workflow execution and internal gates. Taskfeed records the configured provider and execution name and observes the provider's result. It checks request and worktree identity so it does not duplicate or adopt another job's execution.

### Portable runtime and workspace boundary

`TaskfeedService` is host-independent and lives behind portable Node-compatible exports `./runtime` and `./workspaces`. Its composition takes an injected host context (location, host-registration harness, optional instance/connection and global concurrency), a native agent (`NativeBridge`, the shared FlowGraph `NativeHarnessAdapter` contract version 1, or a per-workspace harness source), a logger, an optional workspace lifecycle factory, optional workflow provider factory or host `workflowHarness`, and backends factory. The default workspace lifecycle uses the shared `NativeWorkspaceProvider`; the default backends use the shared GitHub source/delivery; the default standalone worktree API is `GitWorktreeApi`. Reloading configuration still uses the v4 config loader and the same SQLite, scheduler and GitHub implementation. A host without a workflow factory or workflow harness gets an explicit unavailable workflow executor rather than a hidden Flowgraph dependency: preflight is false, inspection is blocked as `workflow_unavailable`, starts fail before admission, cancellation is unconfirmed and recovery is unknown.

Direct single-agent execution uses the host-provided shared adapter's native session operations (`listAgents`/`resolveAgent`, `createSession`, `submit`, `inspect`, `pendingPermissions`, `cancel`, `submissionState` and `recoverSession`) without instantiating a workflow engine. Prompts are submitted as data in-process, not through argv, so oversized and multibyte objectives are forwarded verbatim. Cancellation is confirmed only from a terminal inspection, permission uncertainty waits without auto-approval, background cleanup and recorded OpenCode idle background work block unconfirmed completion, and an unknown admission keeps the handle and reservation. Taskfeed reads both legacy nested `metadata.taskfeed` and new flat `taskfeed.*` session/message ownership metadata across the shared-adapter path and legacy bridge fallback. The OpenCode plugin automatically loads the shared FlowGraph OpenCode adapter when the optional compatibility package `@alvarolorentedev/opencode-flowgraph` (>=3.1.0 <4, harness contract 1) is installed and valid; a missing or incompatible package falls back to Taskfeed's existing OpenCode bridge and never breaks agent mode.

The OpenCode plugin (`src/index.ts`) is a thin composition root. `src/opencode/` owns the OpenCode native bridge, shared-adapter loader, host mapping, Flowgraph RPC workflow factory and server command registration; the RPC/TUI/GUI projections and commands are unchanged. FlowGraph continues to be lazily imported only for workflow execution. The portable FlowGraph workflow provider uses the public portable runtime and storage exports, applies the workflow to the assigned workspace with workspace-specific persisted state under Taskfeed's state directory (or injected storage), uses stable request IDs and request-scoped `findRun` admission inspection, and normalizes outcomes into Taskfeed's generic states. Portable runtime and workspace imports must not load `@opencode/*`, `src/opencode`, `src/codex`, RPC or any TUI/GUI/client module; the architecture test checks the transitive module closure and package export test installs a consumer against the packed package.

The Codex plugin (`src/codex/`) is the second composition root. It reads the trusted project and executable only from Codex MCP metadata, derives host harness identity from the Codex registration, and exposes only supported MCP tools and skills. Direct agent and workflow modes both use the shared FlowGraph Codex adapter (contract 1), with a Taskfeed wrapper supplying structured workflow results and same-session corrections to the portable runtime. It stores private session records under `$CODEX_HOME/taskfeed` outside worktrees and closes all Codex app-server children and runtime state when the MCP host stops; there is no daemon and no background claim after Codex exits.

A Git worktree isolates a checkout and branch. It is not an operating-system sandbox: code running through OpenCode or Codex has the permissions granted by that host process. Each host loads configuration at the selected location and owns its permission model. Where repository-controlled configuration is not trusted to change permissions or add executable plugins, enforce that through the host's managed policies. Taskfeed does not hash or enforce provider configuration.

`NativeWorkspaceProvider` keeps the deterministic branch/worktree plan, immutable recorded base SHA, remote fetch and recovery rules, conflict preparation/validation and safe cleanup over the `NativeWorktreeApi` port. `GitWorktreeApi` implements standalone create/list/remove with the existing Execa runner and Git plumbing: worktrees are detached under a deterministic root outside the canonical checkout (`<parent>/.taskfeed-worktrees/<basename>` by default, or an explicit `worktreeRoot`), names and revisions are validated before Git runs, only inventory directories inside that root can be removed, the canonical checkout is refused and branches are never deleted. OpenCode still passes its native worktree API so native worktree registration is retained; the Codex plugin uses the shared Git boundary. The runtime never removes a dirty, untracked or ignored worktree and preserves the task branch after clean removal.

### Execution ownership

Before any external admission side effect, `RESERVE_EXECUTION` persists the execution owner in the job snapshot: the host-derived harness type, the `agent` or `workflow` adapter selected for that attempt, the deterministic execution identity (`exec_<job>_<attempt>`), the deterministic request ID, the attempt, the host runtime instance and optional connection scope that admitted it. The harness comes from host registration (the OpenCode plugin or Codex MCP plugin), never from a Taskfeed setting. The runtime lease owner (`ProjectDatabase.owner`) is a separate liveness identity used for leases and worker claims; it is never persisted or compared as execution ownership. The `handle` keeps its OpenCode identifiers (`sessionID`, `promptMessageID`, `rootSessionID`) and Flowgraph identifiers (`runID`, `runRevision`) and may carry a harness-independent `nativeID` (the OpenCode or Codex session ID, or Flowgraph run ID), which adapters persist as soon as they expose it.

The durable execution owner is the persisted harness type plus the exact request, execution identity and native handle. A restart or a different instance of the same harness may recover the attempt only from positive provider evidence for that exact job, attempt, request, execution identity, handle and worktree scope; a missing session, missing run, wrong identity or disconnected host remains `unknown` and retains the reservation, worktree and capacity. No fresh attempt is authorized while that state is unknown.

Persisted ownership, not current configuration, routes observation, cancellation, recovery, orphan inspection and rework. A runtime whose harness or adapter does not match the owner performs no provider call, falls back to no other harness, claims nothing and leaves the job unchanged: an executing job keeps its reservation and last recorded health with no added diagnostic, while a queued rework does not prepare a worktree or consume capacity. Within the same durable harness, a confirmed conflict still uses the native conflict adapter and later rework returns to the job's pinned selection. Legacy rows are stamped `opencode` by migration v9 only when their recorded request or handle proves an OpenCode/Flowgraph identity; an active legacy row without that provenance is never reinterpreted from current config, and a queued row without provenance is assigned by the first fresh reservation of the registered host. Replaced attempts append their ownership and handle to the capped `executions` audit history, and orphan retirement records the ownership it retires.

### Concurrent runtimes, claims and source leadership

Independent host runtimes for the same project share one SQLite database and one backlog. Coordination uses three distinct identities. The source/reconciliation leader is the existing canonical project lease (`leases`): only that runtime polls GitHub, consumes or rejects commands, admits ready issues, writes the project-scoped shared observation to `remote_state`, and drives Publishing, Review, delivery and remote-terminal reconciliation. Worker liveness is a runtime heartbeat row (`runtimes`) keyed by `ProjectDatabase.owner` with the host-derived harness, instance, expiry and global limit; active runtime and lease global limits determine the shared global limit. Durable execution ownership remains `job.ownership` in the job snapshot, never the runtime identity.

Every eligible runtime (including the leader) also runs a worker loop for Queued and Executing execution only. Workers read the leader's shared issue/PR/dependency observation instead of polling GitHub; they never publish, merge, notify or handle review/delivery phases. Coordination is local SQLite only, with no central router, daemon, new database or new configuration.

A per-job claim row in `job_claims` fences each worker or coordinator action: the owning runtime, a never-reused token, expiry and whether the claim reserved a capacity slot. A queued execution claim atomically checks project and global capacity before claiming, so the claim reserves a capacity slot before any workspace preparation; refusal leaves the queued job untouched. Work that already occupies an execution reservation claims without consuming another slot. All job saves and `assertCurrent` checks verify the active claim token and expiry (or the source leader lease for leader-only command bookkeeping). Long operations renew their claim while live; an expired claim cannot be renewed. Expired claims can be taken over atomically with a new token, and the previous owner can no longer save, verify or initiate work.

`RESERVE_EXECUTION` commits under the claim with the transactional capacity check. `EXECUTION_DISPATCHED` commits under the claim immediately before the provider side effect. A takeover between reservation and dispatch keeps the recorded request ID, execution identity, attempt and durable owner and dispatches once under its new claim. A job that was already dispatched is only observed or recovered and is never started again. Unknown provider states retain the reservation, durable ownership and capacity. Publishing and review/delivery hold a claim and verify it before external side effects; publication records its candidate before push/PR creation and reuses the exact SHA/branch/PR on recovery, while delivery records the attempted merge before calling GitHub and observes the PR rather than blindly replaying an uncertain result. A stale owner cannot verify, save or start a second external call. Flowgraph worker calls use runtime liveness for read methods and require the current job claim, dispatch intent and revision for mutation methods.

Before claiming work that needs dispatch, a runtime performs a read-only capability preflight: the configured native agent must exist in the host's location agent list, or the configured Flowgraph workflow must exist and be valid, and the host capability API must be available. Preflight creates no session, worktree or model call and does not inspect or enforce provider policy. An incompatible or unavailable host skips the job without claiming it, consuming capacity, changing its health or marking it failed. Candidate iteration continues in priority order so an ineligible high-priority job does not starve eligible lower-priority work; a later compatible runtime can claim the skipped job. Durable harness/adapter ownership routing still applies before preflight.

The failure model is local: a crash or expiry before dispatch lets a compatible runtime take over and dispatch once; a crash after dispatch leaves one in-flight external request at most and the job is reconciled by observation, never relaunched; a crash during an already-authorized external call can leave that one call in flight, and recovery relies on the persisted dispatch/delivery intent, exact-SHA push/PR lookup and uncertain-merge observation rather than a second call. Capacity slots held by claims expire with the claim; executing reservations continue to count until a terminal transition, and unknown executions keep capacity and the existing orphan-recovery escape hatch. Runtime heartbeat expiry removes a dead runtime's global-limit vote but never transfers execution ownership by itself.

Taskfeed runs Git without a shell through Execa, with operation-specific hard timeouts and bounded output. A timed-out or transiently unreachable workspace Git operation is reported with its subcommand and redacted stderr and enters the existing bounded retry and backoff instead of blocking before an agent starts. Permanent Git failures remain blocked. Side-effecting operations are re-observed from the worktree, branch and remote before any retry.

## Project identity

One canonical local checkout maps to one Taskfeed project. The server resolves identity through Git from the location directory: the realpath of the main checkout from `git worktree list --porcelain -z` (confirmed against the realpath of `git rev-parse --git-common-dir`). Symlink aliases and linked worktrees therefore share one key, configuration root, state bucket, pause state, capacity and backlog; independent clones stay distinct. The host-provided native project ID is adapter metadata only, used for host worktree APIs and snapshot/catalog display, and never participates in storage keys, equality or UI grouping. Native session checks still validate the host's `projectID`.

The project catalog validates that a target is an existing Git worktree root (accepting symlink aliases and linked worktrees normalized to the main checkout), rejects subdirectories or unavailable checkouts, and loads configuration from the main checkout. Confirmed non-Git directories (isolated local fixtures) fall back to their normalized realpath without host identity. Native workspace branch and worktree name hashes use the canonical project key; existing recorded workspaces keep their paths and branches.

## Publication

Publication starts after successful execution. Taskfeed obtains the committed HEAD from the assigned worktree and persists that candidate before publication. It verifies that the directory is the recorded worktree, the checked-out branch is the assigned branch, and the canonical Git remote points to the configured GitHub repository.

Taskfeed pushes the exact candidate SHA with standard Git, including `--recurse-submodules=no`. It does not force-push, bypass hooks, predict remote divergence, or inspect implementation content. Git and GitHub return the actual operation result. Taskfeed then reuses the associated PR or creates one and records the PR reference and commit SHA.

Initial publication, retry, and restart use the same operation. If Git has already received the candidate, the retry skips that push. If PR creation failed after a successful push, the retry reads the remote branch and reuses an existing PR before creating one. Agent execution is not repeated. Draft PRs are not rejected or promoted by Taskfeed.

GitHub push protection, repository policies, security scanning, CI, and external review remain responsible for their own checks. Taskfeed does not replace them.

## Commands, review context and delivery

Only exact top-level comments trigger remote operations: `/taskfeed start` on an issue; `/taskfeed rework`, `/taskfeed merge`, `/taskfeed retry` and `/taskfeed cancel` on its issue or associated PR. The comment location selects the target, the command selects the operation, and GitHub's authenticated actor supplies identity. Labels remain classification metadata. Native approvals, requested changes, inline comments and CI results remain GitHub data, not triggers.

At provider dispatch, Taskfeed revalidates the start or PR command against its author, body, location, current associated PR and review window, then consumes the durable event receipt. An edit does not create a new command. Rework review context is fetched only for an authorized command; it includes configured reviewers' current-cycle reviews and inline comments for the exact published SHA across every page, with instructions and review text kept in separate prompt sections. Ordinary discussion is not copied into the execution prompt.

Taskfeed keeps issue requirements, authorized instructions, review feedback and recovery context complete. Prompt assembly, durable job storage, review aggregation, command parsing and provider dispatch do not apply artificial byte or character caps or truncate content. Structured telemetry such as run summaries and UI fields keep their own display bounds. Historical feedback snapshots from older versions that may have been truncated are refreshed from authoritative GitHub review context within the original review-window, reviewer, PR and SHA boundaries instead of being treated as complete. For Flowgraph, Taskfeed honors only an advertised finite `capabilities.limits.maxObjectiveBytes` on the final assembled UTF-8 objective before `startRun`; the new no-application-limit contract uses null or absent limits. Definitive pre-admission provider rejections release the capacity reservation, while uncertain start responses retain the request and handle until provider state is confirmed.

`delivery.mode` defaults to `manual`. In manual mode, an authorized `/taskfeed merge` creates a pending delivery intent that points to its command receipt, review window and exact SHA. In `automatic` mode, a successful Taskfeed publication creates a pending intent bound to a publication identity, PR number and exact published SHA. No issue/PR observation, approval, label, unchanged rework, failed execution or external head creates automatic authorization. Both origins use the same `reviewJob`/`deliver` flow and GitHub conditional exact-SHA merge request. The stored intent and its status are written through the existing job revision and lease fence before crossing the provider boundary.

The provider's actual result drives orchestration. A confirmed merge completes only after Taskfeed observes the PR as merged. A definitive rejection clears the automatic authorization and requests reviewer intervention; it does not regenerate authorization or retry a repository-policy rejection. Temporary errors use the existing bounded retry and backoff. Uncertain or accepted responses are reconciled from the PR before another request. A head change invalidates the old authorization. Automatic mode never converts an externally updated revision into an automatic merge.

The GitHub synchronous merge endpoint does not support merge queues or stacked pull requests. Taskfeed uses the merge-commit method and reports GitHub's response; a repository requiring a queue needs its own queue-capable path. A generic 405 is not a conflict. Only a 405 followed by a targeted PR read that reports the same open head and `mergeable: false` starts conflict resolution.

For a confirmed conflict, Taskfeed pins the fetched target SHA in the existing job and schedules the dedicated native conflict agent of the owning harness (an OpenCode agent or Codex profile) in the same worktree and PR. It does not run the configured development workflow or replay the implementation prompt. Conflict operations use the existing execution identity, handle, concurrency and retry. A valid resolution publishes a new commit to the existing PR. Manual mode requires fresh `/taskfeed merge`; automatic mode persists a new exact-SHA intent for the verified resolution publication. Consecutive automatic conflict resolutions are bounded by `limits.max_attempts` and the counter survives publication and restart. Exhaustion stops automatic delivery and notifies reviewers. Failed conflict work remains preserved in the same worktree.

The stored `attempt` counter is the monotonic execution identity: it fences request IDs and capacity generations and keeps increasing across every cycle. It is not a retry budget. `limits.max_attempts` bounds automatic retries inside one authorized cycle only, so a successful review iteration does not reduce the next cycle's budget. A confirmed conflict, a newly authorized rework or a reviewer retry starts a fresh cycle budget; recovery, restart and adoption of an existing execution keep it. The persisted execution ownership moves with the attempt: rework stays bound to the harness that owns the job, and a new reservation records a new attempt and appends the replaced ownership to audit history.

Actionable PR comments include a hidden marker keyed to the internal review-window identity. This lets external consumers deduplicate one notification while discovering a later decision request for the same SHA after unchanged or failed rework. Notification retries are bounded and reconciled by marker through normal scheduler reconciliation. Notification errors never repeat execution or publication.

## Restart and migration

The SQLite database remains at `v4.sqlite`; existing jobs and worktrees are retained. Migrations v6/v7 normalize older receipt/operation fields in place. Migration v8 converts each legacy row transactionally to the single `{ version: 1, value, context }` snapshot, drops redundant persisted mirrors, preserves identity, authorization/history, receipts, worktrees, provider handles, pending operations, candidate/PR SHA, conflict-failure latch and reserved capacity, and rebuilds the executing-capacity index from `$.value.executing`. Migration v9 stamps the durable execution owner, deterministic execution identity, request, attempt and timestamp on legacy rows only when their recorded request/handle establishes an OpenCode or Flowgraph identity; rows without that provenance stay unassigned rather than being reinterpreted from the current host or configuration. A failure rolls the whole conversion transaction back so no store is partially converted. The snapshot format evolves through the explicit `version` field; unknown versions or keys are rejected at load. Uncertain merge responses reconcile against the associated PR; completed execution awaiting publication is not restarted.

Project-key migration runs when a store opens under the canonical key. Before any row mutation it inspects the seven project-keyed tables (`jobs`, `leases`, `settings`, `worker_calls`, `job_tombstones`, `consumed_receipts`, `job_claims`) for the canonical key and derivable legacy keys (the old native-id key across raw and normalized canonical/directory spellings, the main checkout, and existing job workspaces whose Git common directory matches). If exactly one legacy bucket has rows and the canonical key is empty, one `BEGIN IMMEDIATE` transaction moves all seven tables, rewrites the embedded project identity in job snapshots or legacy top-level job documents and tombstone/worker-call bodies, verifies the old key is empty and rolls back on any failure. Leases, expiry/limits, revisions, reservations, workspace paths, receipts and history stay intact; reopening is idempotent and never duplicates jobs or re-enqueues work. If the canonical and a legacy bucket both contain rows, or multiple legacy buckets contain rows, Taskfeed refuses with a typed `ProjectKeyMigrationError` naming the checkout, keys and per-table counts, changes no project rows and asks the operator to back up and reconcile the duplicate state. The global issue unique constraint keeps issue deduplication repository-wide across independent clones.

The project configuration schema remains version 4. Existing configurations without `delivery.mode` stay manual; legacy `autonomous` is normalized to `automatic`. Old `source.labels` and `source.ready_after` fields are ignored. Historical labels and comments do not become commands. Replace `agent-ready` automation with a top-level `/taskfeed start` issue comment. Existing admitted jobs, associations, worktrees, candidates, PRs and valid receipts continue in place.

The OpenCode RPC provides one shared projection for Desktop, Mobile, and TUI. Display lanes, links, capabilities, and partial discovery data stay at the UI boundary.

Client data loading is shared too. `src/client` owns request timeouts and caller cancellation, native-location project identity checks, and one event/polling/visibility lifecycle. A full dashboard refresh rescans the registry; a project change re-reads only that project and shared capacity. Views bind to `TaskfeedDashboardController`, `ProjectBoardController` or `createProjectLive` instead of keeping their own refresh timers, stale-response guards or duplicate polling. Bounded concurrency stays native (`mapLimit`); no cache framework is part of the client runtime.
