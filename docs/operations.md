# Operations and command migration

## Day-to-day operations

Use the canonical Taskfeed board or existing OpenCode server controls to inspect jobs, refresh provider/GitHub state, pause scheduling, retry, cancel, archive or clean settled work. The five phases remain Queued, Executing, Publishing, Review and Done.

- **Retry** resumes the saved operation. It does not authorize another SHA. Execution retries require confirmed provider inactivity; delivery retries reuse their recorded manual or publication-derived SHA.
- **Cancel** prevents future local execution and unsent merge requests. If a merge request may have reached GitHub, Taskfeed retains its intent and observes the PR before deciding what happened.
- **Archive and clean worktree** remain local trusted operator controls. Cleanup only removes a verified clean worktree after a settled outcome.
- Automatic mode never retries a definitive repository or permission rejection. The reviewer can rework or post a new `/taskfeed merge` after addressing the provider response.
- A failed rework does not discard unpublished changes or remove the existing PR. After provider inactivity and publication settlement, a reviewer may retry that rework, request different corrections, or explicitly `/taskfeed merge` the current published revision.
- A transient workspace Git failure, such as a timed-out fetch or status read before an agent starts, uses the existing bounded retry and backoff instead of waiting for a manual retry. The job diagnostic names the Git subcommand, timeout and redacted stderr; permanent failures remain blocked. GitHub/network failures keep their own classification.

### Recovering an externally updated PR worktree

Taskfeed adopts an external PR head without resetting or cleaning its assigned worktree. If a later rework cannot fast-forward the worktree because it contains dirty or divergent local work, Taskfeed leaves that work intact and marks the job `workspace_sync` with its worktree path and current published SHA.

To recover:

1. Open the linked Taskfeed worktree from job details. Run `git status` and preserve uncommitted changes by committing them on the Taskfeed branch or saving a patch outside the worktree.
2. Fetch the associated PR branch using the configured remote, then integrate it into the Taskfeed branch with a normal merge. For example, from the assigned worktree, use `git fetch <remote> <taskfeed-branch>` and `git merge <remote>/<taskfeed-branch>`. Resolve and commit any conflicts. Do not reset, rebase or force-push.
3. Use the existing **Retry** control in Taskfeed or post `/taskfeed retry` on the associated PR. Taskfeed verifies that the current published SHA is an ancestor of the worktree and resumes the already authorized rework.

If the worktree is missing, its branch identity changed, or the Git state cannot be recovered safely, keep all files and commits in place and use the local Taskfeed worktree/session controls to inspect or repair that same worktree. Retry again after repair. Taskfeed will not delete the worktree, replace the PR, or silently start an unrelated execution.

## Upgrade from Taskfeed 2.1

1. Keep the existing Taskfeed database and worktrees. Let active Executing and Publishing jobs settle or use the existing cancellation/recovery controls; do not abandon unknown provider executions.
2. Keep `source.enqueue_users` and `delivery.reviewers`. Remove old `source.labels` and `source.ready_after` entries when convenient. Set `delivery.mode: manual` explicitly if reviewer delivery is desired. Configurations without the field already default to manual. A legacy `delivery.mode: autonomous` becomes `automatic`; write `automatic` in updated YAML.
3. Stop external automation that applies `agent-ready` to start jobs or watches labels for lifecycle transitions. Replace intake with an issue comment whose first line is `/taskfeed start`. Replace old completion commands with `/taskfeed merge`; no command needs an issue, PR or SHA argument.
4. Do not replay old labels or historical comments as new authorization. Existing admitted jobs, execution handles, candidates, worktrees, PR associations, command receipts and review records are retained by SQLite migration v6. Active review jobs open a fresh review window before accepting new delivery or rework commands.
5. Update Engineering Supervisor and other automations to discover actionable PR comments through GitHub's repository-wide issue-comment API and deduplicate by the full `taskfeed:review:v1` marker. See [external supervisor discovery](integrations.md#external-reviewer-and-supervisor-discovery).
6. Enable scheduling and verify a single disposable issue through `/taskfeed start` before switching production automations.

Priority labels such as `priority-high`, `priority-normal` and `priority-low` remain classification metadata. `agent-ready`, `agent-completed` and other previous lifecycle labels never authorize operations after migration.

## State and recovery

Taskfeed stores operational data in one private SQLite job table under `$XDG_STATE_HOME/opencode-taskfeed` or `~/.local/state/opencode-taskfeed`. Migration v6 updates records in place. Back up with SQLite's backup interface or after stopping every Taskfeed plugin location, including the WAL if present. Do not delete the database or recreate issues to migrate.

An automatic publication intent names its successful publication, PR and exact SHA. A manual intent names its command receipt and review window. Restarts reuse those intents; consumed commands are not redispatched. Notification comments can be retried through normal reconciliation without repeating execution or publication. For an uncertain merge, Taskfeed observes the associated PR before retrying. GitHub remains the authority for whether delivery succeeded.
