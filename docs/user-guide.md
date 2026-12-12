# User guide

1. Add Taskfeed to OpenCode and create a canonical [v4 configuration](configuration.md).
2. Choose an existing agent or Flowgraph workflow. Configure the GitHub enqueue identities, then enable scheduling.
3. Apply the ready label to an open issue from one of those accounts. Use `priority-high`, `priority-normal` or `priority-low` to order work. Add `Depends on: #12, #14` for same-repository prerequisites.
4. Open Taskfeed from the current session to see the project board and its job details. Open **All projects** for the cross-project dashboard and shared capacity. On reduced Mobile hosts the current project remains available when the global project catalog cannot be loaded.
5. If publication is enabled, review the PR once committed work is available. An authorized GitHub **Request changes** review on its current commit starts rework on the same branch. GitHub and your external reviewers own approval and merging.

In an OpenCode server session, `/taskfeed-status 123`, `/taskfeed-retry 123`, and `/taskfeed-cancel 123` address a job by issue number. Use `/taskfeed-refresh` to request immediate synchronization. Job details provide session navigation, PR links, retry and worktree cleanup. Full setup and recovery are in [operations](operations.md).
