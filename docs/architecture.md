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
        └── optional Flowgraph workflow
              existing SDLC, agents and routing
```

Taskfeed and Flowgraph are sibling OpenCode plugins. Neither requires the other. Native agent execution is always available. Workflow execution is optional and uses Flowgraph's public location-scoped RPC.

## Module layout

```text
src/
  core/              portable contracts, state machine, approval parser, comments
  configuration/     strict YAML schema, repository discovery
  storage/           native KV job store, leases, global capacity
  sources/github/    gh CLI adapter
  executors/native/  existing OpenCode agent execution
  executors/flowgraph/ Flowgraph RPC adapter + worktree location worker
  workspaces/        OpenCode worktrees, Git branches, publication
  runtime/           plugin wiring, scheduler engine, RPC actions, recovery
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

Jobs store stable task identity, idempotency key, execution provider, attempts, workspace/branch, native session or Flowgraph run identity, gate identity and revision, reviewed commit SHA, capacity token and recovery errors. Native storage is the durable source of truth for execution ownership. GitHub is the source of truth for requirements and external decisions.

Labels are a synchronization surface, not a lock.

## Scheduler

Only the canonical owner polls and dispatches. Each tick:

1. verifies the scheduler lease;
2. loads trusted configuration and prepares the GitHub/execution adapters;
3. processes queued TUI controls;
4. reconciles capacity and active jobs;
5. polls GitHub at the configured interval;
6. dispatches queued jobs while respecting project/global capacity;
7. synchronizes labels and pending external decisions.

Only the canonical checkout can acquire the scheduler lease or execute a tick. Worktree observers reject enable/disable, pause, refresh, dispatch, cancel, retry, cleanup and workflow-control requests with an actionable error; they never execute those controls locally. The public engine and service entry points enforce this independently of startup.

A stale owner re-checks the lease before dispatch, before prompt submission, before forwarding decisions and before publication. If it loses ownership, it stops dispatching; a new owner observes existing sessions/runs and does not start replacements. Lease acquisition is atomic; stale takeover/release are serialized by a breaker and heartbeat uses an open descriptor. Capacity slots use token+generation fencing under a serialized mutex. These are local single-machine guarantees, not cross-host exactly-once execution.

## Worktrees

Taskfeed uses OpenCode's native worktree API, then creates/records a Taskfeed branch inside the linked worktree. The canonical checkout is never modified. Native sessions are created at the worktree location. Cleanup is explicit, inventory-checked, and refuses dirty worktrees. Branches are retained.

The Flowgraph worktree location worker invokes location-scoped RPC through the Taskfeed plugin instance at that location. This avoids using the canonical location for sessions that must run in isolation.

The canonical Flowgraph executor captures effective agent/plugin snapshots and publishes the canonical agent definitions to shared Taskfeed storage. The worktree Taskfeed plugin pins those definitions with OpenCode's agent transform. Worker requests carry the expected trusted-context snapshot, scheduler generation and expiry. The worker verifies trust, generation and cancellation immediately before each side-effecting RPC; stale or untrusted requests are answered without execution.

Native execution uses a deterministic OpenCode message ID for each job/attempt prompt and each decision continuation. Recovery requires exact job/attempt/worktree metadata and never adopts an arbitrary session.

## Publication

Native success requires a clean committed worktree; Taskfeed never creates a snapshot commit and never bypasses hooks. When publication is enabled, only a recorded Taskfeed branch is pushed (no force), a draft PR is created or reused, and the remote head SHA is verified. Draft status is mandatory and cannot be disabled by configuration. Review approval binds to that remote SHA and re-verifies the live PR and worktree immediately before acceptance and forwarding.

Publication inspects committed changes, not an unstructured textual diff: added/modified/renamed paths, protected/generated paths, symlinks, submodules, sizes and file content.

Flowgraph publication remains Flowgraph's responsibility. Taskfeed requires a linked draft PR with a matching head SHA and does not create a competing PR.

## Failure semantics

- Ambiguous admission/outcome → blocked, capacity retained.
- Native permission pending → blocked, capacity retained.
- Publication disabled/failed → local-only/blocked, no external gate.
- Awaiting approval → capacity released, workspace retained.
- Approval resume → capacity acquired before forwarding.
- Restart → observe, adopt, never blindly replay.
