# Configuration

Configuration lives at `.taskfeed.yaml` in the canonical checkout. It is strict YAML validated with Zod. Unknown keys are rejected. Worktree copies are ignored by the scheduler. Only version 3 is supported.

## Full example

```yaml
version: 3

source:
  repository: auto
  labels: [agent-ready]
  status_labels:
    running: agent-running
    review: agent-review
    blocked: agent-blocked
    completed: agent-completed

execution:
  type: agent          # or workflow
  name: build

scheduler:
  enabled: false
  poll_interval_seconds: 60
  concurrency: 1

workspace:
  base_branch: main
  # local_only: false   # only for repositories that never fetch

limits:
  max_attempts: 2
  max_feedback_iterations: 3
  execution_timeout_seconds: 14400
  retry_backoff_seconds: 30

approvals:
  mode: human           # human | autonomous
  authorized_users: [alice]
  enqueue_users: [alice]

delivery:
  mode: manual          # manual | autonomous: who merges
  # integration_agent: integrator

publication:
  enabled: true
  remote: origin
  base_branch: main
  branch_prefix: taskfeed/
```

## Reference

| Key | Default | Notes |
|---|---|---|
| `source.repository` | `auto` | `auto` requires one GitHub remote; otherwise use `owner/repo`. |
| `source.labels` | `[agent-ready]` | Trigger labels. |
| `source.status_labels` | documented labels | Taskfeed-owned status labels. |
| `execution.type` | required | `agent` or `workflow`. No fallback. |
| `execution.name` | required | Existing native agent or Flowgraph workflow ID. |
| `scheduler.enabled` | `false` | Durable override can change at runtime. |
| `scheduler.poll_interval_seconds` | `60` | Routine GitHub synchronization interval. |
| `scheduler.concurrency` | `1` | Project cap; global cap also applies. |
| `workspace.base_branch` | remote default | Starting branch for new worktrees when publication does not specify a target. |
| `workspace.local_only` | `false` | Never fetch; cannot be combined with publication. |
| `limits.max_attempts` | `2` | Bounded implementation attempts. |
| `limits.max_feedback_iterations` | `3` | Bounded changes-requested rework. |
| `limits.execution_timeout_seconds` | `14400` | Taskfeed deadline for standalone agent runs only. Flowgraph owns workflow deadlines. |
| `limits.retry_backoff_seconds` | `30` | Retry backoff. |
| `approvals.mode` | `human` | Who approves the published candidate. |
| `approvals.authorized_users` | `[]` | GitHub accounts allowed to approve; required for human approval with publication. |
| `approvals.enqueue_users` | authorized users | Who may apply a ready label. |
| `delivery.mode` | `manual` | Who merges: the human or Taskfeed. |
| `delivery.integration_agent` | unset | Optional agent used read-only for autonomous approval and write-enabled for integration. Required for `approvals.mode: autonomous`. Must differ from the execution agent. |
| `publication.enabled` | `false` | Explicit opt-in for push and pull request. |
| `publication.remote` | `origin` | Git remote. |
| `publication.base_branch` | workspace base | Target branch and starting branch for new publication-enabled jobs. |
| `publication.draft_pull_request` | Deprecated | Accepted in version 3 configurations. Publication always starts with a draft and promotes it after successful implementation. |
| `publication.branch_prefix` | `taskfeed/` | Taskfeed-owned branches only. |
| `publication.secret_scanning` | `true` | Internal credential scan. Set `false` to delegate to external pre-push tooling or GitHub push protection. |

## Execution

`agent` names an existing OpenCode agent. `workflow` names an existing Flowgraph workflow. There is no fallback and Taskfeed never defines an agent, model or workflow.

The configured execution is validated before new work. A job pins its execution provider at creation; later configuration changes do not silently switch that job. Existing executions are observed by their recorded handles and are not invalidated by unrelated configuration edits.

## Approval and delivery

Human approval is the default. `approvals.mode: autonomous` requires `publication.enabled` and `delivery.integration_agent`; the same agent is used for approval (read-only) and integration (write-enabled).

`delivery.mode: autonomous` means Taskfeed performs the final merge after approval and integration. Without an integration agent, Taskfeed merges only PRs GitHub reports as ready and blocks behind/conflicted PRs. With an integration agent, it prepares the branch, resolves ordinary conflicts and verifies the combined changes.

A base integration that provably preserves the approved candidate keeps the approval. Conflict resolution, extra commits or an unverifiable result requires fresh approval. See [architecture](architecture.md).

## Workspace base freshness

Every new Taskfeed task branch in a remote-backed project starts at the exact commit of its authorized remote base branch, fetched immediately before worktree creation. Publication-enabled jobs use `publication.base_branch` when configured. Otherwise, Taskfeed uses `workspace.base_branch`, then `publication.base_branch`, then the remote's default branch. The fetched SHA is persisted before any worktree side effect.

`workspace.local_only: true` explicitly uses the canonical checkout's branch without fetching and cannot be combined with publication.

## Publication and security

Publication scans the complete outgoing history from the trusted remote baseline, including intermediate file versions and commit messages. It pushes only the validated SHA. When `publication.secret_scanning` is enabled (the default), common credentials are checked; `publication.secret_exceptions` requires an exact `path`, `blob_sha`, `rule`, `line` and `reason`. Set `secret_scanning: false` to delegate credential protection to external pre-push tooling or GitHub push protection. Git submodules and symbolic links are published as ordinary Git content; path safety (no parent traversal, no embedded `.git`, no control characters) is still enforced.

## Upgrade from earlier versions

Configuration version 3 is required. There is no v1/v2 migration code. Follow the [v0.8.0 upgrade procedure](operations.md#upgrade-to-v080) to stop admissions, finish or cancel executions, verify capacity, back up, reset Taskfeed state only, install v0.8.0 and the v3 configuration, then resume admission.
