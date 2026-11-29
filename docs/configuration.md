# Configuration

Configuration lives at `.taskfeed/config.yaml` in the canonical checkout. It is strict YAML validated with Zod. Unknown keys are rejected. Worktree copies are ignored by the scheduler.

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

## Repository resolution

`repository: auto` looks at Git remotes, preferring `origin`. One unique GitHub remote is required. Multiple/ambiguous remotes are an error; set `repository: owner/repo` explicitly. Credentials embedded in remotes are discarded.

## Execution

`agent` names an existing OpenCode agent. `workflow` names an existing Flowgraph workflow. There is no fallback between them and Taskfeed never defines an agent, model or workflow.

The configured execution is validated at prepare time. Jobs pin their execution provider; a later configuration change does not silently switch an existing job.

## Automation and concurrency

`enabled` defaults to false. The TUI can persist a runtime override without editing the trusted YAML.

`concurrency` is a project cap. A server-wide cap is configured through the plugin option `globalConcurrency` (default 1). Both must allow a new execution.

Awaiting-approval jobs do not consume execution capacity. Pending native permissions and ambiguous executions retain capacity until resolved.

## Approvals and enqueue authorization

At least one `enqueue_users` entry is required. It defaults to `authorized_users`. An issue ready label is accepted only when GitHub's issue timeline shows that an allowed account applied it. A label alone is never authorization.

`authorized_users` is the allowlist for approval commands and must be non-empty for native agent execution. GitHub cannot distinguish two users sharing one authenticated identity; delegation is explicit.

## Publication

Publication is disabled by default. Enabling it authorizes Taskfeed to push a Taskfeed-owned branch and create/reuse a draft PR. It never force-pushes, merges, deploys or writes a non-Taskfeed branch.

The worktree must be clean. The agent must commit. Publication scans for protected paths, likely secret material, and files over 1 MiB. Failure blocks external review.

## Global defaults

OpenCode does not provide a native per-repository Taskfeed defaults mechanism. Repository configuration is the trusted source. The only global setting is the plugin option:

```jsonc
{
  "plugins": [
    {
      "package": "@alvarolorentedev/opencode-taskfeed",
      "options": { "globalConcurrency": 2 }
    }
  ]
}
```

## Rejecting configuration

Missing, non-regular or oversized files, symlinks, invalid YAML, unknown keys, invalid labels, unavailable agents/workflows and incomplete authorization are surfaced in the TUI and stop new work. They never cause a silent fallback.
