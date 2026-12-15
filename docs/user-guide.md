# User guide

1. Add Taskfeed to OpenCode or install the native [Codex plugin](codex.md), and create a canonical [v4 configuration](configuration.md).
2. Choose an existing agent or Flowgraph workflow. Configure `source.enqueue_users`, then enable scheduling.
3. Post `/taskfeed start` as the exact first line of a comment on an open issue from an authorized account. Use `priority-high`, `priority-normal` or `priority-low` only to order work. Add `Depends on: #12, #14` for same-repository prerequisites.
4. Open Taskfeed from the current session to see the project board and its job details. Open **All projects** for the cross-project dashboard and shared capacity. On reduced Mobile hosts the current project remains available when the global project catalog cannot be loaded.
5. If publication is enabled, Taskfeed posts an actionable review comment in manual mode. Use native reviews and inline comments for context, then post `/taskfeed rework`; or accept the current revision with `/taskfeed merge`. These commands need no SHA or PR number. GitHub enforces merge rules. A confirmed conflict uses the dedicated conflict agent; manual mode requires a new `/taskfeed merge` after resolution is published.

Issue command:

```text
/taskfeed start

Implement the issue requirements.
```

PR commands:

```text
/taskfeed rework

Simplify publication and add a focused regression test.
```

```text
/taskfeed merge
```

The first line must exactly match a supported command. Ordinary discussion, quoted examples, fenced examples, issue descriptions, PR descriptions and native review bodies never trigger operations. Use `/taskfeed retry` or `/taskfeed cancel` on the associated issue or PR to control an operation.

Manual delivery is the default. To enable automatic delivery after successful Taskfeed publication, set `delivery.mode: automatic`. An external PR head is never automatically merged. Reviewers can still request rework, retry, cancel, or explicitly merge an external revision.

In an OpenCode server session, `/taskfeed-status 123`, `/taskfeed-retry 123`, and `/taskfeed-cancel 123` address a job by issue number. Use `/taskfeed-refresh` to request immediate synchronization. Job details provide session navigation, PR links, retry and worktree cleanup. Full setup and recovery are in [operations](operations.md).

Local orphan recovery and permanent deletion use OpenCode commands, job-detail buttons in Desktop/Mobile, and TUI actions. They never require a GitHub comment:

- `/taskfeed-recover-orphan <issue-number>` inspects the ambiguous reservation in the current project and prints no-change instructions. Apply with `/taskfeed-recover-orphan --confirm <job-id>` when inspection proves inactivity, or `/taskfeed-recover-orphan --attest <job-id> <reason>` after reading the duplicate-execution warning when checks succeeded with no active execution but absence cannot be conclusively proven. The job ends in `manual_orphan_recovery`: use **Retry** (or a fresh authorized rework) to start a new attempt; no work starts implicitly. Cancel or Recover orphan → Retry.
- `/taskfeed-delete <issue-number>` shows the project, issue, job ID, revision and state without changing anything. Apply with `/taskfeed-delete --confirm <job-id>`. Only settled jobs with no unresolved execution, publication, delivery or in-flight operation can be deleted. Delete removes only the local Taskfeed job and disposable operational records, records command tombstones so historical comments cannot replay, and lets a fresh authorized `/taskfeed start` create a new job on the same open issue. Settle → Delete → fresh Start.
- **Archive** keeps the local record/history; **Delete job** removes it permanently; **Clean worktree** removes only a verified clean worktree. None of these delete or close GitHub issues/PRs, remove branches or discard commits, and none require manual SQLite edits.
- In the TUI, `o` recovers an orphan, `d` permanently deletes, and `z` archives. Aggregate dashboard actions route to the owning project's canonical path and job ID.
- Flowgraph's public inventory cannot prove a missing run was never admitted. For Flowgraph orphans, use attestation only after confirming the old execution stopped; the warning explains the duplicate-execution risk and the reason is recorded in job audit evidence.
- In Codex, the same operations are available as native Taskfeed MCP tools (`taskfeed_status`, `taskfeed_pause`, `taskfeed_refresh`, `taskfeed_retry`, `taskfeed_cancel`, `taskfeed_recover_orphan`, `taskfeed_delete`, and related controls) plus the Taskfeed skill. They preserve the same preflight, confirmation, owner and redaction rules; Codex has no fabricated slash commands. Taskfeed runs only while the Codex MCP process is alive, never auto-approves permissions, and shares the same SQLite state, capacity and worktrees with OpenCode. See [Native Codex integration](codex.md).
