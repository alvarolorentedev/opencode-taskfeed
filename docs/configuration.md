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
  # local_only: false   # only for repositories that never fetch
  # base_branch: main

limits:
  max_attempts: 2
  max_feedback_iterations: 3
  execution_timeout_seconds: 14400
  retry_backoff_seconds: 30
  stall_seconds: 3600
  # Optional per-stage overrides; omitted stages use stall_seconds.
  # stall_seconds_by_stage:
  #   implementation: 3600
  #   review_publication: 900

approvals:
  provider: github
  authorized_users: [alice]
  enqueue_users: [alice]

publication:
  enabled: true
  provider: github
  remote: origin
  # base_branch: main
  draft_pull_request: false   # true opens a draft PR instead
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
| `scheduler.poll_interval_seconds` | `60` | Minimum 5. Routine GitHub synchronization interval; approval decisions use up to 60 seconds when this value is longer. |
| `scheduler.concurrency` | `1` | Project cap; global cap also applies. |
| `workspace.isolation` | `worktree` | Only worktree isolation is supported. |
| `workspace.base_branch` | remote default | Starting branch for new worktrees. Taskfeed fetches this exact branch on the configured publication remote immediately before creating a task worktree. With `local_only: true` it defaults to the canonical checkout's current branch. |
| `workspace.local_only` | `false` | Explicit local-only base: never fetches from a remote and uses `workspace.base_branch` or the canonical checkout's current branch. Cannot be combined with `publication.enabled`. |
| `limits.max_attempts` | `2` | Bounded attempts. |
| `limits.max_feedback_iterations` | `3` | Bounded native-agent rework decisions. Flowgraph applies limits from its configured workflow. |
| `limits.execution_timeout_seconds` | `14400` | Cancels overrunning execution. |
| `limits.retry_backoff_seconds` | `30` | Retry backoff. |
| `limits.stall_seconds` | `3600` | Base threshold for meaningful stage progress before a suspected `stage_stalled` block. Minimum 60, maximum 604800. Applies to implementation and review/publication unless overridden. Capacity and saved evidence are retained; the work is never killed, restarted or replayed. A value at or above `execution_timeout_seconds` is ineffective for execution stages because the global timeout fires first. |
| `limits.stall_seconds_by_stage` | unset | Optional per-stage thresholds. `implementation` covers normal execution; `review_publication` covers a changes-requested rework execution and saved-candidate publication/review delivery. Each value is bounded 60–604800; omitted stages fall back to `stall_seconds`. Integration stages are not observable until #23. |
| `blocker_validation.agent` | unset | Optional independent native OpenCode agent for diagnosing eligible blockers on a completed saved candidate: publication failures, pre-publication GitHub state failures and worktree verification failures. Configure the agent’s tools and permissions in OpenCode; it must exist in the pinned execution context. |
| `blocker_validation.max_attempts` | `1` | Maximum bounded diagnostic attempts per saved candidate, from 1 to 3. |
| `blocker_validation.timeout_seconds` | `90` | Diagnostic session timeout, from 10 to 600 seconds. |
| `approvals.authorized_users` | `[]` | Required for native approval; a GitHub account allowlist. |
| `approvals.enqueue_users` | authorized users | Who may apply the ready label. |
| `publication.enabled` | `false` | Explicit opt-in for push/pull request. |
| `publication.remote` | `origin` | Git remote. |
| `publication.base_branch` | repository default | Pull-request base and fallback for the new-worktree base when `workspace.base_branch` is unset. |
| `publication.draft_pull_request` | `false` | Create the pull request as a draft. Applies only to initial creation; existing PRs are never converted. |
| `publication.branch_prefix` | `taskfeed/` | Taskfeed-owned branches only. |
| `publication.protected_paths` | safe defaults | Nested secret/credential paths block publication when changed. |
| `publication.generated_artifacts` | safe defaults | Generated paths that block publication. |
| `publication.max_file_bytes` | `1048576` | Per-file publication size limit. |

Unknown keys and unsupported modes are rejected. Configuration is read only from the canonical checkout; edits made by an agent inside a worktree cannot change scheduler permissions or trusted configuration.

### Independent blocker validation

`blocker_validation` is opt-in; leaving it unset disables independent validation, while deterministic bounded retries for temporary publication and worktree-verification failures still apply. When configured, the named existing native agent may diagnose only a saved-candidate `publication_failed`, `external_state_unavailable` or `workspace_unavailable` blocker, and only when the assigned worktree is clean at the saved commit, one capacity slot is free, and no deterministic retry is pending. It may also diagnose a `stage_stalled` blocker using the job's existing capacity. An execution/rework stall diagnosis is read-only, does not require a clean worktree or a saved candidate, and can never retry or release the active execution. A saved-candidate publication/review delivery stall requires a clean worktree at the saved completion commit; it may retry that exact candidate without rerunning implementation. A retry of a publication-stage blocker reuses the exact saved candidate: it does not rerun implementation, create a worktree or consume an implementation attempt.

