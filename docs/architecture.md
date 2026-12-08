# Architecture

Taskfeed is an automation layer around existing OpenCode execution. It owns discovery, durable job state, scheduling, worktrees, publication and external synchronization. It does not own agents, models, prompts, native permissions, or workflow routing.

## Boundaries

```text
GitHub
  requirements, backlog, external decisions
        │
        ▼
Taskfeed
  discovery · scheduler · jobs · workspaces · publication · reconciliation
        │
        ├── existing OpenCode agent/session
        └── optional experimental Flowgraph workflow
              existing SDLC, agents and routing
```

Taskfeed and Flowgraph are sibling OpenCode plugins. Neither requires the other. Native agent execution is always available and is the supported stable workflow. Workflow execution is experimental, opt-in, and uses Flowgraph's public location-scoped RPC.

## Module layout

```text
src/
  core/              portable contracts, state machine, dependency parser, approval parser, comments
  config/            strict YAML schema, repository discovery
  storage/           native KV job store, leases, global capacity
  sources/github/    gh CLI adapter
  executors/native/  existing OpenCode agent execution
  executors/flowgraph/ Flowgraph RPC adapter + worktree location worker
  workspaces/        OpenCode worktrees, Git branches, publication
  runtime/           plugin lifecycle, scheduler, dependency eligibility, job reconciliation, RPC actions
  tui.tsx            native OpenCode TUI page
  rpc.ts             shared typed RPC contract
  index.ts           server plugin entry
```

`src/core` does not import GitHub, OpenCode, Flowgraph or TUI implementation code. Adapters depend on core contracts, never the reverse. An architecture test enforces that.

## Plugin lifecycle

OpenCode loads a server plugin at each location. Taskfeed:

- reads trusted configuration and elects scheduler ownership only from the canonical checkout;
- uses a file lease keyed by project + canonical checkout so multiple plugin instances, sessions, clients and worktrees do not run duplicate schedulers;
- starts a lightweight observer/Flowgraph location worker in non-canonical worktrees;
- never requires the TUI for scheduling;
- releases the lease on cleanup but never cancels running work merely because the plugin unloads.

The TUI is a separate plugin part and communicates only through Taskfeed RPC.

## Jobs and durable state

The internal state machine is independent of GitHub labels:

```text
discovered → queued → starting → running → awaiting_approval → completed
                           │         │
                           ├─ paused ┘
                           ├─ blocked
                           ├─ failed → queued (bounded retry)
                           └─ cancelled
```

Jobs store stable task identity, admission authorization evidence, idempotency key, execution provider, attempts, workspace/branch, native session or Flowgraph run identity, gate identity and revision, reviewed artifact, capacity token+generation, recovery errors and optional dependency evidence. Native storage is the durable source of truth for execution ownership. GitHub is the source of truth for requirements and external decisions.

Discovery, admission and context loading are separate contracts. `listReady` discovers candidates. `authorizeAdmission` re-reads the open issue, current labels and active timeline immediately before the durable admission boundary and returns actor/label-event evidence. `loadContext` reloads an already admitted issue without requiring the consumed ready label. Label consumption therefore cannot revoke the job's own authorization. Queued work is withdrawn when eligibility disappears; admitted work keeps its provenance and is blocked if its issue closes or context identity changes. Legacy jobs created before admission evidence was persisted are treated as previously admitted from their durable task fields; new jobs always store the full evidence.

Labels are a synchronization surface, not a lock.

## Scheduler

Only the canonical owner polls and dispatches. Each tick:

1. verifies the scheduler lease;
2. loads trusted configuration and prepares the GitHub/execution adapters;
3. processes queued TUI controls;
4. reconciles capacity and active jobs;
5. polls GitHub at `scheduler.poll_interval_seconds` for routine synchronization, with approval-decision checks capped at 60 seconds when the configured interval is longer;
6. refreshes dependency evidence for queued jobs and dispatches them while respecting project/global capacity;
7. synchronizes labels and pending external decisions.

