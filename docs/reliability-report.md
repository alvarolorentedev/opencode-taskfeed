# Taskfeed reliability and recovery report

Current as of v0.8.1 (2026-12-09). Taskfeed keeps one execution admission path, one delivery state machine and tri-state recovery (`found`, `not_admitted`, `unknown`). Unknown admission blocks and retains capacity.

## v0.8.1 corrections

| Failure | Root cause | Result |
|---|---|---|
| A stale canonical checkout blocked work whose remote base was current | Admission validated agents, workflows and configuration in the local canonical working tree. | New jobs validate at the fetched remote base worktree. OpenCode and Flowgraph resolve the selected agent/workflow there. The canonical checkout is never pulled, reset or merged. |
| Canonical and worktree registry comparisons produced false mismatches | Whole agent/plugin registries were compared across locations even though OpenCode project policy is not worktree-scoped. | Canonical/worktree whole-registry comparisons were removed. Worktree executable configuration and plugin digests stay pinned. |
| Existing jobs broke after unrelated configuration changes | Retries and rework re-validated against the latest canonical or main state. | Existing jobs keep their pinned execution context. Retry and rework compare only worktree-scoped policy and the pinned workflow hash. |
| A newly configured integration agent was not resolvable | The agent was validated against the canonical checkout and then constrained by the worktree snapshot. | The integration agent resolves lazily at the assigned worktree when delivery begins. |
| Native recovery could adopt the wrong prompt | Recovery searched for any prompt with the same job and attempt. | Recovery requires the exact deterministic request ID. |
| A root Flowgraph route pause retained capacity | Route pauses were mapped to provider waiting. | A quiescent route pause ends the job; unconfirmed native cleanup still blocks. |
| Approval and integration runs had no execution timeout | The standalone agent deadline applied only to implementation attempts. | The same deadline covers approval and integration runs. Waiting and permission states are not timed out. |
| Merged worktrees stayed behind | No cleanup ran after a confirmed merge. | Taskfeed attempts force-disabled cleanup after merge. Dirty, active or unowned worktrees are preserved and cleanup failure does not fail delivery. |

## Admission baseline

- A new job fetches the configured remote base branch, records that commit and creates its worktree from it.
- Agent and workflow validation is delegated to OpenCode and Flowgraph at that worktree.
- Taskfeed pins the resolved agent/config/plugin digests and Flowgraph workflow hash.
- Retry and rework keep the pinned context. Worktree configuration or plugin drift fails closed; task-authored changes cannot grant additional execution policy.
- `workspace.local_only: true` remains the explicit no-fetch policy.

## Verification matrix

| Scenario | Verification |
|---|---|
| Local main behind origin/main | Engine tests require validation at the prepared worktree. A real Flowgraph run completed a workflow that existed only on the fetched remote base and was missing from the canonical checkout. |
| Integration agent added remotely | Engine tests confirm the integration agent is not resolved at admission and is resolved at delivery in the assigned worktree. |
| Local main has unrelated uncommitted changes | The real native suite passed with a dirty, stale canonical checkout while the worktree used the fetched remote base. Engine tests reject canonical validation. |
| Existing worktree predates an agent or workflow update | Retry and rework tests keep the pinned context and verify the expected context reaches validation. Worker tests allow OpenCode-owned agent changes while rejecting worktree policy/plugin changes. |
| Rework after configuration changes | Review feedback continues with the pinned context; a changed latest configuration does not rewrite the job. |
| Interrupted native execution | Real OpenCode crash/restart preserved the session, attempt count and model calls without duplicate execution. |
| Interrupted Flowgraph node | Real Flowgraph recovered the interrupted node in the original run. |
| Route pause and terminal cleanup | Route pauses end as terminal; unconfirmed native cleanup remains blocked. |
| Merge cleanup | Confirmed merge attempts force-disabled cleanup and delivery still completes when cleanup is skipped. |

## Deterministic and package checks

- `bun run check`: 218 deterministic tests passed; 14 opt-in real tests skipped.
- `bun run build` passed.
- `bun run verify:pack` passed with OpenCode 2.4.6 loading the packed plugin with automation disabled and no Flowgraph, and returned the Desktop GUI bundle.
- Real native OpenCode suite: 4/4 passed against real worktrees and the deterministic mock provider.
- Real Flowgraph suite: 4/4 passed, including publication and remote-base-only workflow resolution.

## Not verified

- The real GitHub disposable-repository suite was not run. `RUN_REAL_GITHUB`, `TASKFEED_TEST_REPOSITORY`, `TASKFEED_GITHUB_ALLOWLIST` and an authorized disposable repository were not available.
- No combined run used a paid model provider, a real remote GitHub repository, atomic merge, or the integration agent writing to a real PR.
- A project agent definition added only to remote main may still be unavailable to OpenCode when the local canonical project policy does not expose it. Taskfeed validates at the assigned worktree, but OpenCode resolves project agent policy from the canonical project. Install the agent globally or update the canonical project policy in that case.
