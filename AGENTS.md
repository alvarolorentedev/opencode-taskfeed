# AGENTS

Taskfeed is an OpenCode V2 scheduler and publication coordinator. Keep the product subtractive: coordinate operations and observe results, while systems that own policy make their own decisions.

- Keep one authoritative SQLite job model, scheduler, reconciler, and bounded automatic retry policy. Keep the five lifecycle phases: queued, executing, publishing, review, done.
- Taskfeed owns authorized issue intake, scheduling, priorities, dependencies, capacity, worktree allocation, publication orchestration, execution observation, cancellation, retry, and visualization.
- OpenCode owns native agent execution, permissions, tools, models, and project configuration. Flowgraph owns workflow execution and internal gates. Use its public location-scoped RPC only. Worktrees isolate Git checkouts; they are not operating-system sandboxes.
- Preserve execution request identity, provider handle, worktree ownership, duplicate-execution prevention, cancellation checks, and capacity until provider inactivity is confirmed. Waiting or an unknown execution outcome retains capacity.
- Use a fetched remote base for new work. Never reset, force-push, bypass hooks, auto-commit all dirty files, or remove unpreserved work. Do not make Taskfeed a provider-policy verifier.
- Git decides whether a push succeeds. Publication pushes the exact committed candidate with standard Git and `--recurse-submodules=no`, then reuses or creates the associated PR. GitHub and repository tooling own repository policy, scanning, checks, review, and merging. Taskfeed does not inspect implementation content or merge PRs.
- GitHub owns issue and review facts. Re-read ready-label events before admission and persist intake authorization. Authorized changes-requested reviews bind to the associated PR and current commit; deduplicate review IDs and check authorization once at the execution boundary.
- Keep one projection for Desktop, Mobile, and TUI. Preserve the existing interfaces, worktree and session links, project navigation, and partial-data states.
- Use strict TypeScript and validated external boundaries. Processes use argument arrays. Keep secrets out of logs and external reports. Configuration remains v4 and old stores migrate in place.
- Run `bun run check`, `bun run build`, and `bun run verify:pack`. Real provider tests use temporary repositories and a mock model. Live GitHub tests require an explicitly authorized disposable repository and allowlist. Report test environments accurately. Do not merge or publish a release without explicit approval.
