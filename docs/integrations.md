# Integrations

## GitHub commands

Taskfeed discovers top-level issue comments through its existing repository-wide incremental comment feed. A command is the exact first line of the comment. The issue or PR containing the comment selects the target, and GitHub's authenticated comment author supplies the actor identity.

| Location | Command | Result |
|---|---|---|
| Associated issue | `/taskfeed start` | Authorize initial implementation (`source.enqueue_users`) |
| Associated PR | `/taskfeed rework` | Authorize corrections (`delivery.reviewers`) |
| Associated PR | `/taskfeed merge` | Authorize delivery of the currently reviewed revision (`delivery.reviewers`) |
| Associated issue or PR | `/taskfeed retry` | Retry the same saved operation (`source.enqueue_users` or `delivery.reviewers`) |
| Associated issue or PR | `/taskfeed cancel` | Stop future local execution or delivery requests (`source.enqueue_users` or `delivery.reviewers`) |

Commands need no arguments. Start and rework comments may contain instructions after the command line. Merge, retry and cancel comments contain only their command. Ordinary discussion, quoted examples, fenced examples, issue and PR descriptions, native review bodies, CI results and labels never trigger Taskfeed operations.

Native approvals, requested changes, inline comments and CI results remain normal GitHub data. They do not execute or merge work. On `/taskfeed rework`, Taskfeed gathers current-cycle native feedback from configured reviewers and combines it with any authorized command instructions. Issue title and description are requirements data; unrelated discussion is not copied into the execution prompt.

## Delivery modes

Manual mode is the default. Reviewers receive a PR comment after a publication and choose `/taskfeed rework` or `/taskfeed merge`. A confirmed merge conflict runs the dedicated native OpenCode conflict agent in the same Taskfeed worktree, publishes to the same PR, and requires a fresh `/taskfeed merge`.

Set `delivery.mode: automatic` to authorize delivery after a successful, verified Taskfeed publication. This includes changed rework and conflict-resolution publications. Taskfeed uses the same native exact-SHA merge request as manual mode. GitHub enforces repository rules and returns the result. A definitive rejection is not retried automatically; reviewers receive an actionable notification and can rework or explicitly merge. Temporary and uncertain outcomes use the existing bounded retry and reconciliation.

Automatic mode never authorizes an external PR head, an unchanged rework result, or a revision from failed work. An external head change is adopted without discarding local work, then reviewers receive a fresh manual decision window. Changing from automatic to manual suppresses unsent automatic intents; an already accepted merge remains under observation. Changing from manual to automatic does not auto-deliver an existing review.

## External reviewer and supervisor discovery

Taskfeed puts this marker in every PR comment that requests a new reviewer decision:

```text
<!-- taskfeed:review:v1:<job-id>:<review-window-id> -->
```

The marker is keyed to the internal review window, not just the commit SHA. A later unchanged or failed rework can therefore publish a new marker while linking the same SHA. Consumers should deduplicate by the full marker; deduplicating only by SHA would hide a valid later request.

An external supervisor can discover notices without Taskfeed database access by polling the GitHub REST API once per configured repository:

```text
GET /repos/{owner}/{repo}/issues/comments?since={overlapping-UTC-timestamp}&per_page=100&page=1
```

Continue pages while each page contains 100 comments. Select PR conversation comments containing `<!-- taskfeed:review:v1:` and deduplicate them by the complete marker. Keep an overlapping `since` timestamp between scans and rely on marker deduplication to cover timestamp boundaries and repeated results. Open the PR linked by the comment and post the command it describes. The notification lists only commands that apply to the current outcome and includes the ordinary commit link for traceability; no SHA is needed in a command.

The Taskfeed adapter uses GitHub's repository-wide issue-comment endpoint for its own incremental discovery and the integration tests exercise the endpoint and marker convention with a mocked Octokit fetch boundary. The actual Engineering Supervisor Dot has not been run against this procedure in this implementation environment, so Dot-level discovery remains unverified. No extra label or passive metadata is added; the PR comment is the discovery record.

## GitHub request budget

Octokit owns transport concerns: Link-based pagination, timeouts, cancellation and response/error headers. Taskfeed keeps the durable per-host/resource cooldown, spacing and request accounting in SQLite. `tests/integration/github-v4.test.ts` records the request sequence through the same Octokit fetch boundary production uses:

| Scenario | Recorded calls |
|---|---|
| Idle, two observations of one review job | 5 total: repository identity once, one comment page and one batched query per observation |
| Active, `/taskfeed rework` with native review context | 8 total: review-window PR read, comment page, batched query, live comment revalidation, GraphQL edit check, review and inline-comment reads |
| Multi-project, two repositories | 3 per repository: identity once, one comment page, one batched query; no cross-repository request |

