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
| `scheduler.enabled` | `false`. OpenCode controls can override this setting. |
| `scheduler.poll_interval_seconds` | 60. Repository observation interval. |
| `scheduler.concurrency` | 1. Per-project execution cap. |
| `workspace.remote`, `workspace.base_branch` | `origin` and the remote's default branch. The fetched base is pinned before worktree creation. |
| `workspace.local_only` | `false`. Local-only workspaces require publication to be disabled. |
| `workspace.branch_prefix` | `taskfeed/`. Task branches are owned by their recorded jobs. |
| `limits.max_attempts` | 2. Bounded automatic retries for retryable execution or publication failures. Explicit review requests do not count against this limit. |
| `limits.execution_timeout_seconds` | 14,400 for native runs. Flowgraph deadlines are provider-owned. |
| `publication.enabled` | `false`. Enables publication for newly admitted work and gates pending publication. |
| `delivery.reviewers` | Empty. GitHub logins authorized to request rework on the associated PR's current head. |

## Migration from earlier v4 fields

The v4 schema version stays unchanged. `limits.max_feedback_iterations`, `publication.protected_paths`, `publication.secret_exceptions`, and `delivery.mode` are removed. The current reader ignores these keys, so recently migrated v4 files continue to load; remove the keys from YAML when convenient. Automatic delivery remains an ecosystem capability owned by GitHub or the external engineering supervisor.

The existing `v4.sqlite` database migrates in place on startup. Taskfeed strips obsolete job policy, publication-intent, merge-intent, and feedback-iteration fields. A blocked job in `publishing` keeps its job ID, issue authorization, worktree, recorded candidate SHA, execution attempt and provider handle; the old health and retry blocker are cleared so normal publication reconciliation resumes it. Active execution requests and PR references are preserved. Do not delete the database or recreate issues.

Set the server plugin option `globalConcurrency` to a consistent value for all projects that share a Taskfeed state directory. It defaults to 1. Project-local concurrency may be lower.
