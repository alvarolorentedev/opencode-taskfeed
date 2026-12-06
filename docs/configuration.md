# Configuration

Configuration lives at `.taskfeed.yaml` in the canonical checkout. It is strict YAML validated with Zod. Unknown keys are rejected. Worktree copies are ignored by the scheduler.

Existing installations can continue using `.taskfeed/config.yaml` as a legacy fallback. If both files exist, Taskfeed uses `.taskfeed.yaml` and logs a migration warning; it never merges them. Copy any needed settings into `.taskfeed.yaml` and remove the old file yourself. Taskfeed does not move or delete configuration files. An existing but malformed or unsafe `.taskfeed.yaml` fails closed instead of falling back to the legacy file.

## Full example

```yaml
version: 1

source:
  type: github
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
  isolation: worktree
  # base_branch: main

limits:
  max_attempts: 2
  max_feedback_iterations: 3
  execution_timeout_seconds: 14400
  retry_backoff_seconds: 30

approvals:
  provider: github
  authorized_users: [alice]
  enqueue_users: [alice]

publication:
  enabled: true
  provider: github
  remote: origin
  # base_branch: main
  draft_pull_request: true
  branch_prefix: taskfeed/
```

## Configuration reference

| Key | Default | Notes |
|---|---|---|
| `source.repository` | `auto` | `auto` requires one GitHub remote; otherwise use `owner/repo`. |
| `source.labels` | `[agent-ready]` | Trigger labels. |
| `source.status_labels` | documented labels | Taskfeed-owned status labels. |
| `execution.type` | required | `agent` or `workflow`. No fallback. |
| `execution.name` | required | Existing native agent or Flowgraph workflow ID. |
| `scheduler.enabled` | `false` | Durable TUI override can change at runtime. |
| `scheduler.poll_interval_seconds` | `60` | Minimum 5. Maximum normal GitHub discovery interval (idle backlog). |
| `scheduler.concurrency` | `1` | Project cap; global cap also applies. |
| `workspace.isolation` | `worktree` | Only worktree isolation is supported. |
| `workspace.base_branch` | repository default | Starting ref for the worktree. Taskfeed resolves this branch on the configured publication remote, fetches it immediately before creating a task worktree, and starts the branch at the fetched commit. |
| `limits.max_attempts` | `2` | Bounded attempts. |
| `limits.max_feedback_iterations` | `3` | Bounded native-agent rework decisions. Flowgraph applies limits from its configured workflow. |
| `limits.execution_timeout_seconds` | `14400` | Cancels overrunning execution. |
| `limits.retry_backoff_seconds` | `30` | Retry backoff. |
| `approvals.authorized_users` | `[]` | Required for native approval; a GitHub account allowlist. |
| `approvals.enqueue_users` | authorized users | Who may apply the ready label. |
| `publication.enabled` | `false` | Explicit opt-in for push/draft PR. |
| `publication.remote` | `origin` | Git remote. |
| `publication.base_branch` | repository default | PR base. |
| `publication.draft_pull_request` | `true` | Must be `true`; draft enforcement cannot be disabled. |
| `publication.branch_prefix` | `taskfeed/` | Taskfeed-owned branches only. |
| `publication.protected_paths` | safe defaults | Nested secret/credential paths block publication when changed. |
| `publication.generated_artifacts` | safe defaults | Generated paths that block publication. |
| `publication.max_file_bytes` | `1048576` | Per-file publication size limit. |

Unknown keys and unsupported modes are rejected. Configuration is read only from the canonical checkout; edits made by an agent inside a worktree cannot change scheduler permissions or trusted configuration.

## Repository resolution

`repository: auto` looks at Git remotes, preferring `origin`. One unique GitHub remote is required. Multiple/ambiguous remotes are an error; set `repository: owner/repo` explicitly. Credentials embedded in remotes are discarded.

## Workspace base freshness

Taskfeed treats the configured publication remote as the source of truth for a new task worktree's base commit. It resolves `workspace.base_branch` (or `publication.base_branch`/the repository default), fetches that exact branch immediately before creation, and creates the task branch at the fetched SHA. It never uses a stale local `main`, `HEAD` or outdated tracking ref for a remote-backed project. If the remote, branch, default-branch resolution or fetch fails, preparation fails before any worktree is created.

A repository with no configured remote is treated as intentionally local-only: Taskfeed resolves the base from the local checkout's current branch (or `main`/`master`) without fetching. Standard configuration still defaults `publication.remote` to `origin`, so local-only operation requires leaving that remote unset in the provider wiring or using a repository without that remote.

