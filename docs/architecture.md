# Architecture

Taskfeed owns issue admission, scheduling, capacity, worktree allocation, publication orchestration, execution observation, cancellation, retry, and visualization. OpenCode and Flowgraph execute work and own their policies. Git decides whether a push succeeds. GitHub owns repository policy, review, and merge.

| Phase | Progress |
|---|---|
| Queued | Admit an authorized issue, wait for dependencies and capacity, prepare its worktree and execution request. |
| Executing | Observe the exact provider request until success, failure, cancellation, or uncertainty is confirmed. |
| Publishing | Read the assigned worktree's committed HEAD, push that exact SHA, then find or create its GitHub PR. |
| Review | Receive authorized rework or delivery commands, coordinate automatic delivery intents, and observe the associated PR. |
| Done | Retain the completed job and its operational history. |

One SQLite job model, scheduler, reconciler, and bounded automatic retry policy coordinate the five phases. A job keeps its original provider selection, worktree, request identity, provider handle, candidate SHA, PR reference, and historical review and completion receipts. Optional pending delivery and conflict intent fields recover those operations in the same Review phase; they do not create another state machine or worker. Existing v4 records load without those optional fields.

## Execution and worktrees

OpenCode owns agent permissions, tools, models, and project configuration. Flowgraph owns workflow execution and internal gates. Taskfeed records the configured provider and execution name and observes the provider's result. It checks request and worktree identity so it does not duplicate or adopt another job's execution.

A Git worktree isolates a checkout and branch. It is not an operating-system sandbox: code running through OpenCode has the permissions of the OpenCode process. OpenCode loads configuration at the selected location. Where repository-controlled configuration is not trusted to change permissions or add executable plugins, enforce that through OpenCode's managed policies. Taskfeed does not hash or enforce provider configuration.

Taskfeed runs Git without a shell through Execa, with operation-specific hard timeouts and bounded output. A timed-out or transiently unreachable workspace Git operation is reported with its subcommand and redacted stderr and enters the existing bounded retry and backoff instead of blocking before an agent starts. Permanent Git failures remain blocked. Side-effecting operations are re-observed from the worktree, branch and remote before any retry.

## Publication

Publication starts after successful execution. Taskfeed obtains the committed HEAD from the assigned worktree and persists that candidate before publication. It verifies that the directory is the recorded worktree, the checked-out branch is the assigned branch, and the canonical Git remote points to the configured GitHub repository.

Taskfeed pushes the exact candidate SHA with standard Git, including `--recurse-submodules=no`. It does not force-push, bypass hooks, predict remote divergence, or inspect implementation content. Git and GitHub return the actual operation result. Taskfeed then reuses the associated PR or creates one and records the PR reference and commit SHA.

Initial publication, retry, and restart use the same operation. If Git has already received the candidate, the retry skips that push. If PR creation failed after a successful push, the retry reads the remote branch and reuses an existing PR before creating one. Agent execution is not repeated. Draft PRs are not rejected or promoted by Taskfeed.

GitHub push protection, repository policies, security scanning, CI, and external review remain responsible for their own checks. Taskfeed does not replace them.

## Commands, review context and delivery

Only exact top-level comments trigger remote operations: `/taskfeed start` on an issue; `/taskfeed rework`, `/taskfeed merge`, `/taskfeed retry` and `/taskfeed cancel` on its issue or associated PR. The comment location selects the target, the command selects the operation, and GitHub's authenticated actor supplies identity. Labels remain classification metadata. Native approvals, requested changes, inline comments and CI results remain GitHub data, not triggers.

At provider dispatch, Taskfeed revalidates the start or PR command against its author, body, location, current associated PR and review window, then consumes the durable event receipt. An edit does not create a new command. Rework review context is fetched only for an authorized command; it includes configured reviewers' current-cycle reviews and inline comments for the exact published SHA across every page, with instructions and review text kept in separate prompt sections. Ordinary discussion is not copied into the execution prompt.

Taskfeed keeps issue requirements, authorized instructions, review feedback and recovery context complete. Prompt assembly, durable job storage, review aggregation, command parsing and provider dispatch do not apply artificial byte or character caps or truncate content. Structured telemetry such as run summaries and UI fields keep their own display bounds. Historical feedback snapshots from older versions that may have been truncated are refreshed from authoritative GitHub review context within the original review-window, reviewer, PR and SHA boundaries instead of being treated as complete. For Flowgraph, Taskfeed honors only an advertised finite `capabilities.limits.maxObjectiveBytes` on the final assembled UTF-8 objective before `startRun`; the new no-application-limit contract uses null or absent limits. Definitive pre-admission provider rejections release the capacity reservation, while uncertain start responses retain the request and handle until provider state is confirmed.

