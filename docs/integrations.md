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

Flowgraph is used only when `execution.type: workflow` selects a configured workflow for implementation or rework. Conflict resolution remains a dedicated native OpenCode agent. Taskfeed uses Flowgraph's public location-scoped API and does not read its storage or replace its internal gates. Restart recovery looks the exact recorded request ID up in Flowgraph's run inventory. `listRuns` returns only the currently stored runs up to 200, so an empty, short or truncated page proves neither non-admission nor inactivity; Taskfeed keeps the request, handle, reservation and worktree/PR, re-adopts an exact run if it reappears, and retires the attempt only on affirmative provider or harness evidence (a request-scoped lookup or tombstone from companion Flowgraph issue #17).

## Credential trust boundary

Taskfeed authorization identifies GitHub accounts; it does not establish which human or process controls an authorized account. If an implementation agent can use credentials belonging to a configured Taskfeed operator, malicious issue or review content could persuade that agent to post an authorized command as that account. Running the implementation agent and supervisor with the same platform identity weakens the separation between implementation and approval.

Canonical Taskfeed configuration protection, credential isolation and keeping supervisor privileges unavailable to implementation agents must be enforced by the OpenCode and execution environment. Taskfeed does not provide a credential manager, sandbox, prompt-injection detector or provider permission framework. External content can inform implementation but cannot itself authorize a Taskfeed operation or expand provider permissions.
