# Taskfeed 2.0 rewrite comparison

The baseline is `cb276a9` (0.10.2). Counts use physical lines under `src` and include the same categories in both versions.

| Measurement | 0.10.2 | 2.0 |
|---|---:|---:|
| Production lines | 19,514 | 10,829 (44.5% fewer) |
| Orchestration driver | 4,443 in the runtime engine | 410 in the scheduler |
| Portable core | 1,664 | 816 |
| Lifecycle | 10 statuses, 45 edges | 5 phases, 11 edges |
| Configuration | v3, 30 field paths | v4, 22 field paths |
| Authoritative job state | Native KV jobs, separate capacity files, control queues and reconciliation checkpoints | One SQLite job row, transactional reservation, durable action receipts |
| Additional delivery runs | Configurable review and integration agent sessions | Provider workflow or external GitHub supervisor owns these actions |
| Review | Taskfeed gate comments, revision protocol, separate integration states | GitHub native reviews and rules, exact candidate validation, one delivery operation |

The total reduction fell short of the 50% target. The runtime engine, custom gate state and authority, special delivery agents, synthetic draft bootstrapping, legacy approval comments, and destructive capacity overrides were removed. The existing GUI and TUI layouts, project discovery and reduced-host client behavior, and Git publication and policy checks account for much of the remaining production code. Changing the source, provider, publication check or visualization client does not require adding a scheduler branch. The architecture and fixture-adapter tests enforce that boundary.

## GitHub observation

In the v4 transport test, 12 warm polls over one repository made the following requests. These are deterministic fixture measurements, excluding one-time repository identification and targeted boundary verification.

| Workload | REST | GraphQL | Total | Recurring issue or PR detail reads |
|---|---:|---:|---:|---:|
| Idle | 12 | 0 | 12 | 0 |
| 20 active runs | 24 | 12 | 36 | 0 |
| 20 PRs in review | 24 | 12 | 36 | 0 |
| 100 completed jobs | 24 | 0 | 24 | 0 |

One repository-wide command scan remains available with completed history. An actual command can trigger a targeted verification. At v0.10.2, the existing simulated six-repository workload measured 492 REST requests in one hour. Its historical review test measured 70 requests for two review jobs over one hour, including independent decision polling. The workloads and fixtures differ. The v4 fixture counts requests. GitHub reported a cost of one point for a live batch of 20 issues and one point for a live batch of 20 issues and 16 PRs with review metadata. GitHub's rate-limit headers drive pacing and deferral.

## Verification and limitations

The deterministic suite, build and pack smoke passed. OpenCode 2.4.6 ran native worktree execution, restart recovery, project-defined agents, Flowgraph execution and no-change completion, and rework for both providers with mocked model and GitHub endpoints. Real TUI runs covered project and aggregate navigation, compact layouts, and multi-project restoration. The reduced-host project and aggregate paths were exercised against a real OpenCode server.

The live GitHub playground verified intake, exact publication, PR reuse, review data, and refusal to merge without the required review or at a different SHA. A positive protected merge and the external supervisor's production cutover require an independent review identity and remain unverified. The packed GUI bundle loaded through real OpenCode. Desktop rendering and physical Mobile were outside that smoke test. SQLite coordination is local to one state directory. See [development](development.md) for reproduction.