Exact-artifact and history blockers never reach the validator: probable secrets, protected or generated paths, oversized/symlink/submodule objects, annotated tags, unsafe paths, non-fast-forward/diverged/behind branches and merge conflicts. Review/approval changes, permissions, capacity ambiguity, attempt limits, preparation failures and interrupted execution also stay with their existing controls. The validator receives redacted stage, activity and observation evidence and durable job/worktree identity, never issue bodies or comments, and cannot grant approvals, change permissions, push, merge or choose a different commit. Only `retry` or `human_required` is accepted; invalid output, an unavailable agent, an exhausted budget or a changed candidate fails closed with one redacted diagnostic. The budget resets when the saved candidate or stall episode changes. For an execution stall, `retry` is refused because only provider-side progress may resume the run. For a publication stall, `retry` reuses the same saved candidate.

Dispatch priority labels are also fixed: `priority-high`, `priority-normal` (the default when absent) and `priority-low`. They are not part of `.taskfeed.yaml`; Taskfeed does not create or remove them. See the user guide for ordering and conflict behavior.

## Repository resolution

`repository: auto` looks at Git remotes, preferring `origin`. One unique GitHub remote is required. Multiple/ambiguous remotes are an error; set `repository: owner/repo` explicitly. Credentials embedded in remotes are discarded.

## Workspace base freshness

Every new Taskfeed task branch in a remote-backed project starts at the exact commit of its configured remote base branch, fetched immediately before the worktree is created. Precedence is `workspace.base_branch`, then `publication.base_branch`, then the remote's own default branch (resolved live with `git ls-remote --symref <remote> HEAD`). A stale local `main`, the canonical checkout's `HEAD`, an existing `main`/`master` tracking ref, or a guessed name is never used for a remote-backed project. The fetched commit SHA is persisted in the job's workspace plan before any worktree side effect and recorded as the workspace `baseSHA` and `baseBranch` for diagnostics and recovery.

If the configured remote does not exist, the repository has no remote while `workspace.local_only` is false, the branch is missing on the remote, the remote default cannot be resolved, or the fetch fails, preparation fails before any worktree or branch is created. Taskfeed never admits execution from stale refs. Transient fetch/network/authentication failures release capacity, leave the implementation attempt count unchanged, and retry with bounded exponential backoff (at most four preparation failures). Permanent failures and exhausted retries block with `workspace_preparation_failed`; transient retries use `workspace_fetch_failed`. Fix the remote, branch, credentials or network, then retry explicitly.

Fetching only updates remote-tracking refs. The canonical checkout's `HEAD`, index and working files are never modified, so a dirty or behind canonical checkout does not prevent fresh worktree creation. Publication still uses the canonical checkout for its Git inspection.

An interrupted preparation reuses the persisted original base SHA and never recalculates it from a mutable ref or the task branch HEAD. Recovery adopts an existing assigned branch only when the recorded base is an ancestor of its tip; a branch that exists without a recorded plan blocks with `base_unrecorded` instead of inventing a base. Taskfeed does not delete, rebase, merge, reset or overwrite an existing branch or worktree to refresh it.

Remote-backed operation is the default. Taskfeed only skips fetching when `workspace.local_only: true` is set explicitly. In that mode it uses `workspace.base_branch` or the canonical checkout's current branch, ignores the configured remote and never fetches. `local_only: true` is rejected together with `publication.enabled`. A local-only repository is still GitHub-backed for issue discovery: `source.repository: auto` needs a GitHub remote, so use an explicit `owner/repo` when the repository has no remotes. When `local_only` is false and the repository has no Git remotes, preparation fails closed with `remote_unavailable` even if publication is disabled; it never silently falls back to local refs. Existing installations that relied on implicit local-only behavior must add `workspace.local_only: true` explicitly.

When fresh evidence shows an existing task branch is behind or has diverged from its own remote branch, publication fails with an actionable `publication_failed` message. A task branch that forked before newer remote base commits is still published from its recorded original base; Taskfeed does not rebase, merge, reset or force-push existing work. Reconcile such a branch manually.

## Execution

`agent` names an existing OpenCode agent. `workflow` names an existing Flowgraph workflow. There is no fallback between them and Taskfeed never defines an agent, model or workflow.

