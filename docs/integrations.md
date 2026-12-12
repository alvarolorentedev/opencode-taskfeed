# Integrations

## GitHub

Taskfeed reads the current issue and timeline before intake. An authorized label application is recorded before the ready label is consumed. Content from issues, comments, and reviews enters the provider as untrusted task context.

After publishing a commit, Taskfeed observes GitHub's native pull request reviews. An authorized **Request changes** review for the current PR head starts another execution on the same worktree. Taskfeed checks the reviewer once at the execution boundary and deduplicates review IDs. GitHub and external reviewers own approval and merging. Issue command comments accept exactly `/taskfeed cancel` or `/taskfeed retry`, require an enqueue identity, and expire after seven days. The command must remain unedited.

### External engineering supervisor

For automated rework, configure the supervisor to read the current PR head SHA and submit a native `CHANGES_REQUESTED` review with actionable feedback. Add its GitHub identity to `delivery.reviewers`. GitHub, your CI, and your external reviewer decide whether work meets repository requirements and when to merge.

## OpenCode agents

Taskfeed selects your existing agent and uses the public session and worktree APIs. OpenCode owns agent configuration, models, tools, and execution permissions. A Git worktree isolates a checkout; it does not sandbox processes at the operating-system level. Where repository-controlled configuration must not change permissions or add executable plugins, enforce that through OpenCode managed policies. When OpenCode asks for a permission, resolve it in the native session. An interrupt acknowledgement is followed by observation until the exact prompt has a durable terminal outcome.

## Flowgraph

Install Flowgraph only for workflow projects. Taskfeed starts and observes runs through the public location-scoped API. For external GitHub rework it starts a new configured workflow in the same Taskfeed worktree. Use Flowgraph's own interface for internal review loops, waits, gates and recovery. No provider storage is shared or accessed.
