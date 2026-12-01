# Luna handoff — Taskfeed v0.3.0

## Objective

Restore explicitly enabled registered canonical repositories from OpenCode's native TUI/Desktop client connection, provide per-project management and a same-server dashboard, and navigate to the correct verified native session. Keep Taskfeed independent of Flowgraph and preserve current execution, approvals, capacity and recovery safety.

## Read first

1. Repository AGENTS.md.
2. [FEASIBILITY.md](./FEASIBILITY.md) for verified host interfaces, evidence and blockers.
3. [SPEC.md](./SPEC.md) for exact contracts, lifecycle, ownership, errors and UI behavior.
4. [PHASES.md](./PHASES.md) for ordered files, steps, tests, validation and stop conditions.
5. [TRACKING.md](./TRACKING.md) to record phase outcomes.

## Ordered phases

1. Lifecycle and automatic project activation.
2. Shared multi-project RPC.
3. Centralized TUI visualization.
4. Native Desktop per-project/dashboard visualization.
5. Two-repository runtime integration and release readiness.

## Decisions Luna must not revisit

- Native clients restore from OpenCode project.list and canonical worktree.list rows using location.get and location-scoped Taskfeed RPC. No second registry.
- A non-enumerable hashed-project-ID path pin prevents a moved native project from silently opening a new Taskfeed state bucket. It does not enumerate projects, store enablement or drive activation.
- There is no server-global plugin start hook or public idle pin. Bare server without TUI/Desktop activation is upstream-blocked. Document experimental.location_idle_timeout=false for long-lived server monitoring. Never change global config, monkey-patch or create dummy sessions.
- enabledOverride wins over YAML. Enabled is explicit opt-in. Disabled empty projects do not activate. Existing active/recoverable state can activate only to reconcile.
- Canonical checkout alone owns scheduler. Worktrees are observers.
- Same OpenCode server only. Existing ProjectStore owns project state, existing CapacityManager owns global capacity. No alternate state ledger/scheduler.
- Desktop uses experimental native ./gui-experimental and Flowgraph's gui() packaging pattern. No web view.
- Validate native session project and directory before navigation.
- No version bump until gates pass. No publish, push, tag or deploy.

## Execution rules

- Read AGENTS.md and complete SPEC.md before changing code.
- Execute one phase at a time.
- Do not revisit Sol's resolved architecture.
- Do not expand scope or add speculative improvements.
- Reuse existing implementations where specified.
- Run phase-specific validation before progressing.
- Fix regressions introduced in the current phase.
- Preserve user config and runtime state.
- Keep each phase small and independently reviewable.
- Stop and report if verified API assumptions are incorrect or a material decision is missing.
- Never silently implement alternative architecture.
- Never claim validation passed unless executed.
- At phase end record changes, test results, deviations and remaining work in TRACKING.md.
- Commit each completed/validated phase locally, following repository conventions.

## Validation

    bun install --frozen-lockfile
    bun run check
    bun run build
    bun run verify:pack
    OPENCODE_BIN="$(command -v opencode)" bun run test:real:native
    OPENCODE_BIN="$(command -v opencode)" bun run test:real:flowgraph
    RUN_REAL_OPENCODE=1 OPENCODE_BIN="$(command -v opencode)" bunx vitest run tests/real/opencode.test.ts -t 'multi-project'

Real tests use two disposable independent local Git repositories, mock provider, deterministic fake GitHub CLI, isolated OpenCode DB/config/runtime and no paid quota. Do not run real GitHub tests or mutate unrelated repositories. Desktop smoke is manual if automation is unavailable and must be reported separately from bundle/API tests.
