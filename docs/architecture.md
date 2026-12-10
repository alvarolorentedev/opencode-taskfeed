# Architecture

Taskfeed is a work scheduler and delivery coordinator around existing OpenCode execution. It owns discovery, durable jobs, scheduling, worktrees, publication, approval and integration. It does not define agents, models, prompts, provider credentials, a workflow graph or an SDLC.

## Boundaries

```text
GitHub
  requirements, backlog, external decisions
        │
        ▼
Taskfeed
  discovery · scheduler · jobs · workspaces · publication · approval · integration
        │
        ├── one configured OpenCode agent
        └── optional Flowgraph workflow
              provider-owned agents, gates, routing and deadlines
```

Taskfeed and Flowgraph are sibling OpenCode plugins. Neither requires the other. Agent execution is fully supported without Flowgraph. Workflow execution uses only Flowgraph's public location-scoped RPC; Taskfeed never reads or modifies Flowgraph storage or internals.

## Lifecycle

```text
Discover → Queue → Allocate → Execute → Publish → Approve → Integrate → Complete

discovered → queued → starting → running → awaiting_approval → integrating → completed
                                  ├→ failed → queued (bounded retry)
                                  ├→ blocked
                                  └→ cancelled

awaiting_approval → running        (changes requested)
integrating       → awaiting_approval (material change)
```

`waiting` is an observation, not a job status. A provider that is waiting for a human gate, a native permission or its own recovery keeps the job `running`, retains capacity and is observed until it progresses, fails or is cancelled.

## One execution contract

Both execution modes implement one minimal port:

- `validate` returns the context to pin for a new execution.
- `start` creates and admits an execution and returns a handle.
- `inspect` returns `running | waiting | completed | failed | cancelled | blocked` plus a result.
- `continue` applies review feedback (agent session continuation or a fresh provider run).
- `cancel` confirms provider inactivity.
- `recover` returns `found | not_admitted | unknown`.

One admission helper checks the scheduler lease, capacity token and generation, job/run identity, cancellation and removal immediately before every new execution side effect. Unknown admission blocks and retains capacity; it never starts a replacement.

Observation and cancellation use the recorded provider handle and never revalidate against the current configuration. A continuation re-admits and re-pins the context at that boundary.

## Scheduler and capacity

Only the canonical checkout polls and dispatches. A project lease prevents duplicate schedulers; capacity slots are token+generation fenced under a local mutex. Global capacity is shared across projects in the local server boundary.

Capacity is released after confirmed execution completion or cancellation, or proven pre-admission rejection. Publication, review and delivery can wait without holding execution capacity. Waiting and continuable provider blocks retain it. A workflow's execution deadline belongs to Flowgraph; Taskfeed enforces `limits.execution_timeout_seconds` only for standalone agent executions, including approval and integration runs.

## Worktrees and publication

Taskfeed creates a detached worktree at a fetched base commit, records a durable workspace plan, and creates a Taskfeed-owned branch. The canonical checkout is never modified. Cleanup is explicit and refuses dirty worktrees.

Publication resolves an immutable candidate SHA, verifies fast-forward ancestry, scans every outgoing commit and newly reachable object, and pushes only the validated SHA. It never force-pushes or deploys. Before provider admission, it publishes a verified empty commit and records the linked draft PR. Candidate publication, review and integration reuse the recorded PR. Recovery reconciles unfinished GitHub operations from the same branch and publication record.

## Approval and integration

Approval and merge are independent:

| Approval \ Merge | manual | autonomous |
|---|---|---|
| **human** | human approves; human merges | human approves; integration agent prepares/verifies; Taskfeed merges |
| **autonomous** | integration agent approves read-only; human merges | agent approves; agent integrates; Taskfeed merges |

- Human approval is the default. Autonomous approval is explicit and requires the configured integration agent.
- The same integration agent is used for autonomous approval (read-only session) and integration (write-enabled session). There is no separate reviewer agent or approval subsystem.
- A job captures its delivery policy at publication. Current configuration may revoke autonomous approval or autonomous merge; it cannot silently add them to an existing job.
- The merge callback re-reads the job, gate, live PR, required checks, branch protection, leader and cancellation immediately before merging.

## Approval preservation

A clean target-branch integration that provably preserves the approved implementation does not require fresh approval. Taskfeed verifies:

- the approved candidate is the first parent;
- the integrated base is the recorded/exact target and the second parent;
- the merge tree equals `git merge-tree` of the two parents;
- the worktree is clean and the published remote head matches the verified local head.

Conflict resolution, extra commits or any unverifiable history require fresh approval. Loop prevention stores the verified candidate/base tuple and does not rerun integration for the same tuple.

## Failure semantics

- Ambiguous admission/outcome, missing sessions/runs, unconfirmed cancellation or a lost response → blocked, capacity retained.
- Provider waiting → `running` with a waiting reason; capacity retained; automatic continuation.
- Native permission pending → blocked, capacity retained; Taskfeed never approves it.
- Publication disabled/failed after confirmed completion → local-only/blocked.
- Approval/merge is never assumed from a comment, a provider gate or a stale PR state.
- No-change completion requires an explicit provider result, no unpublished implementation changes and no outstanding delivery obligation.

## Configuration and upgrade

Only configuration version 3 is supported. Old configuration versions and old job records are not read or migrated. The v0.8.0 upgrade is documented in [operations](operations.md): stop admissions, finish or cancel executions, verify capacity, back up state, reset Taskfeed state only, install v0.8.0 and the v3 configuration, then resume admission. GitHub issues, pull requests, branches, worktrees, commits and OpenCode sessions are preserved.
