# Taskfeed

Taskfeed turns authorized GitHub issues into OpenCode jobs and reviewed pull requests. Run a native agent or a Flowgraph workflow in a dedicated Git worktree. Track project and global capacity, execution health, sessions, and PRs in OpenCode Desktop, Mobile, or the TUI.

| Desktop | TUI |
|---|---|
| ![Taskfeed Desktop Kanban](design/taskfeed-kanban/desktop-wide.jpg) | ![Taskfeed TUI Kanban](design/taskfeed-kanban/tui.jpg) |

## Start a project

Add `@alvarolorentedev/opencode-taskfeed` to `plugins` in your OpenCode configuration. For development, use a local checkout or the packed tarball. Add `.taskfeed.yaml` to the canonical Git checkout.

```yaml
version: 4
source:
  enqueue_users: [your-github-login]
execution:
  type: agent
  name: build
scheduler:
  enabled: true
publication:
  enabled: false
```

Choose an existing primary OpenCode agent. Set `execution.type: workflow` and name an existing Flowgraph workflow to use that provider. Configure GitHub credentials in the OpenCode server environment or its Git credential helper. Apply `agent-ready` from an authorized account to enqueue an open issue.

Set `publication.enabled: true` to push committed changes and open a PR after execution. List authorized reviewers under `delivery.reviewers`. They can request rework with a `CHANGES_REQUESTED` review or a `/taskfeed rework` PR comment bound to the reviewed SHA. They authorize delivery with `/taskfeed complete` and the reviewed SHA; Taskfeed asks GitHub to merge that exact head, and GitHub enforces repository rules. A confirmed merge conflict uses a dedicated OpenCode agent and returns the PR to Review for fresh authorization. OpenCode owns execution permissions. Worktrees isolate Git checkouts, not the operating system.

Open Taskfeed from the OpenCode command palette or use `/taskfeed` in the TUI. A session opens its current project. **All projects** opens the aggregate dashboard where the host supports discovery. Issue commands remain available to authorized enqueue accounts; associated PR commands use `delivery.reviewers`.

- [Configuration](docs/configuration.md)
- [User guide](docs/user-guide.md)
- [Operations and v3 migration](docs/operations.md)
- [Integrations and supervisor cutover](docs/integrations.md)
- [Architecture](docs/architecture.md)
- [Publication security](docs/security.md)
- [Development and verification](docs/development.md)
- [Rewrite comparison](docs/reliability-report.md)

Apache-2.0. See [LICENSE](LICENSE).
