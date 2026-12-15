# Configuration v4

Taskfeed reads YAML from the canonical main checkout (shared by its symlink aliases and linked worktrees). This is the minimal project configuration:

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
  mode: manual
  reviewers:
    - alvarolorentedev
```

Optional settings for repository selection, workspaces, branch naming, and native execution timeout remain available.

| Setting | Default and behavior |
|---|---|
| `source.repository` | `auto`. Resolves GitHub from the canonical Git remote. Set `owner/repo` when needed. |
| `source.enqueue_users` | Required GitHub logins allowed to authorize `/taskfeed start` and issue-based retry or cancellation. |
| `execution.type`, `execution.name` | Required. Choose `agent` or `workflow` and an existing agent in the owning harness (an OpenCode agent or Codex profile) or Flowgraph workflow. The harness that owns admitted work comes from host registration, not from this file. |
| `execution.conflict_agent` | Optional native agent in the owning harness used only for confirmed PR merge conflicts. Defaults to `build`; it is not a Flowgraph workflow. If it is unavailable, the conflict execution reports a blocker and preserves the worktree for retry or inspection. |
| `scheduler.enabled` | `false`. The authoritative configured enable state. When explicit `true`, automation starts on initialization or restart unless runtime scheduling is paused; invalid or missing configuration never enables it. |
| `scheduler.poll_interval_seconds` | 60. Repository observation interval. |
| `scheduler.concurrency` | 1. Per-project execution cap. |
| `workspace.remote`, `workspace.base_branch` | `origin` and the remote's default branch. The fetched base is pinned before worktree creation. |
| `workspace.local_only` | `false`. Local-only workspaces require publication to be disabled. |
| `workspace.branch_prefix` | `taskfeed/`. Task branches are owned by their recorded jobs. |
| `limits.max_attempts` | 2. Execution attempts allowed within one authorized cycle (the initial implementation or one authorized rework/conflict resolution), including the first attempt. Automatic retries are bounded within that cycle; a later authorized cycle starts a fresh budget. Plain comments, duplicate commands, restarts and adoption of an existing execution do not consume it. |
| `limits.execution_timeout_seconds` | 14,400 for native runs. Flowgraph deadlines are provider-owned. |
| `publication.enabled` | `false`. Enables publication for newly admitted work and gates pending publication. |
| `delivery.mode` | `manual`. `manual` requires `/taskfeed merge`; `automatic` authorizes delivery after each successfully verified Taskfeed publication. Missing values default to `manual`; legacy `autonomous` is normalized to `automatic`. |
| `delivery.reviewers` | Empty. GitHub logins authorized to request PR rework, manual delivery, retry and cancellation. Reviewers also receive actionable review notifications. A listed reviewer may use PR commands as the PR author. |

`scheduler.enabled` is configuration, not runtime state. Edit `.taskfeed.yaml` and refresh or restart to change it. Pause/resume only suspends scheduling at runtime and is preserved across restarts; resuming a project whose YAML disables scheduling keeps it disabled. Legacy stored enable overrides are ignored on upgrade and are not converted to a pause.

## Pull request commands

Commands must be posted as unedited comments by a `delivery.reviewers` account. The command must be the exact first line; location selects the associated PR and Taskfeed resolves the commit internally.

```text
/taskfeed rework

## Required corrections

Describe the changes to make.
```

```text
/taskfeed merge
```

`/taskfeed retry` and `/taskfeed cancel` also work on the associated issue or PR. Ordinary comments, quoted or fenced examples, descriptions and native reviews do not trigger commands. Native reviews remain context for `/taskfeed rework`. In automatic mode, Taskfeed uses the same exact-SHA merge operation after a verified publication; external PR changes still require explicit reviewer authorization.

## Migration from earlier v4 fields

The v4 schema version stays unchanged. `limits.max_feedback_iterations`, `publication.protected_paths`, and `publication.secret_exceptions` are ignored legacy fields. Old `source.labels` and `source.ready_after` values are ignored; replace label admission with `/taskfeed start`. Existing configurations without `delivery.mode` remain manual. The legacy `delivery.mode: autonomous` value is normalized to `automatic`; use `automatic` in new configuration.

The existing `v4.sqlite` database remains in place. Command receipts, review windows, notification markers, manual or automatic delivery intents, and conflict execution intent use the existing job record; migration v6 fills compatible manual defaults and preserves active work. No new table or database reset is required. Do not delete the database or recreate issues.

Set the server plugin option `globalConcurrency` to a consistent value for all projects that share a Taskfeed state directory. It defaults to 1. Project-local concurrency may be lower.
