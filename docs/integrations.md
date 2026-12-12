# Integrations

## GitHub

Taskfeed reads the current issue and timeline before intake. An authorized label application is recorded before the ready label is consumed. Content from issues, comments, and reviews enters the provider as untrusted task context.

After publishing a commit, Taskfeed observes the associated PR and the existing repository comment feed. A native `CHANGES_REQUESTED` review or an authorized `/taskfeed rework` command for the exact published head starts rework in the same worktree. A completion command authorizes Taskfeed to request a merge of exactly the named SHA. GitHub owns all approval, CI, branch-rule, and merge enforcement. PR commands must be unedited, authored by a `delivery.reviewers` account, and posted on the associated open PR; authorized PR authors may issue them on their own PRs.

```text
/taskfeed rework

Reviewed commit: `FULL_COMMIT_SHA`

## Required corrections

Describe the changes to make.
```

```text
/taskfeed complete

Reviewed commit: `FULL_COMMIT_SHA`
```

`/taskfeed retry` and `/taskfeed cancel` also work on the associated PR for `delivery.reviewers`. Existing issue comments continue to accept `/taskfeed retry` and `/taskfeed cancel` from `source.enqueue_users`. Ordinary comments and quoted or fenced command examples are ignored. Command comments older than seven days are not discovered. Rework has precedence over completion. Failed rework blocks delivery until retried or replaced, and a completion command posted during rework expires when rework returns the PR to Review.

Taskfeed uses GitHub's synchronous merge endpoint with the exact authorized head SHA and merge-commit method. The endpoint does not support merge queues or stacked pull requests. A pending queue or other repository rejection is reported from GitHub's response. Taskfeed does not query rulesets, approvals, or merge readiness. Confirmed conflicts run the dedicated native conflict agent, publish to the existing PR, and require a new completion command.

### External engineering supervisor

Add the supervisor's GitHub login to `delivery.reviewers`. At each review decision, read the current associated PR head SHA and choose one command:

- For corrections, post `/taskfeed rework`, the exact reviewed SHA, and concrete instructions in the format above. Alternatively, submit a native `CHANGES_REQUESTED` review.
- To authorize delivery, post `/taskfeed complete` with the exact reviewed SHA. Do this only after the external review decision; Taskfeed will request the conditional GitHub merge and observe its result.

Do not post completion while rework is underway. After a successful rework or conflict resolution, review the newly published commit and post a fresh completion command. Use `/taskfeed retry` to explicitly resume an exhausted authorized operation and `/taskfeed cancel` to stop further local execution. GitHub and your CI decide whether repository requirements permit the merge.

## OpenCode agents

Taskfeed selects your existing agent and uses the public session and worktree APIs. A merge conflict uses the native `execution.conflict_agent` (default `build`) instead of the configured development workflow. This agent receives only the merge objective, assigned worktree, published commit, target branch, and pinned target SHA. If it is unavailable, Taskfeed reports the execution failure and preserves the worktree. OpenCode owns agent configuration, models, tools, and execution permissions. A Git worktree isolates a checkout; it does not sandbox processes at the operating-system level. Where repository-controlled configuration must not change permissions or add executable plugins, enforce that through OpenCode managed policies. When OpenCode asks for a permission, resolve it in the native session. An interrupt acknowledgement is followed by observation until the exact prompt has a durable terminal outcome.

## Flowgraph

Install Flowgraph only for workflow projects. Taskfeed starts and observes runs through the public location-scoped API. For external GitHub rework it starts a new configured workflow in the same Taskfeed worktree. Use Flowgraph's own interface for internal review loops, waits, gates and recovery. No provider storage is shared or accessed.