Only the canonical checkout can acquire the scheduler lease or execute a tick. Worktree observers reject enable/disable, pause, refresh, dispatch, cancel, retry, cleanup and workflow-control requests with an actionable error; they never execute those controls locally. The public engine and service entry points enforce this independently of startup.

Dependency eligibility is a small deterministic check inside this scheduler, not a second workflow engine. A queued issue's `Depends on:` declaration is parsed as data; same-repository snapshots are shared and refreshed on the configured routine synchronization interval, and the decision is persisted with the job before dispatch. Waiting jobs receive no capacity and no attempt increment, and their queue reason names the blocking issues. Coverage is limited to reachable same-repository declarations with bounded traversal; no cross-project graph, URL traversal, automatic closure or merge is involved.

Stage progress is a durable per-attempt record written from provider observations and saved delivery checkpoints, never from scheduler heartbeats or arbitrary timestamp writes. Two stages are tracked: implementation (normal native or Flowgraph execution) and review/publication (a changes-requested rework execution, a saved completion being published and delivered to review, or an active autonomous integration review). Execution fingerprints are prefixed `exec:` and derive from native message count plus token usage, or the Flowgraph run revision and usage. Delivery fingerprints are prefixed `delivery:` and derive only from saved checkpoints and review identity: completion head SHA, publication status/head/PR/base advance, candidate history length, review gate/artifact identity, and the active reviewer's provider progress. A successful observation updates the observation time; only a fingerprint change updates the meaningful progress time. An unchanged fingerprint past the stage threshold (`limits.stall_seconds_by_stage.<stage>`, falling back to `limits.stall_seconds`) blocks the job once with `stage_stalled` as a suspected stall with indeterminate liveness. Stalling is observational: capacity, the execution reference, saved completion/publication evidence and the worktree are retained; no cancellation, retry, restart or replay occurs. A later fingerprint change clears the blocker and resumes the job. Waiting for human review, required checks, permissions, dependencies, capacity or a scheduled retry backoff is excluded, and deterministic checkpoint reconciliation remains authoritative over progress timestamps.

A stale owner re-checks the lease before dispatch, before prompt submission, before forwarding decisions and before publication. If it loses ownership, it stops dispatching; a new owner observes existing sessions/runs and does not start replacements. Lease acquisition is atomic; stale takeover/release are serialized by a `proper-lockfile` guard, and heartbeat uses an open descriptor. Taskfeed's token+generation remain the ownership authority. Capacity slots use token+generation fencing under a serialized mutex. `proper-lockfile` judges guard staleness by mtime, so a process paused past the guard threshold can lose the guard; scheduler and capacity generations still fence it from mutating shared state. These are local single-machine guarantees, not cross-host exactly-once execution.

## Worktrees

Taskfeed uses OpenCode's native worktree API to create a detached checkout at an exact fetched commit, then creates/records a Taskfeed branch inside the linked worktree. Before any worktree or branch side effect it resolves the configured remote and base branch, fetches that branch, resolves the commit SHA, and persists a workspace plan (`branch`, `name`, `baseBranch`, `baseSHA`, `remote`). Fresh creation uses the plan SHA; recovery reuses the persisted plan and never recalculates a merge-base from mutable refs or the task HEAD. Remote resolution is the default; only explicit `workspace.local_only: true` uses the canonical checkout's branch without fetching, and a remote-backed project with no remotes fails closed instead of silently using stale local code. The canonical checkout's HEAD, index and working files are never modified. Native sessions are created at the worktree location. Cleanup is explicit, inventory-checked, and refuses dirty worktrees. Branches are retained.

The Flowgraph worktree location worker invokes location-scoped RPC through the Taskfeed plugin instance at that location. This avoids using the canonical location for sessions that must run in isolation.

