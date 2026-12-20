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

Choose an existing primary OpenCode agent. Set `execution.type: workflow` and name an existing Flowgraph workflow to use that provider. Configure GitHub credentials in the OpenCode server environment or its Git credential helper. Post `/taskfeed start` as the exact first line of an issue comment from an account in `source.enqueue_users` to authorize implementation. Priority labels remain classification metadata only.

Flowgraph remains optional. When `@alvarolorentedev/opencode-flowgraph` `>=3.6.0 <4` is installed, the OpenCode host automatically uses its shared native harness adapter (contract version 1) for direct agent execution and its existing location-scoped RPC for workflow execution. A missing or older package falls back to Taskfeed's built-in OpenCode bridge without breaking agent mode. Portable hosts can supply the same workflow adapter through `workflowHarness`; workflow state stays outside the worktree under `$XDG_STATE_HOME/opencode-taskfeed/flowgraph/<project>/<workspace>/` unless the host injects storage.

## Codex

Taskfeed is also a native Codex plugin (Codex CLI `0.172.0` or later, Node `22.13` or later, signed in and running in a trusted project). Register the repository marketplace, then install Taskfeed from **Plugins Directory**, or run:

```sh
codex plugin marketplace add alvarolorentedev/opencode-taskfeed --ref main
codex plugin add taskfeed@taskfeed-alpha
```

The catalog follows npm `next`; `@latest` is promoted separately. Codex supplies the `codex` harness identity automatically, uses the same `.taskfeed.yaml` v4 configuration and GitHub commands, and exposes read-only `taskfeed_status` plus authorized local control tools and a Taskfeed skill. Commit Codex profiles at `.codex/agents/<name>.toml` and optional workflow definitions under `.flowgraph/` in the base checkout so worktrees inherit them. Taskfeed runs only while the Codex MCP process is alive, shares one SQLite database/capacity/worktrees with OpenCode hosts, never auto-approves Codex permissions, and recovers existing sessions and runs after restart. See [Native Codex integration](docs/codex.md).

Set `publication.enabled: true` to push committed changes and open a PR after execution. `delivery.mode` defaults to `manual`: reviewers listed in `delivery.reviewers` use `/taskfeed rework` or `/taskfeed merge` as the exact first line of a PR comment. Set `delivery.mode: automatic` to authorize delivery of each successfully published Taskfeed commit automatically. Both modes use the same exact-SHA GitHub merge request; GitHub enforces repository rules. Native reviews provide rework context but do not trigger work. Confirmed merge conflicts use a dedicated native agent in the owning harness and publish a new revision. Each harness owns execution permissions. Worktrees isolate Git checkouts, not the operating system.

The remote commands are `/taskfeed start` on an issue and `/taskfeed rework`, `/taskfeed merge`, `/taskfeed retry`, or `/taskfeed cancel` on its PR. Commands need no identifiers. Start and rework comments may contain optional instructions after the command line.

Open Taskfeed from the OpenCode command palette or use `/taskfeed` in the TUI. On OpenCode Desktop 2.6.6, Taskfeed is a native Psychoscript GUI plugin (contract `1.22`) with a session sidebar panel, a home aggregate dashboard, native dialogs and job controls. A session opens its current project. **All projects** opens the aggregate dashboard where the host supports discovery. Issue commands remain available to authorized enqueue accounts; associated PR commands use `delivery.reviewers`.

Local operator controls never require a GitHub comment: `/taskfeed-recover-orphan <issue-number>` inspects an ambiguous orphaned execution and prints `/taskfeed-recover-orphan --confirm <job-id>` or `/taskfeed-recover-orphan --attest <job-id> <reason>`; `/taskfeed-delete <issue-number>` inspects a settled job and prints `/taskfeed-delete --confirm <job-id>`. The same **Recover orphan** and **Delete job** controls appear in Desktop/Mobile job details and in the TUI (`o` recover orphan, `d` delete, `z` archive). Recover orphan retires only the selected attempt, releases only its capacity reservation, preserves the worktree, branch, commits, candidate, PR and authorized rework, and leaves **Retry** available to start a fresh attempt. Delete permanently removes only the settled local job and its disposable records; it never deletes or closes GitHub issues/PRs, removes branches, cleans worktrees, discards commits or resets the database. Archive and Clean worktree remain separate controls. No manual SQLite edits are required.

- [Configuration](docs/configuration.md)
- [Native Codex integration](docs/codex.md)
- [User guide](docs/user-guide.md)
- [Operations and command migration](docs/operations.md)
- [Integrations and external supervisor discovery](docs/integrations.md)
- [Architecture](docs/architecture.md)
- [Publication security](docs/security.md)
- [Development, releases and verification](docs/development.md)
- [Rewrite comparison](docs/reliability-report.md)

## Releases

Taskfeed follows SemVer 2.0.0 and Conventional Commits. Stable releases are promoted from tested `@next` candidates; `fix:` is a patch, `feat:` is a minor, and a breaking change is a major release. Use `@next` for the newest tested candidate, `@latest` for the stable channel, or an exact version such as `@2.2.3` for reproducible installs. See [Development, releases and verification](docs/development.md).

Apache-2.0. See [LICENSE](LICENSE).
