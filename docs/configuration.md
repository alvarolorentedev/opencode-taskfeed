# Configuration v4

Taskfeed reads strict YAML from the canonical checkout. See the [examples](../examples) for complete configurations.

| Setting | Default and behavior |
|---|---|
| `source.repository` | `auto`. Resolves GitHub from the canonical Git remote. Set `owner/repo` explicitly when needed. |
| `source.labels` | `[agent-ready]`. Every listed label must have a current authorized application. |
| `source.enqueue_users` | Required GitHub logins for ready-label and issue-command authorization. |
| `source.ready_after` | Optional UTC timestamp. During migration, all ready events must be newer than this cutoff. |
| `execution.type`, `execution.name` | Required. Choose `agent` or `workflow` and the existing OpenCode agent or Flowgraph workflow. |
| `scheduler.enabled` | `false`. OpenCode controls can override this setting. |
| `scheduler.poll_interval_seconds` | 60. Repository observation interval. |
| `scheduler.concurrency` | 1. Per-project execution cap. |
| `workspace.remote`, `workspace.base_branch` | `origin` and the remote's default branch. The fetched base is pinned before worktree creation. |
| `workspace.local_only` | `false`. An explicit local-only base is available for projects with publication disabled. |
| `workspace.branch_prefix` | `taskfeed/`. Task branches are owned by their recorded jobs. |
| `limits.max_attempts` | 2. Bounded automatic attempts for a retryable failure. Explicit retry requires proven inactivity. |
| `limits.max_feedback_iterations` | 3. Bounds new PR changes-requested iterations. |
| `limits.execution_timeout_seconds` | 14,400 for native runs. Flowgraph deadlines are provider-owned. |
| `publication.enabled` | `false`. Required at intake and when publication occurs. |
| `publication.protected_paths` | Empty. Git-relative file or directory prefixes to reject in outgoing history. |
| `publication.secret_exceptions` | Empty. Each entry must match an exact path, blob SHA, scanner rule and line, with a reason. |
| `delivery.mode` | `manual`. `autonomous` requires publication, explicit reviewers, and verified GitHub protection. |
| `delivery.reviewers` | Empty. GitHub logins authorized to request rework and, for autonomous delivery, approve a candidate. |

Set the server plugin option `globalConcurrency` to a consistent value for all projects that share a Taskfeed state directory. The default is 1. Project-local concurrency may be lower. Automation and merge permissions are read again from canonical policy before external writes.