Before activating an execution worktree, Taskfeed verifies project-controlled OpenCode configuration and local executable files. JSONC formatting, comments and schema annotations are ignored. Native and Flowgraph continuations use pinned canonical agent definitions where available, including delegatable agents. Resolved agent and executable plugin checks still apply before admission. Worker requests carry the expected trusted-context snapshot, scheduler generation and expiry. Immediately before a side effect, the worker re-reads the request, cancellation tombstone, live scheduler generation and lease, claim, job/attempt/run identity and capacity reservation. A durable admission record distinguishes cancellation before admission from an operation already in flight.

Native execution uses a deterministic OpenCode message ID for each job/attempt prompt and each decision continuation. Recovery requires exact job/attempt/worktree metadata and never adopts an arbitrary session. A newly submitted prompt is not considered complete until a later assistant/idle message is visible, preventing the previous turn's success from satisfying a rework.

Flowgraph observation uses the canonical checkout’s project-scoped public RPC. The saved run ID and provider request identity tie the run to its Taskfeed job and attempt. The provider’s recorded project location ties it to the assigned worktree. Taskfeed verifies active session locations when needed and takes completion from a quiescent terminal run. Cancellation of an owned run uses the canonical RPC with the scheduler and capacity fences. Missing run data or unconfirmed cleanup retains capacity. Incompatible RPC data is reported separately from an execution-policy mismatch.

## Publication

Publication uses the committed candidate and requires any tracked changes to be resolved. Untracked output stays local. Taskfeed honors Git hooks. Publication resolves an immutable candidate SHA, verifies any existing task branch can be fast-forwarded, and derives the scan baseline from the current remote base and the recorded workspace base. It verifies fast-forward ancestry, enumerates every outgoing commit and newly reachable object, scans intermediate file versions and commit messages, and fails closed on truncated or unsupported output. Only the validated SHA is pushed; symbolic `HEAD` is never pushed.

Before any push, an existing PR must be open and target the expected repository branch/base. Draft status is an initial-creation option (`publication.draft_pull_request`, default `false`); existing PRs keep their current state and Taskfeed preserves the existing draft state. Autonomous delivery requires an open non-draft PR. Review approval binds to the remote SHA and re-verifies the live PR immediately before acceptance and forwarding. Feedback and workflow continuation validate the local checkout when needed.

Successful Flowgraph runs use the same Taskfeed publication, final review gate and approval finalizer as native execution. Existing workflow-created PRs are reused only on the assigned Taskfeed branch; final review rework starts the configured workflow with the persisted original requirements and feedback. Flowgraph-owned human gates still route inside Flowgraph and do not consume Taskfeed's final review feedback allowance.

## Review artifacts

Taskfeed supports two typed external review artifacts:

- **Content artifact:** immutable text plus a canonical digest, published as a GitHub issue comment. Approval is bound to the gate, revision, run and exact published content digest. It requires no branch or PR.
- **Commit artifact:** repository, PR number/URL and exact reviewed commit SHA, with the existing live local/remote SHA checks.

Flowgraph's current public `human_input` blocker does not expose a typed content artifact. Taskfeed therefore fails closed for plan-style gates until Flowgraph exposes the generic artifact contract; it does not infer stage or content from node names or prose. The minimal upstream extension is an optional `artifact` field on the human blocker using the same `{ type: "content", content, contentHash }` / `{ type: "commit", repository, pullRequestNumber, url, headSHA }` shape. Taskfeed's RPC schema already accepts and maps that field.

## Failure semantics

- Capacity is released only after confirmed completion, cancellation or proven pre-admission rejection.
- Ambiguous admission/outcome, missing session/run, unconfirmed cancellation or lost provider response → blocked, capacity retained in `ambiguous` state.
- Native permission pending → blocked, capacity retained.
- Publication disabled/failed after confirmed completion → local-only/blocked, no external gate.
- Awaiting approval → capacity released, workspace retained. An already-admitted decision keeps capacity until the execution is reconciled.
- Approval resume → capacity acquired before forwarding; a lost provider-decision response retains capacity and is not replayed. Final Taskfeed workflow rework instead retries the same persisted Flowgraph request ID and objective, never inspecting the prior completed run as evidence about replacement admission.
- Restart → observe, adopt with a new capacity generation, never blindly replay.
