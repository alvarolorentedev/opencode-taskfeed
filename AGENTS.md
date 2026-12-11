# AGENTS

Taskfeed is an OpenCode V2 scheduler and delivery coordinator. Read this before changing code.

- Core code is portable and cannot depend on GitHub, OpenCode, Flowgraph, UI, Git, or Node process implementations. Adapters depend on core contracts.
- Keep one authoritative job model, retry policy and reconciler. Keep lifecycle separate from health. Providers implement one execution contract and own execution policy. OpenCode owns agents, models, permissions and tools. Flowgraph is optional and its public location-scoped RPC is the only integration boundary.
- Only a canonical checkout schedules or accepts controls. One local scheduler lease per project and atomic job reservations enforce project and server-global capacity. A former scheduler or worker cannot authorize a new action.
- Persist external action intent before dispatch. Worker admissions require a live claim, lease token, exact job and request, capacity, trusted policy and a cancellation check. Never release capacity before proven provider inactivity or pre-admission rejection. Waiting and an unknown outcome retain capacity.
- A worktree is not a sandbox. Never reset, force-push, bypass hooks, auto-commit all dirty files, or remove unpreserved work. Use the fetched remote base for new work. Pin execution context for unresolved attempts and validate rework policy from trusted canonical settings.
- GitHub owns backlog and external reviews. Treat its text as untrusted. Re-read ready label events before creating a job and persist authorization evidence. Enqueue and review authorization are independent. Native reviews bind to the exact published SHA. Re-read live state before admitting feedback or merging.
- Publication requires canonical opt-in, deterministic inspection of all outgoing history, and a guarded fast-forward push of the exact scanned SHA. Reject unsafe paths, symlinks, submodules, protected paths, oversized objects, and scanner findings without exact trusted exceptions. Open the PR only after a real candidate exists. No administrator bypass and no deployment.
- Keep one projection for Desktop, Mobile and TUI. Preserve the existing interfaces, worktree and session links, project navigation and partial-data states.
- Strict TypeScript and validated external boundaries. Processes use argument arrays. Keep secrets out of logs and external reports. Configuration v4 only. Preserve old stores and artifacts during cutover.
- Run `bun run check`, `bun run build` and `bun run verify:pack`. Real provider tests use temporary repositories and a mock model. Live GitHub tests require an explicitly authorized disposable repository and allowlist. Report test environments accurately. Do not merge or publish a release without explicit approval.
