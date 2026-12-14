# Operations and command migration

## Day-to-day operations

Use the canonical Taskfeed board or existing OpenCode server controls to inspect jobs, refresh provider/GitHub state, pause scheduling, retry, cancel, archive or clean settled work. The five phases remain Queued, Executing, Publishing, Review and Done.

- **Retry** resumes the saved operation. It does not authorize another SHA. Execution retries require confirmed provider inactivity; delivery retries reuse their recorded manual or publication-derived SHA.
- **Cancel** prevents future local execution and unsent merge requests. If a merge request may have reached GitHub, Taskfeed retains its intent and observes the PR before deciding what happened.
- **Recover orphan** is a local trusted operator escape hatch for ambiguous/orphaned execution reservations in native or Flowgraph jobs. It is never automatic and is unavailable for healthy running jobs. Run `/taskfeed-recover-orphan <issue-number>` (or use the **Recover orphan** job-detail button, TUI `o`, or aggregate job control) to inspect the exact attempt, provider handle, worktree and associated sessions/runs. The preflight changes nothing. Apply with `/taskfeed-recover-orphan --confirm <job-id>` only when inspection proves inactivity; when checks succeed with no active execution but absence cannot be conclusively proven, apply with `/taskfeed-recover-orphan --attest <job-id> <reason>` after the duplicate-execution warning. Active, waiting, permission-pending, unavailable or identity-mismatched checks are refused, and attestation is never accepted while active or when inspection failed. Recovery atomically fences stale commands with a new generation/revision, releases only this job's capacity, preserves issue authorization, worktree, branch, commits, candidate, PR and authorized rework, appends capped audit evidence of the retired request/handle, and ends `manual_orphan_recovery` (Review when a PR exists, done/failed otherwise, or cancelled settlement when cancellation was pending). Use **Retry** or a fresh authorized rework to start a new attempt; recovery never starts work implicitly. Cancel or Recover orphan → Retry.
- **Delete job** permanently removes only the selected settled local job after explicit destructive confirmation naming the issue and job. Run `/taskfeed-delete <issue-number>` for a no-change preflight, then `/taskfeed-delete --confirm <job-id>`; Desktop/Mobile use **Delete job** and the TUI uses `d` (aggregate controls target the owning project canonical path and job ID). Active, ambiguous, unresolved or in-flight reservations are refused. Deletion removes only that job and disposable worker calls, preserves leases, settings, remote state, migrations and other projects/jobs, and persists job/receipt tombstones so historical start/rework/retry/cancel comments cannot replay and stale workers cannot resurrect the job; a fresh authorized `/taskfeed start` on the same open issue creates a new job. Delete never deletes or closes GitHub issues/PRs, removes branches, cleans worktrees, discards commits or resets the database.
- **Archive and clean worktree** remain distinct local trusted operator controls. Archive keeps the job record and admission history while hiding it from the board; Delete removes the local record permanently. Cleanup only removes a verified clean worktree after a settled outcome.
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

### Recovering an admitted execution after a restart

Executing jobs are reconciled from persisted state and never relaunched blindly. Each observation re-reads the recorded request identity (`tf:<job>:<attempt>:run`), provider handle, assigned worktree, branch, candidate and existing PR, then reconciles what the execution provider reports:

- **Found and resumable**: Taskfeed adopts the provider handle and keeps observing the same execution. No second execution is started.
- **Terminal**: the recorded outcome is reconciled and publication continues from the exact committed candidate.
- **Proven absent**: only affirmative evidence from the execution provider that the request was not admitted, or that its execution is inactive or gone, retires the attempt. Taskfeed then retires the stale attempt atomically: the worktree, branch, commits, candidate, authorized rework and existing PR are preserved, only the request and handle are cleared, earlier commands are fenced out, and the attempt is repeated within the configured limit or offered through **Retry**.
- **Unknown or unavailable**: Taskfeed keeps the request, handle, execution reservation and assigned worktree/PR, re-observes, and reports the specific reason in the job diagnostic. It does not launch duplicate work and does not release capacity on a guess.

While an execution is ambiguous, **Retry** is refused with the reason and the next action: wait for the provider to confirm inactivity, or cancel. Cancellation also keeps the reservation until provider inactivity is confirmed.

#### Flowgraph contract gap

