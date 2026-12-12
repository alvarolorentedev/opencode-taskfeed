# Taskfeed 2.0 rewrite comparison

The baseline is `cb276a9` (0.10.2). Counts use physical lines under `src` and include the same categories in both versions.

| Measurement | 0.10.2 | 2.0 |
|---|---:|---:|
| Production lines | 19,514 | 10,652 (45.4% fewer) |
| Orchestration driver | 4,443 in the runtime engine | 449 in the scheduler |
| Portable core | 1,664 | 835 |
| Lifecycle | 10 statuses, 45 edges | 5 phases, 11 edges |
| Configuration | v3, 30 field paths | v4, 22 field paths |
| Authoritative job state | Native KV jobs, separate capacity files, control queues and reconciliation checkpoints | One SQLite job row, transactional reservation, durable action receipts |
| Additional delivery runs | Configurable review and integration agent sessions | Provider workflow or external GitHub supervisor owns these actions |
| Review | Taskfeed gate comments, revision protocol, separate integration states | GitHub native reviews and rules, exact candidate validation, one delivery operation |

The total reduction fell short of the 50% target. The runtime engine, custom gate state and authority, special delivery agents, synthetic draft bootstrapping, legacy approval comments, and destructive capacity overrides were removed. The existing GUI and TUI layouts, project discovery and reduced-host client behavior, and Git publication and policy checks account for much of the remaining production code. Changing the source, provider, publication check or visualization client does not require adding a scheduler branch. The architecture and fixture-adapter tests enforce that boundary.

## Final corrections

Counts use the same physical-line method over tracked files under `src`. The baseline is the reviewed PR head `c89bc0754be1212d5cdb17ddb2c21994cbc4968f`.

| Measurement | Reviewed head | Corrected tree |
|---|---:|---:|
| Production lines | 10,895 | 10,652 (243 fewer; 2.2%) |
| Scheduler | 445 | 449 |
| Portable core | 851 | 835 |

`bun run check` passed with 170 tests passed and 12 skipped. The scheduler suite passed with 15 tests, including regressions for a restart racing with GitHub observation during failed rework and a confirmed PR merge while rework is active. `bun run build` passed. `bun run verify:pack` installed and verified the package; its OpenCode plugin-load smoke was skipped because `OPENCODE_BIN` was unset. The real OpenCode mock-model suites passed for native execution (8 tests) and Flowgraph execution (3 tests), including temporary worktree use.

After the final corrections, `RUN_REAL_GITHUB=1` against `alvarolorentedev/taskfeed-playground` passed (1 test). It exercised authorized intake, exact-SHA publication, PR reuse and refusal of unauthorized or mismatched-SHA merges. The test cleaned up its temporary issue, label, branches, PR and ruleset.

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

The final live GitHub playground run covered intake, exact publication, PR reuse and refusal to merge without valid authorization or at a different SHA. No independent review token was configured, so a positive protected merge and the external supervisor's production cutover remain unverified. The corrected GUI bundle was built and its package installed in the pack check, but OpenCode plugin loading was skipped because `OPENCODE_BIN` was unset. Desktop rendering and physical Mobile were outside the corrected run. SQLite coordination is local to one state directory. See [development](development.md) for reproduction.