The `0d11f32` baseline and the current client produce the same request sequences for these scenarios; the baseline run differs only in the fixture's client construction (the old transport boundary). These are fixture counts, not live GitHub measurements. A comment scan follows one `Link` page per request, and a full 100-comment page advances only after its command is acknowledged. Taskfeed does not poll per job, rescan complete PR lists, or retry mutation requests inside the client.

## Execution providers

OpenCode owns agent configuration, models, tools and execution permissions. A merge conflict uses `execution.conflict_agent` (default `build`) instead of the configured development workflow. It receives the target branch, pinned target commit and assigned worktree, resolves conflicts, validates affected files and commits a resolution. Taskfeed handles publication and delivery. A worktree isolates a Git checkout; it does not sandbox processes at the operating-system level.

Flowgraph is used only when `execution.type: workflow` selects a configured workflow for implementation or rework. Conflict resolution remains a dedicated native OpenCode agent. Taskfeed uses Flowgraph's public location-scoped API and does not read its storage or replace its internal gates. The OpenCode integration keeps that established RPC path. Portable hosts can inject `workflowHarness` or `portableFlowgraphWorkflowFactory` with a workflow-capable host harness; Taskfeed lazily imports the public FlowGraph portable runtime and storage exports only when workflow mode is used, with workspace-specific state and stable run/request IDs. Direct agent mode uses the shared native harness adapter (contract version 1) and never starts a workflow or requires FlowGraph; supported optional package versions are `@alvarolorentedev/opencode-flowgraph` `>=3.1.0 <4` (pinned and tested with 3.1.0). The portable workflow state directory is `$XDG_STATE_HOME/opencode-taskfeed/flowgraph/<project-key>/<workspace-key>/` by default, outside the assigned worktree and isolated by workspace; a host may inject its own storage instead.

When available, Taskfeed uses FlowGraph's request-scoped `findRun({ requestID })`. An affirmative `not_found` for an uncertain admission with no prior handle retires only the stale request and retries through the normal authorized path; a lookup error, mismatched workspace or a missing record after a handle was already observed remains unknown and keeps the reservation. Older Flowgraph releases without `findRun` fall back to `listRuns`, which returns only the currently stored runs up to 200, so an empty, short or truncated page proves neither non-admission nor inactivity; Taskfeed keeps the request, handle, reservation and worktree/PR, re-adopts an exact run if it reappears, and retires the attempt only on affirmative provider or harness evidence.

### Shared native harness adapters

The OpenCode host automatically feature-detects the optional FlowGraph harness exports (`NATIVE_HARNESS_CONTRACT_VERSION` 1 and `createOpenCodeHarnessAdapter`). When present, direct single-agent execution uses native session creation, verbatim prompt submission, inspection, permission waiting, accepted-versus-confirmed cancellation, submission-state tri-state and conservative session recovery directly without starting a workflow. Prompt content travels as session data rather than argv, so long and multibyte objectives are not truncated or limited by command-line size. Agent discovery rejects hidden, subagent or non-selectable agents before a session is created. OpenCode idle-background observations stay registered on the adapter path so completion, cancellation confirmation and orphan recovery wait while background work remains. Taskfeed reads both legacy nested `metadata.taskfeed` and new flat `taskfeed.*` session/message metadata, so existing sessions continue through upgrades and fallback to the built-in bridge. Missing, older or incompatible FlowGraph packages fall back to Taskfeed's existing OpenCode bridge; there is no harness setting and no second workflow engine. Other hosts provide their own adapter automatically through the same host composition boundary.

### Execution ownership across harnesses

The harness that owns admitted work comes from the host registration that loaded Taskfeed (OpenCode today), not from configuration. Before any external admission side effect Taskfeed persists the harness, adapter (`agent` or `workflow`), deterministic execution identity, request ID, attempt, host instance and optional connection scope in the job snapshot. Adapters record the native handle as soon as it exists: OpenCode keeps `sessionID`/`promptMessageID`/`rootSessionID` and sets `nativeID` to the session ID, including the execution identity in its session and prompt metadata; Flowgraph keeps `runID`/`runRevision` and sets `nativeID` to the run ID. The runtime lease owner remains separate and is never used as execution ownership.

Inspect, cancel, recover, orphan inspection and rework route only to the recorded owner harness and the pinned adapter. A host whose harness or active adapter does not match makes no provider call, has no cross-harness fallback, skips the job without claiming it or changing its health or failure state, leaves an executing job reserved, and does not reserve a queued rework or prepare its worktree. A different instance of the same harness may continue the attempt only from positive provider evidence matching the exact job, attempt, request, execution/native identity and worktree; unavailable hosts, disconnected providers, empty or truncated inventories and mismatched identities stay `unknown` and keep the reservation, handle and capacity. Only affirmative non-admission or confirmed inactivity permits a fresh authorized attempt. Legacy rows are assigned `opencode` by migration v9 only when their recorded request or handle establishes native OpenCode or Flowgraph provenance; unproven legacy rows stay unowned until a fresh reservation, and no active legacy row is reinterpreted from current configuration or another harness. Superseded attempts stay in the capped `executions` audit history and orphan retirement records the ownership snapshot it retires. Flowgraph worker claims validate that the recorded execution owner is still the workflow adapter with matching request and attempt.

