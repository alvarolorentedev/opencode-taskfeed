# Taskfeed v0.3.0 implementation tracking

Record exact commands/results and distinguish unit, mocked integration, real OpenCode and manual Desktop verification. Update after every phase and before its local commit.

## Phase 1 — lifecycle and activation
- Status: complete
- Changes: Added strict project/ref contracts and canonical project inspection RPC. Added canonical Git/worktree validation, explicit override and recoverable-state eligibility, a non-enumerable path continuity pin, bounded client catalog/activation with reconnect coalescing and request timeouts, TUI startup activation, symlink-safe .taskfeed config loading, disable/tick serialization, and idempotent scheduler shutdown.
- Validation: bunx vitest run tests/unit/project-catalog.test.ts tests/unit/activation.test.ts tests/unit/project-store.test.ts tests/unit/config.test.ts tests/integration/engine.test.ts — 5 files, 74 tests passed. bun run test:unit — 16 files, 100 tests passed. Final bun run check — passed, 20 files passed and 2 skipped; 175 passed and 10 skipped.
- Deviations: Added the hashed-ID identity pin because current projectKeyFor hashes both native ID and canonical path, making an old path undiscoverable after a move. It is not enumerable and never stores project membership or automation state.
- Remaining work: Phases 2–5. Full real OpenCode two-project activation remains pending phase 5.

## Phase 2 — shared multi-project RPC
- Status: complete
- Changes: Added strict project overview and shared global capacity RPCs, server projections using the existing project snapshot and CapacityManager, validated location-scoped client readers, and a shared dashboard aggregation/attention model. Kept legacy snapshot fallback behavior while strict overview reads fail closed on unavailable state. Added a ten-status zero-initialized counter map, actionable attention rows, unknown counts for unavailable projects, and capacity consistency detection.
- Validation: `bun run typecheck` — passed. `bunx vitest run tests/unit/project-overview.test.ts tests/unit/view-model.test.ts tests/integration/engine.test.ts` — 3 files, 63 tests passed. `bun run test:unit` — 18 files, 106 tests passed. `bun run build` — passed (version check and TypeScript build gate; package bundling is added in phase 4).
- Deviations: None.
- Remaining work: Phases 3–5. Multi-project aggregation against a running OpenCode server remains pending phase 5.

## Phase 3 — centralized TUI
- Status: complete
- Changes: Added `/taskfeed dashboard` routing and a native all-project dashboard, a shared non-polling dashboard controller with per-project refresh isolation and 250 ms change batching, registry-validated project drill-in, native session identity verification, and HTTPS github.com issue/PR links. Preserved the current `/taskfeed` controls and replaced its three-second timer with RPC change and `server.connected` refreshes. Added a real OpenCode TUI driver mode for dashboard rendering and project drill-in.
- Validation: `bun run typecheck` — passed. `bunx vitest run tests/unit/commands.test.ts tests/unit/session-target.test.ts tests/unit/dashboard-controller.test.ts tests/unit/view-model.test.ts tests/unit/links.test.ts` — 5 files, 16 tests passed. `bun run test:unit` — 21 files, 116 tests passed. `bun run build` — passed at v0.2.0. `OPENCODE_BIN="$(command -v opencode)" bun run test:real:native` — 3 real OpenCode tests passed and 6 skipped; mock provider and disposable fixtures, no paid quota. `OPENCODE_BIN="$(command -v opencode)" RUN_REAL_OPENCODE=1 bunx vitest run tests/real/opencode.test.ts -t 'centralized Taskfeed dashboard'` — 1 real standalone TUI dashboard and project-drill-in test passed.
- Deviations: The pinned `session.get` interface has no location request option. The resolver first verifies the expected canonical/worktree through `location.get`, then checks the session response's exact `projectID` and `location.directory`; it refuses navigation on either mismatch. The TUI transcript driver matches stable text fragments because stripping ANSI cursor movement can collapse adjacent words.
- Remaining work: Phases 4–5. Desktop UI, two-project restart validation and release readiness remain pending.

## Phase 4 — native Desktop
- Status: not started
- Changes:
- Validation:
- Manual Desktop smoke:
- Deviations:
- Remaining work:

## Phase 5 — end-to-end and release readiness
- Status: not started
- Changes:
- Validation:
- Real OpenCode multi-project result:
- Compatibility results:
- Deviations:
- Remaining work:
