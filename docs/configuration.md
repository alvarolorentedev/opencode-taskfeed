# Configuration v4

Taskfeed reads YAML from the canonical checkout. This is the minimal project configuration:

```yaml
version: 4

source:
  enqueue_users:
    - alvarolorentedev

execution:
  type: workflow
  name: development
  conflict_agent: build

scheduler:
  enabled: true
  poll_interval_seconds: 300
  concurrency: 2

limits:
  max_attempts: 3

publication:
  enabled: true

delivery:
  reviewers:
    - alvarolorentedev
```

Optional settings for repository selection, source labels and cutoff, workspaces, branch naming, and native execution timeout remain available.

| Setting | Default and behavior |
|---|---|
| `source.repository` | `auto`. Resolves GitHub from the canonical Git remote. Set `owner/repo` when needed. |
| `source.labels` | `[agent-ready]`. Ready-label events must have an authorized application. |
| `source.enqueue_users` | Required GitHub logins for ready-label and issue-command authorization. |
| `source.ready_after` | Optional UTC timestamp. Ready events must be newer than this cutoff. |
| `execution.type`, `execution.name` | Required. Choose `agent` or `workflow` and an existing OpenCode agent or Flowgraph workflow. |
| `execution.conflict_agent` | Optional native OpenCode agent used only for confirmed PR merge conflicts. Defaults to `build`; it is not a Flowgraph workflow. If it is unavailable, the conflict execution reports a blocker and preserves the worktree for retry or inspection. |
| `scheduler.enabled` | `false`. OpenCode controls can override this setting. |
| `scheduler.poll_interval_seconds` | 60. Repository observation interval. |
| `scheduler.concurrency` | 1. Per-project execution cap. |
| `workspace.remote`, `workspace.base_branch` | `origin` and the remote's default branch. The fetched base is pinned before worktree creation. |
| `workspace.local_only` | `false`. Local-only workspaces require publication to be disabled. |
| `workspace.branch_prefix` | `taskfeed/`. Task branches are owned by their recorded jobs. |
| `limits.max_attempts` | 2. Bounded automatic retries for retryable execution or publication failures. Explicit review requests do not count against this limit. |
| `limits.execution_timeout_seconds` | 14,400 for native runs. Flowgraph deadlines are provider-owned. |
| `publication.enabled` | `false`. Enables publication for newly admitted work and gates pending publication. |
| `delivery.reviewers` | Empty. GitHub logins authorized to request PR rework and delivery. A listed reviewer may use the PR conversation commands below, including as the PR author. |

## Pull request commands

PR commands must be posted as unedited comments by a `delivery.reviewers` account. The SHA must be the full current PR head commit.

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

`/taskfeed retry` and `/taskfeed cancel` also work on the associated PR. Existing issue-based commands remain available to `source.enqueue_users`. Ordinary comments and quoted or fenced command examples do not execute. A completion comment posted while rework is underway is stale when that work returns to Review; post a fresh completion command after reviewing the resulting commit.

## Migration from earlier v4 fields

The v4 schema version stays unchanged. `limits.max_feedback_iterations`, `publication.protected_paths`, `publication.secret_exceptions`, and `delivery.mode` are removed. The current reader ignores these keys, so recently migrated v4 files continue to load; remove the keys from YAML when convenient. Completion is authorized by the explicit PR comment, not a label.

The existing `v4.sqlite` database remains in place. Optional completion receipts, pending delivery intent, and conflict execution intent are stored on the existing job record; older records without those fields continue to load, and no new table or database reset is required. Review receipts remain historical when a pending delivery intent is cleared. Do not delete the database or recreate issues.

Set the server plugin option `globalConcurrency` to a consistent value for all projects that share a Taskfeed state directory. It defaults to 1. Project-local concurrency may be lower.
