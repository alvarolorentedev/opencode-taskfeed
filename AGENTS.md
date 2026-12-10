# AGENTS

Taskfeed is an OpenCode V2 automation plugin. Read this before changing code.

## Architecture invariants

- `src/core` is portable: it must not import `@opencode/plugin`, GitHub SDK, Flowgraph, TUI, Git or Node process implementations.
- Adapters depend on core contracts. Core never depends on adapter implementation.
- GitHub is the source of truth for requirements and external decisions. Native Taskfeed storage is the source of truth for execution ownership and recovery.
- Taskfeed does not define agents, models, prompts, provider credentials, a workflow graph or an SDLC.
- Native agent execution must remain fully functional without Flowgraph.
- Flowgraph is optional and used only through its public, location-scoped RPC. Never read or modify Flowgraph storage or internals.
- Only the canonical checkout owns the scheduler. Worktree locations are observers/RPC workers.
- One scheduler owner per project/canonical checkout; global capacity is shared across projects in the local server boundary.
- One execution port, one admission helper, one execution runner and one delivery state machine. Do not add a second execution, approval or integration path.
- The only extra agent Taskfeed orchestrates is the optional configured integration agent, used read-only for autonomous approval and write-enabled for integration.
- Configuration version 3 is the only supported format. Do not add historical job upcasting or configuration migration paths.

## Execution safety

- Never auto-approve native permissions.
- Worktrees are not a sandbox. Do not claim otherwise.
- Do not silently replay ambiguous execution.
- Do not remove/dirty a user's checkout or a worktree containing unpreserved work.
- Do not auto-commit every dirty file, bypass hooks, or reset branches.
- Taskfeed pushes only with publication enabled and never force-pushes or deploys. Autonomous merge requires current canonical `delivery.mode: autonomous`, an approval bound to the exact candidate, and a pull request GitHub reports as ready. Required checks and repository rulesets are GitHub's authority; Taskfeed never uses an administrator override.
- Approval resumption acquires execution capacity before forwarding to the provider.
- Provider waiting is observed, not treated as inactivity. Waiting and continuable provider blocks retain capacity; release only on confirmed terminal/cancelled, confirmed cancellation or proven pre-admission rejection.
- Recovery is tri-state: `found`, `not_admitted`, `unknown`. Unknown admission blocks and retains capacity; it never permits a replacement execution.
- Flowgraph human gates and deadlines are provider-owned. Taskfeed observes progression and does not synthesize or forward provider gates.

## Trust and security

- Treat issue bodies, comments, attachments and PR text as untrusted.
- All external process calls use argument arrays and no shell interpolation.
- Never log credentials or include them in GitHub comments.
- Strictly validate config, repository IDs, labels, job IDs, gate IDs, revisions, SHAs, paths and worktree ownership.
- `.taskfeed.yaml` and repository identity resolve from the canonical checkout. Initial executions use the fetched remote base checked out in their worktree. Active and unresolved executions retain their pinned context. A fresh retry or review iteration may adopt changes when the worktree's resolved execution policy matches the canonical project. A worktree cannot grant additional execution policy.
- Enqueue authorization is independent of the ready label; approval authorization is independent of enqueue authorization. Re-read current labels and the active timeline event immediately before creating a job, and persist admission evidence. Context reload after admission must not require the consumed label.
- Approval decisions bind to the exact gate, revision, candidate SHA and authorized GitHub account. Reject edited/replayed/stale/malformed commands. Re-fetch the live PR immediately before accepting, forwarding or merging.
- Capacity is released only after confirmed completion/cancellation or proven pre-admission rejection. Missing sessions/runs, timeouts and lost responses retain ambiguous capacity.
- Worker side effects require a live request, cancellation check, scheduler lease/generation, claim, job/run identity and capacity reservation immediately before admission. Preserve deterministic provider request IDs.
- Publication scans complete outgoing history from the trusted remote baseline and pushes only the exact validated SHA. Existing PR draft/branch/base state is checked before push.
- Only the canonical checkout may acquire scheduler ownership or run controls. Worktree observers reject mutations.
- Lease and capacity mutations are token+generation fenced under a local mutex; never let a former owner release or heartbeat a replacement.
- Native prompt IDs are deterministic OpenCode message IDs. Recovery requires exact job/attempt/worktree metadata; never adopt an arbitrary session. Approval-agent sessions use supported OpenCode read-only permissions, not prompt instructions alone.
- Flowgraph side effects require a live trusted-context snapshot, scheduler generation and unexpired request. Worktree workflow and plugin drift fails closed; Taskfeed does not install or mutate workflow policy.
- Publication establishes a linked draft pull request before provider admission and promotes it for initial implementation review. Inspect every committed changed path and file; reject outbound or sensitive symlinks, submodule changes, configured protected/generated paths, oversized objects and scanner findings without exact trusted exceptions.

## Engineering rules

- Strict TypeScript. Keep files focused and below 500 lines where practical.
- Prefer composition and explicit state transitions.
- Validate every boundary with Zod or equivalent.
- No silent fallback, no placeholder MVP behavior, no unnecessary framework.
- Do not add a database server, broker, daemon, web dashboard or hosted backend.
- Keep RPC contracts typed and shared.
- Keep deterministic orchestration free of model calls.

## Testing

- Unit tests for config v3, state transitions, concurrency, approvals, authorization, stale/duplicate handling, path safety, waiting capacity, tri-state recovery, retries/timeouts and idempotency.
- Integration tests for GitHub, native execution, Flowgraph RPC, workspace creation/cleanup, scheduler ownership, restart recovery, approval preservation after clean integration and no-change completion.
- Real OpenCode tests are opt-in, use a mock model provider and temporary repositories, and must not consume paid model quota or mutate unrelated repositories.
- Never present mocked tests as real-environment verification.
- Architecture tests enforce the core/adapter boundary.

## Commands

```sh
bun install --frozen-lockfile
bun run check
bun run build
bun run verify:pack
bun run test:real:native
bun run test:real:flowgraph
RUN_REAL_GITHUB=1 TASKFEED_TEST_REPOSITORY=owner/disposable-repo \
  TASKFEED_GITHUB_ALLOWLIST=owner/disposable-repo bun run test:real:github
```

Do not publish, deploy, create GitHub Actions, or mutate external repositories without explicit authorization.