Flowgraph's public API exposes runs only through `listRuns`, which returns the currently stored runs of this location up to 200 and offers neither a request-scoped lookup nor a tombstone, and `getRun`. The length of the returned page therefore proves nothing: a request missing from an empty, short or truncated page looks the same whether it was never admitted, its stored run record was lost across a restart, or its harness execution is still running. `getRun` returning not found for a persisted handle is the same gap. Taskfeed keeps the request, handle, reservation and worktree/PR in every one of those cases and does not retire the attempt automatically; it re-adopts an exact matching run when it reappears. Distinguishing "never admitted" or "confirmed inactive" from "record dropped" automatically still needs a request-scoped lookup or tombstone in Flowgraph (companion Flowgraph issue #17); automatic recovery never invents that evidence. Local operator recovery is the explicit escape hatch only when provider checks succeed, reveal no active execution, and the trusted operator confirms inactivity or supplies an audited attestation reason acknowledging duplicate-execution risk.

To recover an orphaned admitted execution after an abrupt restart:

1. Read the job diagnostic and note the request ID, attempt, assigned worktree and associated PR.
2. Leave the worktree, branch, commits and PR untouched. Do not reset the worktree, recreate the PR, discard commits or edit SQLite.
3. Let Taskfeed re-observe. It re-adopts the exact run if Flowgraph still records it or the run reappears, and it never retires the attempt from a missing inventory page.
4. If inspection remains ambiguous or the provider no longer records the run, the job stays reserved and **Retry** stays refused automatically. Use the local **Recover orphan** control or `/taskfeed-recover-orphan <issue-number>`. A native missing session confirmed absent with no active matching session may be retired with `--confirm <job-id>` / confirmation. Flowgraph missing, short or truncated inventories require `--attest <job-id> <reason>` / attestation with the duplicate-execution warning; provider connectivity or inspection errors and active executions are refused. After retirement, **Retry** starts a fresh attempt using the same job, worktree/branch and authorized rework without continuing the retired session. Cancel or Recover orphan → Retry.
5. To remove an unrelated settled job instead, use **Delete job** / `/taskfeed-delete <issue-number>` then `--confirm <job-id>` (or TUI `d`). Deletion refuses active or ambiguous reservations, leaves external GitHub/Git resources untouched, and persists receipt/job tombstones; a later fresh authorized `/taskfeed start` on the same open issue creates a new job. Settle → Delete → fresh Start. Archive and Clean worktree remain separate controls; across multi-project dashboards controls route to the owning project's canonical path and job ID, never the session anchor.

## Upgrade from Taskfeed 2.1

1. Keep the existing Taskfeed database and worktrees. Let active Executing and Publishing jobs settle or use the existing cancellation/recovery controls; do not abandon unknown provider executions.
2. Keep `source.enqueue_users` and `delivery.reviewers`. Remove old `source.labels` and `source.ready_after` entries when convenient. Set `delivery.mode: manual` explicitly if reviewer delivery is desired. Configurations without the field already default to manual. A legacy `delivery.mode: autonomous` becomes `automatic`; write `automatic` in updated YAML.
3. Stop external automation that applies `agent-ready` to start jobs or watches labels for lifecycle transitions. Replace intake with an issue comment whose first line is `/taskfeed start`. Replace old completion commands with `/taskfeed merge`; no command needs an issue, PR or SHA argument.
4. Do not replay old labels or historical comments as new authorization. Existing admitted jobs, execution handles, candidates, worktrees, PR associations, command receipts and review records are retained by SQLite migration v6. Active review jobs open a fresh review window before accepting new delivery or rework commands.
5. Update Engineering Supervisor and other automations to discover actionable PR comments through GitHub's repository-wide issue-comment API and deduplicate by the full `taskfeed:review:v1` marker. See [external supervisor discovery](integrations.md#external-reviewer-and-supervisor-discovery).
6. Enable scheduling and verify a single disposable issue through `/taskfeed start` before switching production automations.

Priority labels such as `priority-high`, `priority-normal` and `priority-low` remain classification metadata. `agent-ready`, `agent-completed` and other previous lifecycle labels never authorize operations after migration.

## State and recovery

Taskfeed stores operational data in one private SQLite database under `$XDG_STATE_HOME/opencode-taskfeed` or `~/.local/state/opencode-taskfeed`. Migration v6 updates records in place; job deletion tombstones and consumed receipt fences are local operational tables created in place without resetting jobs, settings, leases or other projects. Back up with SQLite's backup interface or after stopping every Taskfeed plugin location, including the WAL if present. Do not delete the database, edit SQLite manually or recreate issues to recover or delete jobs; use the local commands, job-detail controls or TUI actions above.

An automatic publication intent names its successful publication, PR and exact SHA. A manual intent names its command receipt and review window. Restarts reuse those intents; consumed commands are not redispatched. Notification comments can be retried through normal reconciliation without repeating execution or publication. For an uncertain merge, Taskfeed observes the associated PR before retrying. GitHub remains the authority for whether delivery succeeded.
