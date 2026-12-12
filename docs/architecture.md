# Architecture

Taskfeed owns issue admission, scheduling, capacity, worktree allocation, publication orchestration, execution observation, cancellation, retry, and visualization. OpenCode and Flowgraph execute work and own their policies. Git decides whether a push succeeds. GitHub owns repository policy, review, and merge.

| Phase | Progress |
|---|---|
| Queued | Admit an authorized issue, wait for dependencies and capacity, prepare its worktree and execution request. |
| Executing | Observe the exact provider request until success, failure, cancellation, or uncertainty is confirmed. |
| Publishing | Read the assigned worktree's committed HEAD, push that exact SHA, then find or create its GitHub PR. |
| Review | Observe the associated PR. An authorized changes-requested review for its current head queues another execution. |
| Done | Retain the completed job and its operational history. |

One SQLite job model, scheduler, reconciler, and bounded automatic retry policy coordinate the five phases. A job keeps its provider, agent or workflow name, worktree, request identity, provider handle, result, candidate SHA, PR reference, and review receipts. It does not store a Taskfeed execution-policy snapshot or merge intent.

## Execution and worktrees

OpenCode owns agent permissions, tools, models, and project configuration. Flowgraph owns workflow execution and internal gates. Taskfeed records the configured provider and execution name and observes the provider's result. It checks request and worktree identity so it does not duplicate or adopt another job's execution.

A Git worktree isolates a checkout and branch. It is not an operating-system sandbox: code running through OpenCode has the permissions of the OpenCode process. OpenCode loads configuration at the selected location. Where repository-controlled configuration is not trusted to change permissions or add executable plugins, enforce that through OpenCode's managed policies. Taskfeed does not hash or enforce provider configuration.

## Publication

Publication starts after successful execution. Taskfeed obtains the committed HEAD from the assigned worktree and persists that candidate before publication. It verifies that the directory is the recorded worktree, the checked-out branch is the assigned branch, and the canonical Git remote points to the configured GitHub repository.

Taskfeed pushes the exact candidate SHA with standard Git, including `--recurse-submodules=no`. It does not force-push, bypass hooks, predict remote divergence, or inspect implementation content. Git and GitHub return the actual operation result. Taskfeed then reuses the associated PR or creates one and records the PR reference and commit SHA.

Initial publication, retry, and restart use the same operation. If Git has already received the candidate, the retry skips that push. If PR creation failed after a successful push, the retry reads the remote branch and reuses an existing PR before creating one. Agent execution is not repeated. Draft PRs are not rejected or promoted by Taskfeed.

GitHub push protection, repository policies, security scanning, CI, and external review remain responsible for their own checks. Taskfeed does not replace them.

## Review and merge

Taskfeed associates review feedback with the recorded PR and exact current head SHA. It deduplicates review IDs and makes one fresh reviewer authorization check at the execution boundary. There is no feedback-iteration cap; explicit review requests are separate from bounded automatic execution retries.

GitHub or an external engineering supervisor merges the PR. Taskfeed does not evaluate approvals for merging, inspect branch rules, or issue merge requests. It observes when its associated PR is merged or closed.

## Restart and migration

The SQLite database remains at `v4.sqlite`; existing jobs and worktrees are retained. The next open applies an in-place schema migration that strips obsolete policy and merge fields. A job already in `publishing` keeps its candidate, attempt, worktree, and completed execution handle; the migration clears the old publication blocker so the normal publication operation can resume it.

The project configuration schema remains version 4. Removed v4 keys are ignored during parsing and may be deleted from configuration files at any time. No issues, database, or committed work need to be recreated.

The OpenCode RPC provides one shared projection for Desktop, Mobile, and TUI. Display lanes, links, capabilities, and partial discovery data stay at the UI boundary.
