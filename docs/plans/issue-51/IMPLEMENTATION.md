# Issue #51 implementation: authoritative XState durable job lifecycle

Status: implemented on `taskfeed/issue-51-fd50fc68`, rebased on `main` at `5f1c2a5` (merged into the task branch at `bb6b925`).

## Architecture delivered

- `src/core/job.ts` contains the one authoritative typed XState v5 machine (`jobMachine`), the factual context schema, typed domain events, pure guards/assignments and derived selectors/projection. Transitions are applied with pure `initialTransition`/`transition`/`resolveState`; effects are never returned by autonomous actors.
- Durable persistence is one versioned document per job: `{ version: 1, value, context }`. `ProjectDatabase` validates it with Zod, saves it under the existing revision CAS and lease fence, and derives capacity from `json_extract(body, '$.value.executing')` with a rebuilt index. Removed persisted mirrors: `phase`, `reserved`, `outcome`, `cancellation`, `request.dispatched`, `pendingDelivery.status` and `reviewNotice.status`. Conflict failure is an explicit context latch advanced only by machine events (never derived from transient health) and preserved losslessly by migration v8.
- Public contract: `./core` `JobRecord` accepts both the versioned snapshot and the legacy flat projection (`JobRecord.parse(flatJob)` remains compatible), and `ExecutionProvider.requestID` receives the next-attempt copy as `job.attempt`. The generic `change()` patch export was removed because it bypassed lifecycle invariants; the follow-up commit that carries these corrections is a release-bearing breaking commit documenting the persisted-format and `./core` contract change.
- `src/core/scheduler.ts` and `src/core/review.ts` now are effect/timing drivers: they observe providers, workspaces, Git/GitHub and PRs, persist typed intent/result events before crossing external boundaries, re-observe on restart, and no longer apply partial patches or maintain a transition table. Generic `change()` and `Partial<Job>` persistence patches are deleted.
- `src/core/controls.ts` and `src/runtime/service.ts` use typed events for orphan retirement, candidate adoption, archive and workspace cleanup. `src/runtime/projection.ts` and RPC/GUI/TUI contracts remain one projection over the derived `Job` view.
- `src/storage/legacy-job.ts` holds the legacy v4-v7 row schema only at the migration boundary. Migration v8 converts every legacy row transactionally to the machine snapshot, preserves identity, authorization/history, receipts, worktrees, provider handles, pending operations, candidate/PR SHA and reserved capacity, and rolls the whole conversion back on failure. Migrations v6/v7 remain for older stores.
- Dependency: `xstate` `5.33.5` (stable v5, supports pure transitions) promoted to a production dependency; `bun.lock` updated. Feasibility measurement put its runtime footprint at about 19 KB minified / 6 KB gzip; the server runtime now carries that dependency. The GUI production build completes at 226.82 kB / 62.37 kB gzip (Vite reports the same bundle shape; no GUI source was added).

## Lifecycle states

Queued (`ready`, `cancelling`) → Executing (parallel admission `pending|dispatched` and cancellation `idle|requested`) → Publishing (`active`, `cancelling`) → Review (parallel delivery `awaiting|ready|uncertain|accepted` and cancellation `idle|requested`) → Done (`merged`, `local`, `noChange`, `failed`, `cancelled`, `closed`, `externalChange`, with eligible retry/re-enqueue transitions back to Queued). Factual data such as request ID/prompt, worktree, provider handle, candidate and artifact SHA, receipts, timestamps and audit history stays in context.

## Deleted responsibilities / layers

- Generic `change()` partial-patch mutation and manual transition table.
- Persisted derived mirrors and the matching `superRefine` contradictions.
- Manual field-clearing rules scattered across ~72 save sites (now owned by machine actions/state entry-exit).
- Draft `tests/feasibility/xstate-lifecycle.test.ts` scratch slice (replaced by production-machine tests in `tests/unit/lifecycle-machine.test.ts` and migration fixtures in `tests/unit/lifecycle-migration.test.ts`).