`delivery.mode` defaults to `manual`. In manual mode, an authorized `/taskfeed merge` creates a pending delivery intent that points to its command receipt, review window and exact SHA. In `automatic` mode, a successful Taskfeed publication creates a pending intent bound to a publication identity, PR number and exact published SHA. No issue/PR observation, approval, label, unchanged rework, failed execution or external head creates automatic authorization. Both origins use the same `reviewJob`/`deliver` flow and GitHub conditional exact-SHA merge request. The stored intent and its status are written through the existing job revision and lease fence before crossing the provider boundary.

The provider's actual result drives orchestration. A confirmed merge completes only after Taskfeed observes the PR as merged. A definitive rejection clears the automatic authorization and requests reviewer intervention; it does not regenerate authorization or retry a repository-policy rejection. Temporary errors use the existing bounded retry and backoff. Uncertain or accepted responses are reconciled from the PR before another request. A head change invalidates the old authorization. Automatic mode never converts an externally updated revision into an automatic merge.

The GitHub synchronous merge endpoint does not support merge queues or stacked pull requests. Taskfeed uses the merge-commit method and reports GitHub's response; a repository requiring a queue needs its own queue-capable path. A generic 405 is not a conflict. Only a 405 followed by a targeted PR read that reports the same open head and `mergeable: false` starts conflict resolution.

For a confirmed conflict, Taskfeed pins the fetched target SHA in the existing job and schedules the dedicated native OpenCode conflict agent in the same worktree and PR. It does not run the configured development workflow or replay the implementation prompt. Conflict operations use the existing execution identity, handle, concurrency and retry. A valid resolution publishes a new commit to the existing PR. Manual mode requires fresh `/taskfeed merge`; automatic mode persists a new exact-SHA intent for the verified resolution publication. Consecutive automatic conflict resolutions are bounded by `limits.max_attempts` and the counter survives publication and restart. Exhaustion stops automatic delivery and notifies reviewers. Failed conflict work remains preserved in the same worktree.

The stored `attempt` counter is the monotonic execution identity: it fences request IDs and capacity generations and keeps increasing across every cycle. It is not a retry budget. `limits.max_attempts` bounds automatic retries inside one authorized cycle only, so a successful review iteration does not reduce the next cycle's budget. A confirmed conflict, a newly authorized rework or a reviewer retry starts a fresh cycle budget; recovery, restart and adoption of an existing execution keep it.

Actionable PR comments include a hidden marker keyed to the internal review-window identity. This lets external consumers deduplicate one notification while discovering a later decision request for the same SHA after unchanged or failed rework. Notification retries are bounded and reconciled by marker through normal scheduler reconciliation. Notification errors never repeat execution or publication.

## Restart and migration

The SQLite database remains at `v4.sqlite`; existing jobs and worktrees are retained. Migration v6 updates legacy completion and conflict receipts in place and defaults the automatic conflict counter without creating a new table. Command receipts, review windows, notification markers, manual or automatic delivery intents and conflict execution remain fields on the authoritative job row. Uncertain merge responses reconcile against the associated PR; completed execution awaiting publication is not restarted.

The project configuration schema remains version 4. Existing configurations without `delivery.mode` stay manual; legacy `autonomous` is normalized to `automatic`. Old `source.labels` and `source.ready_after` fields are ignored. Historical labels and comments do not become commands. Replace `agent-ready` automation with a top-level `/taskfeed start` issue comment. Existing admitted jobs, associations, worktrees, candidates, PRs and valid receipts continue in place.

The OpenCode RPC provides one shared projection for Desktop, Mobile, and TUI. Display lanes, links, capabilities, and partial discovery data stay at the UI boundary.

Client data loading is shared too. `src/client` owns request timeouts and caller cancellation, native-location project identity checks, and one event/polling/visibility lifecycle. A full dashboard refresh rescans the registry; a project change re-reads only that project and shared capacity. Views bind to `TaskfeedDashboardController`, `ProjectBoardController` or `createProjectLive` instead of keeping their own refresh timers, stale-response guards or duplicate polling. Bounded concurrency stays native (`mapLimit`); no cache framework is part of the client runtime.