The configured execution is validated at prepare time. Jobs pin their execution provider; a later configuration change does not silently switch an existing job.

## Automation and concurrency

`enabled` defaults to false. The TUI can persist a runtime override without editing the trusted YAML.

`concurrency` is a project cap. A server-wide cap is configured through the plugin option `globalConcurrency` (default 1). Both must allow a new execution.

Awaiting-approval jobs do not consume execution capacity. Pending native permissions and ambiguous executions retain capacity until resolved.

## GitHub synchronization and rate limits

The local scheduler keeps its one-second tick for execution monitoring, capacity and local controls. That tick does not imply a GitHub request. `scheduler.poll_interval_seconds` is the routine remote synchronization interval for issue discovery, issue/PR reconciliation, priority and dependency refresh, and remote command discovery. Queued or running jobs and an approval gate do not accelerate discovery in unrelated repositories.

Open approval gates check for a decision every 60 seconds when the configured routine interval is longer. A manual refresh requests immediate synchronization. Both use the same shared rate-limit coordinator and wait through an active cooldown.

The authenticated `gh` CLI remains the transport. Taskfeed records response rate-limit headers in local shared state, coordinates request spacing and cooldowns across projects and OpenCode processes for the same host, and resumes automatically after the retry/reset time. REST resource budgets remain separate where GitHub reports them; retry-after and transient host failures defer all resources. Permission-related HTTP 403 responses remain errors rather than cooldowns. Publication completion evidence is retained and its saved stage retries after the shared cooldown; implementation attempts and feedback iterations are not spent on a temporary GitHub outage.

The existing project status and dashboard expose known and estimated requests grouped by repository and operation, REST/GraphQL allowance when available, the shared retry time, deferred operations and recent failures. Counts marked known are observed `gh api` requests; CLI mutations are estimated and invocations with unobservable request counts are reported separately.

## Approvals and enqueue authorization

At least one `enqueue_users` entry is required. It defaults to `authorized_users`. An issue ready label is accepted only when the latest active application of every configured ready label was made by an allowed account. Label removal withdraws authorization; removal and reapplication are evaluated from the current issue labels and timeline immediately before a durable job is created. The actor, label event IDs and timestamps are stored with the job. After admission, Taskfeed consumes the label and reloads context without requiring it again. A label alone is never authorization.

`authorized_users` is the allowlist for approval commands and must be non-empty for native agent execution. Approval requires an unedited comment that matches the gate ID/revision. Commit-based review additionally requires a live open PR whose head SHA, the gate's reviewed SHA and the current worktree HEAD all agree. Content-based review binds to an immutable published content digest and needs no PR. The artifact and original comment are rechecked immediately before forwarding. GitHub cannot distinguish two users sharing one authenticated identity; delegation is explicit.

## Publication

Publication is disabled by default. Enabling it authorizes Taskfeed to push a Taskfeed-owned branch and create/reuse a pull request. It never force-pushes, merges, deploys or writes a non-Taskfeed branch.

The worktree must be clean. The agent must commit. Publication creates a regular pull request by default when `draft_pull_request` is omitted or `false`; set it to `true` to create a draft. The setting affects initial creation only: an existing open PR is reused in its current draft state and is never promoted or demoted. Publication establishes the remote baseline, verifies fast-forward ancestry, scans every outgoing commit and newly reachable object (including intermediate file versions and commit messages), and pushes only the exact validated SHA. Failure blocks external review.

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
      "package": "@alvarolorentedev/opencode-taskfeed@0.7.1",
      "options": { "globalConcurrency": 2 }
    }
  ]
}
```

## Rejecting configuration

Missing, non-regular or oversized files, symlinks, invalid YAML, unknown keys, invalid labels, unavailable agents/workflows and incomplete authorization are surfaced in the TUI and stop new work. They never cause a silent fallback.

Flowgraph execution additionally requires the effective worktree agent/plugin context to match the canonical snapshot. Taskfeed compares that context but leaves agent resolution and execution to Flowgraph and OpenCode. The native-agent executor may apply the canonical agent transform in its own worktree. An upgraded installation keeps its explicit `draft_pull_request` value; omitted settings now mean regular pull requests.


When enabled, the validator runs only when no deterministic retry is pending and the blocker is still eligible. It uses the assigned worktree, the saved execution policy and normal capacity and permission controls. Its structured response can request a retry of the same candidate or give the maintainer a reason to intervene. Secret and protected-path diagnostics require direct inspection. A validator that cannot be confirmed stopped retains capacity.
