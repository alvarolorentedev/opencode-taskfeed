# Operations and command migration

## Day-to-day operations

Use the canonical Taskfeed board or existing OpenCode server controls to inspect jobs, refresh provider/GitHub state, pause scheduling, retry, cancel, archive or clean settled work. The five phases remain Queued, Executing, Publishing, Review and Done.

- **Retry** resumes the saved operation. It does not authorize another SHA. Execution retries require confirmed provider inactivity; delivery retries reuse their recorded manual or publication-derived SHA.
- **Cancel** prevents future local execution and unsent merge requests. If a merge request may have reached GitHub, Taskfeed retains its intent and observes the PR before deciding what happened.
- **Archive and clean worktree** remain local trusted operator controls. Cleanup only removes a verified clean worktree after a settled outcome.
- Automatic mode never retries a definitive repository or permission rejection. The reviewer can rework or post a new `/taskfeed merge` after addressing the provider response.
- A failed rework does not discard unpublished changes or remove the existing PR. After provider inactivity and publication settlement, a reviewer may retry that rework, request different corrections, or explicitly `/taskfeed merge` the current published revision.
- A transient workspace Git failure, such as a timed-out fetch or status read before an agent starts, uses the existing bounded retry and backoff instead of waiting for a manual retry. The job diagnostic names the Git subcommand, timeout and redacted stderr; permanent failures remain blocked. GitHub/network failures keep their own classification.

### Complete task context and retrying size-blocked jobs

Taskfeed no longer imposes artificial prompt, requirement, instruction or review-feedback size limits. The former 24,000-byte prompt cap, 8,000-byte instruction/feedback caps, 32,000-character issue-body slice, 100,000-character review-body schema cap and 8,000-character review aggregation budget were removed. Complete issue bodies, authorized start/rework instructions, current-window reviewer and inline feedback, and recovery context are stored and dispatched byte-for-byte to native and Flowgraph providers. Identifier, configuration, pagination, Git-output and structured telemetry bounds are unrelated infrastructure limits and remain in place.

A genuine provider limit is reported explicitly rather than silently truncating the task. Flowgraph may advertise `limits.maxObjectiveBytes`; Taskfeed checks the final objective's UTF-8 byte size against a finite advertised limit before `startRun`. If it exceeds the limit, Taskfeed releases the reservation and records an actionable diagnostic with actual bytes, advertised limit and upgrade guidance. A null, absent or malformed capability imposes no fallback cap. Definitive pre-admission rejections release capacity without leaving a handle; uncertain start responses keep the reservation and are re-observed.

To retry a job left `execution_failed` because an older Flowgraph limit or older Taskfeed truncation blocked dispatch:

1. Upgrade Taskfeed and Flowgraph to compatible releases (companion Flowgraph issue #25 accepts unconstrained objectives, or advertises its actual finite limit through `capabilities.limits.maxObjectiveBytes`). Keep the existing SQLite database, worktrees, PRs and receipts; no database reset or migration is required.
2. For an initial job, use the local **Retry** control or post `/taskfeed retry` on the issue; use a fresh `/taskfeed start` only if the old start command itself was rejected before admission. For a failed rework, use **Retry** or post `/taskfeed retry` on the PR. Retrying preserves the worktree and PR and repeats the same authorized operation.
3. Taskfeed rebuilds the prompt from the authoritative GitHub issue body and original authorized start/rework comment, and reloads full current-window reviewer feedback for the exact PR revision. Historical snapshots that may have been truncated are re-read from GitHub within the original review-window and SHA boundaries when those boundaries are reconstructable; Taskfeed fails explicitly if that authoritative context is unavailable instead of silently reusing truncated text, and never claims a snapshot without boundaries was recovered.
4. Commands that older versions rejected for exceeding 8,000 bytes never received a valid admission receipt. Post a fresh `/taskfeed start` or `/taskfeed rework` containing the complete instructions; do not rely on the rejected comment.
5. If a job reports an advertised objective limit, upgrade the provider or reduce the source content, then retry. Taskfeed does not loop automatically on a definitive rejection and never splits trust delimiters or drops mandatory sections.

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

Flowgraph's public API exposes runs only through `listRuns`, which returns the currently stored runs of this location up to 200 and offers neither a request-scoped lookup nor a tombstone, and `getRun`. The length of the returned page therefore proves nothing: a request missing from an empty, short or truncated page looks the same whether it was never admitted, its stored run record was lost across a restart, or its harness execution is still running. `getRun` returning not found for a persisted handle is the same gap. Taskfeed keeps the request, handle, reservation and worktree/PR in every one of those cases and does not retire the attempt; it re-adopts an exact matching run when it reappears. Distinguishing "never admitted" or "confirmed inactive" from "record dropped" needs a request-scoped lookup or tombstone in Flowgraph (companion Flowgraph issue #17); Taskfeed does not invent that evidence.

To recover an orphaned admitted execution after an abrupt restart:

1. Read the job diagnostic and note the request ID, attempt, assigned worktree and associated PR.
2. Leave the worktree, branch, commits and PR untouched. Do not reset the worktree, recreate the PR, discard commits or edit SQLite.
3. Let Taskfeed re-observe. It re-adopts the exact run if Flowgraph still records it or the run reappears, and it never retires the attempt from a missing inventory page.
4. If Flowgraph no longer records the run, the job stays reserved and **Retry** stays refused with that reason. Once the companion Flowgraph change exposes a request-scoped lookup or tombstone, that affirmative answer lets Taskfeed retire the stale attempt safely and unlock **Retry**; until then no automatic path can settle the attempt without risking a duplicate or lost execution.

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
