# User guide

1. Add Taskfeed to OpenCode and create a canonical [v4 configuration](configuration.md).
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
