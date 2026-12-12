# Operations and v3 migration

## Day-to-day operations

Use the canonical project board or an OpenCode server command to pause scheduling, refresh, enqueue an authorized issue, cancel, retry, inspect or archive a job. Disabled scheduling stops new admission. Provider observation continues for active work.

- **Refresh** requests immediate provider and GitHub observation. If inactivity remains ambiguous, keep the linked session, run, worktree and reservation available for inspection.
- **Retry** resumes the saved phase. An execution retry can only start after proven inactivity. On an associated PR, `delivery.reviewers` can use `/taskfeed retry` to retry the same consumed rework receipt after automatic attempts are exhausted, or to resume an unresolved exact-SHA merge operation. The command does not create a new authorization. Use a new `/taskfeed rework` comment to replace failed corrections; use a fresh `/taskfeed complete` after any revision change or definite merge rejection.
- A publication retry or restart resumes from the job's recorded committed candidate. If the worktree has uncommitted changes, commit them through the configured execution workflow before retrying publication. Use `/taskfeed-adopt-candidate <issue-number> <saved-sha> <replacement-sha>` only when intentionally replacing a recorded candidate with the exact current worktree commit.
- **Archive** hides settled jobs while retaining their intake and action receipts. **Clean worktree** only removes a verified, clean Taskfeed worktree with preserved history.
- Cancellation stops new local execution and merge requests. If a merge request may already have reached GitHub, Taskfeed retains the pending delivery intent and observes the PR until GitHub reports merged or closed. Unknown outcomes of already-dispatched writes remain visible for reconciliation.
- A confirmed merge conflict schedules the dedicated native conflict agent in the same worktree and PR. Exhausted conflict work remains preserved. Ordinary rework can replace it only when the worktree is clean at the published commit with no unfinished merge. After conflict resolution is published, a fresh external `/taskfeed complete` command is required.

## Upgrade from Taskfeed 0.x

1. Disable new admissions in every v3 project. Stop submitting ready labels and new supervisor commands.
2. Finish or safely cancel active runs in the old runtime. Verify inactivity for every reservation, including orphaned or ambiguous reservations. Keep the v3 runtime available until this check succeeds.
3. Back up the old Taskfeed store and configuration. Record the issue, worktree, branch, PR, OpenCode session, and Flowgraph run IDs for unresolved delivery. Preserve all artifacts. Finish existing PR review in GitHub.
4. Stop the old scheduler on all projects sharing the local capacity boundary. Install the v4 plugin with scheduling and publication disabled while checking the new configuration.
5. Put the former enqueue allowlist in `source.enqueue_users` and the reviewers in `delivery.reviewers`. Move the base, remote and branch prefix together under `workspace`. Set `source.ready_after` to a UTC cutoff recorded after old admissions stopped. Use [the supervisor cutover](integrations.md#external-engineering-supervisor) before enabling production review.
6. Re-enable scheduling when all preceding steps are complete. Apply ready labels after the cutoff only to issues that should start new work. Leave issues with legacy active PRs out of new admission.

Taskfeed 2.0 leaves the v3 store intact and writes a private SQLite database under `$XDG_STATE_HOME/opencode-taskfeed` or `~/.local/state/opencode-taskfeed`. Back up SQLite using the SQLite backup interface or after stopping every Taskfeed plugin location, including the WAL if present. For rollback, first disable and drain v4 and reconcile its PRs and changed labels before restoring the v3 configuration or scheduler.