### Concurrent host participation and capability preflight

Multiple host runtimes sharing one project database coordinate through local SQLite only. The canonical source leader is sole GitHub poller and publication/review/delivery coordinator; other runtimes (and the leader itself) run execution workers that read the leader's shared observation and claim individual Queued/Executing jobs with expiring, never-reused per-job claim tokens. A queued claim also atomically reserves a project/global capacity slot, so a refused claim leaves the queued job untouched. Reservation and dispatch intent are committed under the claim, and an expired or superseded owner cannot verify, save, publish or merge. Flowgraph location workers accept read calls from a live runtime heartbeat and mutation calls only while the caller holds the current job claim with matching dispatch intent and revision. Runtime heartbeat (`runtimes`) is worker liveness, separate from source leadership and durable execution ownership; the global limit is the minimum active runtime/lease limit.

Before claiming dispatchable work, the runtime checks capabilities read-only: the configured native agent must be listed by the host, or the configured Flowgraph workflow must exist and be valid at the location, and the host capability API must be available. No session, worktree or model call is created, and Taskfeed does not evaluate or replace provider permissions or policy. An incompatible or unavailable host skips the candidate without a claim, capacity use, health change or failure, continues to lower-priority eligible candidates, and leaves the job for a compatible host. If a runtime crashes before dispatch, a compatible runtime dispatches once after claim expiry; if it crashes after dispatch, takeover only observes or recovers, never starts another execution, and unknown outcomes keep ownership, reservation and capacity. Recovery relies on persisted dispatch/delivery intents, exact-SHA push/PR reuse and uncertain-merge observation for any external call that was already in flight.

Taskfeed imposes no application-level limit on issue requirements, authorized start or rework instructions, current-window review feedback or recovery context. The assembled objective is preserved byte-for-byte through prompt assembly, durable job storage, retry, restart and dispatch to native OpenCode and Flowgraph providers. Taskfeed does not truncate, summarize or rewrite oversized content.

For Flowgraph compatibility with companion issue #25, Taskfeed reads the advertised `capabilities.limits.maxObjectiveBytes` before `startRun`. Only a finite positive number is treated as a limit: Taskfeed compares the final assembled objective's UTF-8 byte size against it before admission. An objective over an advertised limit is rejected before `startRun` with a non-transient diagnostic reporting the actual bytes, advertised limit, no-truncation policy and upgrade/retry guidance; the capacity reservation is released. A null, absent, unavailable or malformed capability value imposes no fallback cap and leaves the decision to `startRun`. Definitive start rejections (`invalid_input`, `invalid_state`, `invalid_workflow`, `not_found`, `unsafe_path`, `too_many_runs`, `project_busy`) are pre-admission results: Taskfeed releases the reservation and does not leave a handle; `project_busy` stays a bounded transient retry, while other definitive rejections wait for an explicit compatible retry. Uncertain transport or provider responses keep the request, handle and reservation and are re-observed rather than treated as proof that no execution was admitted.

Historical feedback snapshots created by older Taskfeed versions may contain feedback truncated to 8,000 characters or lack separately stored instructions. When an original review-window boundary can be reconstructed from stored feedback, the review window or review context, Taskfeed re-reads the authoritative reviewer-scoped review and inline-comment context from GitHub using that window, the command timestamp, associated PR and exact published SHA. Taskfeed does not pretend a truncated snapshot is complete: if the original GitHub context cannot be reloaded, the operation fails with an explicit diagnostic instead of silently using the shortened text. A snapshot without reconstructable boundaries is retained as stored history and never claimed to be recovered. Commands that older versions rejected for exceeding 8,000 bytes were never admitted; post a fresh command.

## Credential trust boundary

Taskfeed authorization identifies GitHub accounts; it does not establish which human or process controls an authorized account. If an implementation agent can use credentials belonging to a configured Taskfeed operator, malicious issue or review content could persuade that agent to post an authorized command as that account. Running the implementation agent and supervisor with the same platform identity weakens the separation between implementation and approval.

Canonical Taskfeed configuration protection, credential isolation and keeping supervisor privileges unavailable to implementation agents must be enforced by the OpenCode and execution environment. Taskfeed does not provide a credential manager, sandbox, prompt-injection detector or provider permission framework. External content can inform implementation but cannot itself authorize a Taskfeed operation or expand provider permissions.