## Execution

`agent` names an existing OpenCode agent. `workflow` names an existing Flowgraph workflow. There is no fallback between them and Taskfeed never defines an agent, model or workflow.

The configured execution is validated at prepare time. Jobs pin their execution provider; a later configuration change does not silently switch an existing job.

## Automation and concurrency

`enabled` defaults to false. The TUI can persist a runtime override without editing the trusted YAML.

`concurrency` is a project cap. A server-wide cap is configured through the plugin option `globalConcurrency` (default 1). Both must allow a new execution.

Awaiting-approval jobs do not consume execution capacity. Pending native permissions and ambiguous executions retain capacity until resolved.

## Adaptive GitHub polling

`scheduler.poll_interval_seconds` is the maximum normal discovery interval. Taskfeed shortens it deterministically based on current state: 15 seconds while an external review gate is open awaiting approval, 30 seconds while work is queued or actively executing, 60 seconds for five minutes after meaningful activity (admission, job-state transition, or accepted review decision), and the configured interval when idle. Intervals are clamped to a 5-second minimum and never exceed the configured maximum. Empty polls, unchanged observations, routine timestamp updates, and terminal or indefinitely blocked jobs do not keep polling fast. Discovery failures keep exponential backoff and are not bypassed by activity changes; a successful discovery resets backoff. Approval comments keep their separate throttle.

## Approvals and enqueue authorization

At least one `enqueue_users` entry is required. It defaults to `authorized_users`. An issue ready label is accepted only when the latest active application of every configured ready label was made by an allowed account. Label removal withdraws authorization; removal and reapplication are evaluated from the current issue labels and timeline immediately before a durable job is created. The actor, label event IDs and timestamps are stored with the job. After admission, Taskfeed consumes the label and reloads context without requiring it again. A label alone is never authorization.

`authorized_users` is the allowlist for approval commands and must be non-empty for native agent execution. Approval requires an unedited comment that matches the gate ID/revision. Commit-based review additionally requires a live draft PR whose head SHA, the gate's reviewed SHA and the current worktree HEAD all agree. Content-based review binds to an immutable published content digest and needs no PR. The artifact and original comment are rechecked immediately before forwarding. GitHub cannot distinguish two users sharing one authenticated identity; delegation is explicit.

## Publication

Publication is disabled by default. Enabling it authorizes Taskfeed to push a Taskfeed-owned branch and create/reuse a draft PR. It never force-pushes, merges, deploys or writes a non-Taskfeed branch.

The worktree must be clean. The agent must commit. Publication always creates a draft PR; `draft_pull_request` is accepted only as `true`, and existing PRs must still be open drafts. Publication establishes the remote baseline, verifies fast-forward ancestry, scans every outgoing commit and newly reachable object (including intermediate file versions and commit messages), and pushes only the exact validated SHA. Failure blocks external review.

```yaml
publication:
  enabled: true
  protected_paths:
    - "**/.env"
    - "**/.env.*"
    - "**/.npmrc"
    - "**/.pypirc"
    - "**/.aws/**"
    - "**/.ssh/**"
    - "**/*.pem"
    - "**/*.key"
  generated_artifacts:
    - "**/dist/**"
    - "**/coverage/**"
    - "**/*.tgz"
  max_file_bytes: 1048576
```

Defaults include nested `.env`, `.npmrc`, `.pypirc`, `.aws`, `.ssh`, private key/certificate patterns and a generated-artifact denylist. The scanner is a conservative internal denylist; add repository-specific paths or use an external scanner if your policy requires more.

## Global defaults

OpenCode does not provide a native per-repository Taskfeed defaults mechanism. Repository configuration is the trusted source. The only global setting is the plugin option:

```jsonc
{
  "plugins": [
    {
      "package": "@alvarolorentedev/opencode-taskfeed@0.5.0",
      "options": { "globalConcurrency": 2 }
    }
  ]
}
```

## Rejecting configuration

Missing, non-regular or oversized files, symlinks, invalid YAML, unknown keys, invalid labels, unavailable agents/workflows, incomplete authorization and `draft_pull_request: false` are surfaced in the TUI and stop new work. They never cause a silent fallback.

Flowgraph execution additionally requires the effective worktree agent/plugin context to match the canonical snapshot. Taskfeed compares that context but leaves agent resolution and execution to Flowgraph and OpenCode. The native-agent executor may apply the canonical agent transform in its own worktree. Existing installations that changed `draft_pull_request` to `false` must remove the key or set it to `true`.
