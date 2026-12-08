# Taskfeed reliability and recovery report

Taskfeed can reconsider admitted issues through GitHub and execute project and job controls through OpenCode's authenticated server command API. Recovery keeps the original job, branch and worktree. A durable completion record lets publication resume after a failed push or GitHub request without rerunning implementation.

## Defects and changes

| Failure | Root cause | Result |
|---|---|---|
| An old session or run stranded a failed job | Retry treated a saved reference as a live execution. Recovery accepted only blocked native jobs. | Taskfeed inspects the exact execution, archives confirmed inactive references and queues a bounded retry in the existing worktree. A safely resumable Flowgraph run continues in place. |
| A deleted or inaccessible provider reference blocked capacity | Missing, unavailable and ambiguous outcomes converged on the same recovery path. | A confirmed missing native session with durable prompt admission is reconciled against an exact job, attempt and worktree search. Flowgraph recovery looks for the exact identity through its public location-scoped API. Incomplete evidence retains capacity. |
| Uncommitted work required a maintainer commit | Completion and publication shared a clean-worktree requirement without an execution continuation. | Publication still requires a clean worktree. Resume lets the configured execution inspect the branch and finish attributable work. Prior summaries and earlier issue context are supplied when available. |
| A failed GitHub operation could lose successful execution evidence | Publication preceded durable recording of the completion and candidate SHA. | Taskfeed records the outcome and pins the candidate before GitHub effects. Retry uses that commit. Transient publication failures get bounded backoff. |
| GitHub ready labels and commands could leave a blocked job ignored | Discovery skipped any issue with an existing task key. Only the interactive interface exposed most controls. | Fresh authorized label events reconsider the existing job. Exact, unedited issue comments invoke the same controls. Durable outcomes allow reporting to resume after a restart. |
| An externally changed PR could leave a gate waiting for an impossible decision | Artifact validity was checked chiefly while validating decisions. | The open PR, PR identity, branch and exact head are checked while the gate is open. An invalid artifact stales the gate. Retrying after the PR is restored produces a new review. |
| A lost persistence response could duplicate or strand work | Job records and their issue indexes were written separately. Capacity or a worktree could be created before the next job record was durable. | The issue index is repaired from a durable job. Pre-admission restart reconciliation returns the job to its queue, reuses the already assigned worktree and preserves the attempt budget. Capacity release checks the supplied fence and current scheduler ownership. |
| A push or PR response lost after success could evade normal verification | An already-present remote head could reduce the publication scan to an empty range. | Recovery scans from a trusted base where the remote range cannot prove prior validation, validates the exact SHA and reuses an existing matching PR. |
| A lost approval-forwarding response could attach the previous execution outcome to new review feedback | Native reconciliation did not bind the proof to the deterministic feedback prompt. | Reconciliation requires the exact native prompt or a later Flowgraph revision. Unproven decisions keep capacity and are not forwarded again. |
| Long-running work could starve the scheduler lease heartbeat | Heartbeat work ran only inside the serialized tick. | The timer renews the lease while provider operations are outstanding. Flowgraph workers recheck the request, lease and claim immediately before admission. |

## Recovery verification matrix

| Scenario | Verification |
|---|---|
| Interrupted execution with dirty files | Native and Flowgraph engine tests exercise backoff, restart and preserved workspace references. A real OpenCode upgrade test preserves the uncommitted file, branch and prior commit through remote resume. |
| Failed execution with existing untracked files and commits | A real Git worktree test checks the unchanged commit and untracked file after re-adoption. The live GitHub test checks the original branch, job, worktree and interrupted file after authorized reconsideration. |
| Recorded inactive execution | Engine tests verify reference archival, capacity release and another attempt. The packed plugin's real upgrade test reconciles an interrupted v0.5.0 native session. |
| Missing execution with provider evidence | Deterministic tests cover deleted native sessions, stale Flowgraph references, alternate execution inspection and refusal when provider evidence is unavailable. |
| Ambiguous execution | Lost start responses, failed inspections, unavailable capacity storage and unresolved cancellation retain capacity. Tests verify a second execution is refused. |
| Publication retry | Failure injection preserves the candidate across an engine restart. A separate Git test loses the draft creation response after GitHub has created it and verifies reuse. Live GitHub verifies retry without a third execution. |
| Completed execution with uncommitted work | Both execution backends queue their configured execution in the same dirty worktree. Publication remains blocked until there is a valid commit. |
| Fresh ready-label reconsideration | Authorization, edited or unauthorized commands, replay across restart and existing job identity are covered in engine tests. The live GitHub issue recorded a successful reconsideration. |
| Repeated controls and concurrent ticks | Deterministic request IDs, durable control receipts, concurrent tick coalescing, index repair and publication retry tests cover duplicate prevention. |
| Restart and upgrade | Real OpenCode runs use the packed candidate. The upgrade starts from released Taskfeed v0.5.0 with existing state and restarts again during external review. The live GitHub harness also restarts the scheduler against the same state during interruption and review. |

## Deterministic and package checks

- `bun install --frozen-lockfile` succeeded without changing the lockfile.
- `bun run check` passed 231 deterministic tests. The default run skipped 14 opt-in integration cases.
- Five consecutive runs of the scheduler, Flowgraph worker and capacity suites each passed all 93 tests in the repeated set.
- `bun run build` and `bun run verify:pack` succeeded. The package check installed the tarball, loaded it in a real OpenCode server and retrieved the Desktop GUI bundle.

## Real integration evidence

OpenCode 2.4.4 loaded the npm package and exposed all 11 Taskfeed commands in the location command catalog. The test invoked those commands through the session command API, checked persisted setting and job state changes or explicit refusals, observed synthetic responses and recorded zero mock model calls for administration. The native and Flowgraph suites used real OpenCode sessions, Git worktrees and the deterministic mock provider. Flowgraph coverage included content review, a project-defined agent and workflow, and draft-PR rework and approval. The real multi-project test restored two configured repositories through an OpenCode client connection and confirmed that both respected the same capacity limit.

The disposable GitHub test verified issue admission, authorized ready-label recovery of interrupted work, an injected publication failure, publication retry without another implementation attempt, draft reuse, requested changes, a new exact review commit and approval after restart. GitHub and Git were live. The execution backend in this test was deterministic. The suite closed its issue and draft and removed its temporary branch during cleanup. [Disposable issue #23](https://github.com/alvarolorentedev/taskfeed-playground/issues/23) · [Draft PR #24](https://github.com/alvarolorentedev/taskfeed-playground/pull/24)

## Remaining limits

- OpenCode must activate the canonical location. Native clients can restore registered projects. An unattended headless server still depends on OpenCode location activation and disabling idle eviction.
- A deleted Flowgraph run without usable public identity, an unproven native admission, and an unavailable provider can retain capacity. Provider inspection is required where automation cannot prove inactivity; unknown admission blocks rather than starting a replacement.
- An agent or workflow can decline to commit, or unrelated files can keep the worktree dirty. Taskfeed reports the publication blocker and preserves the files.
- Live GitHub used a deterministic execution fixture. Real OpenCode used fixture GitHub responses and a mock model endpoint. A combined paid-provider run and mobile-client validation were outside the verified boundary.
