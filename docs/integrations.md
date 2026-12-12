# Integrations

## GitHub

Taskfeed reads the current issue and timeline before intake. An authorized label application is recorded before the ready label is consumed. Content from issues, comments, and reviews enters the provider as untrusted task context.

After publishing a scanned commit, Taskfeed uses GitHub's native pull request reviews. GitHub's latest effective review for a configured identity must match the current linked PR head. Use **Request changes** to submit feedback and **Approve** for final review. Issue command comments accept exactly `/taskfeed cancel` or `/taskfeed retry`, require an enqueue identity, and expire after seven days. The command must remain unedited.

### External engineering supervisor

Update the supervisor before enabling the migrated project. It should take the current PR head SHA, submit a native `CHANGES_REQUESTED` review with actionable feedback or an `APPROVED` review using GitHub, and attach its review to that exact SHA. Add its GitHub identity to `delivery.reviewers`. Configure its check as required in GitHub if your repository already uses that integration. The PR author and the reviewer must be distinct for GitHub approval. Verify the supervisor's identity and native review on a disposable PR before cutover.

### Autonomous merge

Taskfeed uses a synchronous SHA-preconditioned GitHub merge only when authorized at intake and in current canonical configuration. Supply an active, readable branch ruleset requiring approval and stale-review dismissal, without bypass actors. GitHub must report the PR clean and approved and Taskfeed must see an authorized approval of the exact scanned head. Configure any checks in GitHub. GitHub-managed merge queues, unreadable rulesets, and rules with bypass actors require manual or GitHub-managed delivery. Taskfeed never manages repository rules or enables auto-merge.

## OpenCode agents

Taskfeed selects your existing agent and uses the public session and worktree APIs. OpenCode owns prompts beyond the task context, models, tools and permissions. When OpenCode asks for a permission, resolve it in the native session. An interrupt acknowledgement is followed by observation until the exact prompt has a durable terminal outcome.

## Flowgraph

Install Flowgraph only for workflow projects. Taskfeed starts and observes runs through the public location-scoped API and pins the resolved workflow hash. For external GitHub rework it starts a new configured workflow in the same Taskfeed worktree. Use Flowgraph's own interface for internal review loops, waits, gates and recovery. No provider storage is shared or accessed.
