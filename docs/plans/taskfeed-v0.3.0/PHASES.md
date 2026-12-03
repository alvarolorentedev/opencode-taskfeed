# Taskfeed v0.3.0 phased implementation

Read AGENTS.md, FEASIBILITY.md and SPEC.md before implementation. Work one phase and one local commit at a time. At each phase end update TRACKING.md with changes, exact results, deviations and remaining work. Preserve user config/runtime state. Do not publish, tag, push, deploy, create infrastructure or modify external repositories. Stop on an incorrect verified API assumption; do not silently substitute architecture.

## Phase 1 — lifecycle and activation

Objective: restore enabled projects from native TUI connection and safely reconcile durable jobs. Prerequisite: installed public signatures match FEASIBILITY.md.

Files: add src/project-contract.ts, src/runtime/project-catalog.ts, src/client/projects.ts, src/client/activation.ts; modify src/rpc.ts, src/index.ts, src/runtime/service.ts, src/runtime/engine.ts, src/storage/jobs.ts, src/config/load.ts, src/tui.tsx. Tests: add unit project catalog/activation cases and extend store/service/engine tests.

Ordered steps:
1. Add strict ProjectRef and ProjectInspection Zod schemas as specified.
2. Add inspectProject RPC with unavailable fault.
3. Add ProjectStore.hasRecoverableState using existing jobs and pending controls. Keep the existing per-project key derivation. Add one non-enumerable hashed-ID identity pin only after native canonical validation; it stores the last canonical path and refuses a mismatch without migration. Projects without config and without a pin do not create Taskfeed state.
4. In config loader prefer root `.taskfeed.yaml` and retain symlink-safe `.taskfeed/config.yaml` fallback. Keep existing missing/invalid config statuses.
5. Implement ProjectCatalog.inspect. Validate ref, absolute path and no parent segment; use ctx.worktree.list({projectID}) and require exact no-strategy canonical row; realpath and check Git top-level/common-dir identity via NodeCommandRunner with argument array, 3-second timeout and bounded output; load only canonical config. Do not return filesystem error text.
6. Compute effective enabled from override then YAML. shouldActivate is true for effective enabled or recoverable state: reservation, pending control, starting/running/paused/awaiting_approval, or blocked with executionRef/pendingDecision. Disabled queued/discovered alone is false.
7. Add strict snapshot support without changing legacy getSnapshot fallback. Make setEnabled serialize with engine tick/admission using existing exclusive queue; false acknowledgement must fence later admissions.
8. Track delayed initial tick timer, make stop idempotent, clear timeout and interval before releasing current lease generation. No change to generation fencing.
9. Implement native client discovery, canonical-only worktree filtering, exact {id,canonical} dedupe, max 4 concurrency, 12-second location timeout, cold plugin wait 5 seconds every 250ms, timeout/error isolation, cleanup abort. Do not call session API.
10. In TUI setup restore once and subscribe to data.on(\"server.connected\"); coalesce in-flight restore and dispose on cleanup. Closing page never stops service.

Activation pseudocode:

    projects = await client.project.list({archived:true}, {signal})
    for each nonarchived project, bounded to 4:
      worktrees = await client.worktree.list({projectID}, {signal})
      ref = exact no-strategy row only
      inspection = await anchor.inspectProject(ref)
      if inspection.shouldActivate:
        location = await timeout(client.location.get({location:{directory:ref.canonical}}), 12000)
        verify location id/canonical/directory
        wait up to 5s for plugin.list at 250ms intervals
      return row or row-local unavailable

Tests: canonical vs linked row; bad path/id, symlink, invalid config, missing location; override precedence; state eligibility; bounded calls; no session/model calls; isolate one project failure; reconnect coalescing/abort; stop timers/idempotency; disable fences admission. Commands:

    bun run typecheck
    bunx vitest run tests/unit/project-catalog.test.ts tests/unit/activation.test.ts tests/unit/service.test.ts tests/unit/project-store.test.ts
    bun run test:unit

Acceptance: compile and unit tests pass; no core-to-adapter dependency; no extra registry or census timer; no config mutation/model/session call. Stop if exact native identity or location activation cannot be verified.

## Phase 2 — cross-project RPC and projections

Files: modify src/project-contract.ts, src/rpc.ts, src/index.ts, src/runtime/project-catalog.ts and service strict snapshot as required; add src/client/overview.ts, src/ui/view-model.ts, tests for overview/contracts/view model.

Steps: add strict overview/capacity schemas; implement canonical-only getProjectOverview from strict existing snapshot with all status counters; include only attention states; implement getGlobalCapacity from the same existing CapacityManager; validate client response; project summaries preserve unknown counts for unavailable; order attention blocked, paused, review, running then newest-first/id tie-break; fetch capacity once per server batch; never sum project limits/capacity or request GitHub.

Tests: malformed/extra schema data rejected; all status keys initialized; unavailable != zero; strict failure while old getSnapshot behavior unchanged; worktree mutation/overview rule; same shared capacity view; two projects aggregate jobs while capacity read once.

Commands:

    bun run typecheck
    bunx vitest run tests/unit/project-overview.test.ts tests/unit/view-model.test.ts
    bun run test:unit
    bun run build

Acceptance: exact schemas and location routing; legacy snapshot/control behavior unchanged. Stop if capacity is not server-shared or strict read needs new persisted state.

## Phase 3 — native TUI dashboard

Files: add src/tui/dashboard.tsx, src/client/dashboard.ts, src/client/session-target.ts and src/ui/links.ts; modify src/tui.tsx, src/tui/commands.tsx, src/commands.ts, src/client/activation.ts, tests/real/tui-driver.py, tests/real/opencode.test.ts and targeted tests.

Steps: preserve /taskfeed page; exact normalized argument dashboard selects taskfeed-dashboard route, other command values remain unchanged; dashboard loads registry/overviews/capacity and shows availability, automation, counts, attention and actionable project/job details; project selection drills into existing page with registry-validated ref; session resolver verifies workspaceDirectory ?? canonical through location.get, fetches session.get by ID, checks the returned projectID and exact session location directory, then navigates with router.navigate({type:\"session\",sessionID}); preserve operation confirmations; replace 3-second page polling with changed/server.connected events, 250ms dirty batching, generation cancellation and explicit refresh.

Use OpenTUI's native `a` element only for validated HTTPS github.com issue and pull request URLs. The installed TUI context has no host `openExternal` API.

Tests: slash routing regression for existing commands; project route validation; unavailable row retained; correct worktree session opens; mismatched/missing session does not navigate; refresh coalescing/disposal; existing delete/escape behavior. Extend real TUI driver only after unit tests.

Commands:

    bunx vitest run tests/unit/commands.test.ts tests/unit/view-model.test.ts
    bun run test:unit
    bun run typecheck
    OPENCODE_BIN="$(command -v opencode)" bun run test:real:native

Acceptance: /taskfeed unchanged, /taskfeed dashboard available, no view polling, no guessed session navigation. Stop if route or session identity interfaces differ.

## Phase 4 — native Desktop extension

Files: add src/gui.tsx, src/gui/dashboard.tsx, vite.gui.config.ts; modify package.json and scripts/verify-pack.ts. Use @opencode/plugin/gui and gui() from @opencode/plugin/gui/vite. Export ./gui-experimental to dist/gui-experimental.cjs; preserve existing exports.

Steps: main setup owns connection census and abort lifecycle per current ServerRef; reconnect resolves fresh client; register native Taskfeed Dashboard Command and current-session Taskfeed Project command; open native dialog, render dashboard/project drilldown/back; capture server/ref; reuse overview and actions; preserve all action confirmations including ambiguous overrides/reset; use shared session resolver and ctx.tabs.open({server,id},{focus:true}); close view without altering automation; validate GitHub URL before ctx.system.openExternal; package bundle; verify packed file/export and actual plugin GUI endpoint.

Tests: presentation/action routing unit tests; verify-pack checks artifact/export; server GUI bundle endpoint is not Desktop-window proof. Manual smallest smoke: isolated disposable server with two projects, open dashboard from native Desktop, confirm both rows and capacity, drill into second project, navigate to exact worktree session, perform reversible pause/resume, close dialog, verify automation still enabled.

Commands:

    bun run typecheck
    bun run build
    bun run verify:pack
    bun run check

Acceptance: native API only, action RPC location exact, package artifact verifies, Desktop smoke result recorded honestly. If Desktop app unavailable, leave manual check pending and state that endpoint/pack checks do not prove GUI rendering. Stop if host cannot evaluate bundle; do not embed web UI or patch OpenCode.

## Phase 5 — two-repository integration and release readiness

Files: extend tests/real/opencode.test.ts and tests/real/tui-driver.py with two temporary independent Git repos, isolated OpenCode server and per-repo fake gh; update README.md, docs/operations.md, docs/configuration.md and add docs/releases/v0.3.0.md. Bump package.json and src/version.ts to 0.3.0 only after gates.

Fixture: same OpenCode server, temporary repo A/B with different git dirs/remotes, mock provider, deterministic fake gh routed by --repo, config allowlist, capacity=1, isolated DB/config/runtime and disposable users. Register with native API without opening sessions. Include a deleted registry path. No real GitHub.

Scenarios: restart server then attach TUI without /taskfeed or opening projects; observe both enabled repositories poll; mock authorized tasks in both; assert shared capacity max 1; disable A and prove B continues; linked worktrees remain observers; restart after admission and prove no duplicate execution; mark third path unavailable and retain healthy dashboard; close view but keep server and prove monitor continues; TUI and Desktop data derive from same contracts; select correct worktree session; run existing native and Flowgraph suites unchanged.

Categories: unit tests; mocked integration with two project stores/shared capacity/separate fake GitHub; real OpenCode runtime using the installed binary and mock provider; optional manual Desktop smoke. Do not present one category as another.

Final commands:

    bun install --frozen-lockfile
    bun run check
    bun run build
    bun run verify:pack
    OPENCODE_BIN="$(command -v opencode)" bun run test:real:native
    OPENCODE_BIN="$(command -v opencode)" bun run test:real:flowgraph
    RUN_REAL_OPENCODE=1 OPENCODE_BIN="$(command -v opencode)" bunx vitest run tests/real/opencode.test.ts -t 'multi-project'

Acceptance: every executed result recorded; mock model only; two real disposable repositories, restart, no command activation, global capacity, disable isolation, no duplicate execution, unavailable isolation and navigation all proven. Do not run real GitHub. Do not publish/tag/push/deploy. Stop if test requires paid quota, external mutation, production repo or unsupported API.