## Remaining responsibilities

Taskfeed still owns authorization/revalidation, priority/dependencies, capacity and atomic cross-project admission, worktree preparation, exact-candidate publication, review/rework/delivery/conflict orchestration, bounded retry policy, cancellation and recovery. OpenCode/Flowgraph execute work and own their internal policy; Git and GitHub own push/merge/repository policy. SQLite owns storage, transactions, CAS, leases, capacity queries, settings, remote cooldown state and worker coordination.

## Production LOC

Production TypeScript only (`wc -l`); tests and docs separate.

| File | Before (5f1c2a5) | After | Delta |
|---|---:|---:|---:|
| `src/core/job.ts` | 139 | 1,082 | +943 |
| `src/core/scheduler.ts` | 674 | 632 | -42 |
| `src/core/review.ts` | 352 | 335 | -17 |
| `src/core/controls.ts` | 67 | 46 | -21 |
| `src/core/ports.ts` | 153 | 161 | +8 (superseded-claim error) |
| `src/storage/database.ts` | 373 | 407 | +34 |
| `src/storage/legacy-job.ts` | 0 | 49 | +49 (new migration boundary) |
| `src/runtime/service.ts` | 432 | 435 | +3 |
| `src/runtime/server-commands.ts` | 250 | 250 | 0 |
| `src/runtime/projection.ts` | 45 | 45 | 0 |
| **Affected set** | **2,485** | **3,442** | **+957 (+38.5%)** |
| All production `src/**/*.ts(x)` | 11,830 | 12,787 | +957 (+8.1%) |

The line count is higher rather than lower: the explicit typed event vocabulary, pure machine transitions, snapshot validation and compatibility projection are now visible in one file instead of implicit in partial patches, while the effect driver could not lose its net I/O and message construction. No cosmetic compression, weakened checks or dormant legacy scheduler was used to hide the delta. The maintainer's decision explicitly made the 30–50% reduction an ambition rather than a delivery gate; the simplification is architectural (one authority, one durable representation, no generic patch layer, derived mirrors removed) even though LOC increased.

Tests/helpers added: `tests/unit/lifecycle-machine.test.ts` (398 lines), `tests/unit/lifecycle-migration.test.ts` (196 lines), `tests/helpers/job.ts` (79 lines); obsolete feasibility test removed (328 lines). Docs updated separately.

## Validation observed on the delivered tree

- `bun run check`: passed (`check:version`, `tsc --noEmit`, Vitest 49 files passed / 2 skipped; 432 tests passed / 12 skipped). Includes all unit/integration tests, table-driven transition/selector tests, conflict-latch and stale-CAS regressions, snapshot/restart/migration tests and architecture boundary checks.
- `bun run build`: passed (typecheck and Vite GUI production build: 226.82 kB / 62.37 kB gzip).
- `bun run verify:pack`: passed (`verify-pack: OPENCODE_BIN is not set; skipping the OpenCode plugin-load smoke test`; tarball installed and verified).
- Real OpenCode/Flowgraph/GitHub tests were not run in this environment (no `RUN_REAL_OPENCODE`, no authorized disposable GitHub repository / allowlist, and `OPENCODE_BIN` not set). Live GitHub and release publication were not performed.

## Residual risks / follow-ups

- Existing v4/v6/v7 stores convert in place via migration v8. Fixtures cover active/blocked/queued/publishing/review pending/manual/automatic/conflict/done merged/failed and rollback of an invalid store. The snapshot format is versioned; future schema changes require an explicit converter rather than silent parsing.
- `AGENTS.md` could not be edited from this workflow node because the harness protects it as a configuration path; `docs/architecture.md`, `docs/development.md`, `docs/operations.md` and this report carry the updated ownership, machine diagram, persistence/crash semantics and dependency-evaluation rule for maintainer sync into `AGENTS.md`.
- No live provider/Flowgraph/GitHub mutation was run; those environments remain unverified here.
