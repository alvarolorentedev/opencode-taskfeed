# Architecture

Taskfeed owns issue admission, scheduling, capacity, worktree allocation, publication orchestration, execution observation, cancellation, retry, and visualization. OpenCode and Flowgraph execute work and own their policies. Git decides whether a push succeeds. GitHub owns repository policy, review, and merge.

| Phase | Progress |
|---|---|
| Queued | Admit an authorized issue, wait for dependencies and capacity, prepare its worktree and execution request. |
| Executing | Observe the exact provider request until success, failure, cancellation, or uncertainty is confirmed. |
| Publishing | Read the assigned worktree's committed HEAD, push that exact SHA, then find or create its GitHub PR. |
| Review | Receive authorized rework or completion commands for the associated PR. Coordinate rework, request the authorized exact-SHA merge, and observe GitHub's result. |
| Done | Retain the completed job and its operational history. |

One SQLite job model, scheduler, reconciler, and bounded automatic retry policy coordinate the five phases. A job keeps its original provider selection, worktree, request identity, provider handle, candidate SHA, PR reference, and historical review and completion receipts. Optional pending delivery and conflict intent fields recover those operations in the same Review phase; they do not create another state machine or worker. Existing v4 records load without those optional fields.

## Execution and worktrees

OpenCode owns agent permissions, tools, models, and project configuration. Flowgraph owns workflow execution and internal gates. Taskfeed records the configured provider and execution name and observes the provider's result. It checks request and worktree identity so it does not duplicate or adopt another job's execution.

A Git worktree isolates a checkout and branch. It is not an operating-system sandbox: code running through OpenCode has the permissions of the OpenCode process. OpenCode loads configuration at the selected location. Where repository-controlled configuration is not trusted to change permissions or add executable plugins, enforce that through OpenCode's managed policies. Taskfeed does not hash or enforce provider configuration.

## Publication

Publication starts after successful execution. Taskfeed obtains the committed HEAD from the assigned worktree and persists that candidate before publication. It verifies that the directory is the recorded worktree, the checked-out branch is the assigned branch, and the canonical Git remote points to the configured GitHub repository.

Taskfeed pushes the exact candidate SHA with standard Git, including `--recurse-submodules=no`. It does not force-push, bypass hooks, predict remote divergence, or inspect implementation content. Git and GitHub return the actual operation result. Taskfeed then reuses the associated PR or creates one and records the PR reference and commit SHA.

Initial publication, retry, and restart use the same operation. If Git has already received the candidate, the retry skips that push. If PR creation failed after a successful push, the retry reads the remote branch and reuses an existing PR before creating one. Agent execution is not repeated. Draft PRs are not rejected or promoted by Taskfeed.

GitHub push protection, repository policies, security scanning, CI, and external review remain responsible for their own checks. Taskfeed does not replace them.

## Review and merge

Taskfeed accepts native `CHANGES_REQUESTED` reviews and `/taskfeed rework` comments as equivalent rework inputs. PR comments must name the exact published head SHA and include nonempty corrections. Only `delivery.reviewers` can request these operations; their identity can also be the PR author. At execution admission Taskfeed rereads the comment by ID and verifies its PR, author, command, SHA, and instructions. Consumed feedback receipts suppress duplicate automatic admission, while `/taskfeed retry` can explicitly retry the same failed operation. New rework commands replace failed feedback and receive a fresh retry budget. An unresolved failed rework blocks delivery authorization.

An authorized `/taskfeed complete` PR comment names the full reviewed commit SHA. Taskfeed persists that receipt and a pending delivery intent before requesting GitHub's synchronous merge endpoint with that exact SHA. It never substitutes the current PR head. GitHub enforces approvals, checks, permissions, repository rules, and supported merge methods; Taskfeed does not inspect or predict them. Success is completed only after observing the associated PR as merged. Definite rejection remains in Review and requires fresh authorization. Uncertain responses retain the pending intent, poll the ordinary PR observation, and use the existing bounded retry and backoff. Rework and conflict execution do not run while that merge outcome is unresolved.

The synchronous endpoint supports merge, squash, or rebase methods but does not support merge queues or stacked pull requests. Taskfeed requests a merge commit and reports GitHub's actual response; repositories that require a merge queue need an external queue-capable path. A generic 405 is not treated as a conflict. Only a 405 followed by a targeted PR read that reports the same open head and `mergeable: false` starts conflict resolution.

For a confirmed conflict, Taskfeed pins the latest fetched target SHA in the existing job, then schedules a dedicated native OpenCode agent in the same worktree and PR. It does not run the configured development workflow or reuse its feedback prompt. Before publication Taskfeed verifies branch ownership, clean worktree, absence of unmerged files and `MERGE_HEAD`, and ancestry from both the published implementation and pinned target. A successful conflict publication returns to Review and requires a new `/taskfeed complete` command. Failed conflict work remains in the same worktree; ordinary rework can replace it only when the worktree is clean at the published commit with no in-progress merge.

## Restart and migration

The SQLite database remains at `v4.sqlite`; existing jobs and worktrees are retained. New optional JSON fields use the existing job record and require no new table or database reset. An uncertain merge response is reconciled by observing the associated PR; an accepted response is never resent until the PR observation establishes the result. A job already in `publishing` keeps its candidate, attempt, worktree, and completed execution handle.

The project configuration schema remains version 4. Removed v4 keys are ignored during parsing and may be deleted from configuration files at any time. No issues, database, or committed work need to be recreated.

The OpenCode RPC provides one shared projection for Desktop, Mobile, and TUI. Display lanes, links, capabilities, and partial discovery data stay at the UI boundary.
