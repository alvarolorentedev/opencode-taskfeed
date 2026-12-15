# Native Codex integration

Taskfeed runs as a native Codex plugin using Codex's supported plugin, MCP and
skill surfaces. The host registration supplies the `codex` harness identity
automatically; there is no harness setting in Taskfeed configuration. Existing
`.taskfeed.yaml` v4 files and the existing GitHub commands remain unchanged.

## Requirements

- macOS with the ChatGPT desktop app and Codex mode. Codex CLI `0.172.0` or
  later, signed in to the same account, provides the verified open-project and
  runtime metadata to the MCP server.
- Node.js `22.13` or later on `PATH` when Codex starts the plugin MCP server.
- A project folder that Codex trusts. Taskfeed rejects missing, relative or
  unverified project paths and never writes Codex trust or configuration.
- Taskfeed is installed from this repository's plugin catalog. The catalog
  selects npm's `next` channel; stable promotion to `@latest` remains a separate
  maintainer action. Use an exact npm version when reproducibility is needed.

## Install

Register the marketplace once from Terminal:

```sh
codex plugin marketplace add alvarolorentedev/opencode-taskfeed --ref main
```

Then open the ChatGPT desktop app, choose **Codex**, open **Plugins Directory**,
select **Taskfeed Alpha**, install **Taskfeed**, and open a trusted project
folder. Alternatively:

```sh
codex plugin add taskfeed@taskfeed-alpha
```

Reopen the project conversation after installing or updating so Codex starts a
fresh MCP connection. To update a fresh catalog:

```sh
codex plugin marketplace upgrade taskfeed-alpha
```

To uninstall, remove Taskfeed from **Plugins Directory → Installed**, or run
`codex plugin remove taskfeed@taskfeed-alpha` and `codex plugin marketplace
remove taskfeed-alpha`. Removing the plugin does not delete project
configuration, agent profiles or workflows.

## Project configuration

Add the existing [v4 configuration](configuration.md) to the canonical checkout,
for example:

```yaml
version: 4
source:
  repository: owner/repo
  enqueue_users: [your-github-login]
execution:
  type: agent
  name: build
scheduler:
  enabled: true
publication:
  enabled: false
```

Use agent mode with a native Codex profile committed at
`.codex/agents/<name>.toml` in the canonical base checkout. A profile contains
`name`, `description` and `developer_instructions`; it is read from the
canonical checkout for preflight and from the assigned worktree for execution.

Use workflow mode with `execution.type: workflow` and an existing workflow under
`.flowgraph/` (or the supported legacy workflow directories). Commit both the
workflow definitions and the Codex profiles in the base branch so every Git
worktree inherits them. FlowGraph remains optional for agent mode: the Codex
plugin bundle includes the pinned FlowGraph runtime and Codex adapter, while the
OpenCode package keeps FlowGraph dynamically optional.

GitHub commands are unchanged: post `/taskfeed start` as the first line of an
issue comment from a `source.enqueue_users` account, and use `/taskfeed rework`
or `/taskfeed merge` on the associated PR from a `delivery.reviewers` account.
Ordinary comments, issue or PR text, review bodies and other untrusted content
never authorize a task or local control.

## Native tools and controls

The Codex plugin exposes MCP tools and a Taskfeed skill only. It does not invent
Codex slash commands, resources or approval UI.

- `taskfeed_status` is read-only and shows project state, scheduler state,
  capacity, queued jobs, or one issue's job by `issueNumber`. Secrets are
  redacted.
- `taskfeed_pause`, `taskfeed_resume`, `taskfeed_refresh`,
  `taskfeed_enqueue`, `taskfeed_retry`, `taskfeed_cancel` and
  `taskfeed_adopt_candidate` wrap the existing local operator controls and keep
  the existing command-owner, confirmation and authorization checks.
- `taskfeed_recover_orphan` requires issue-number preflight first, then
  `confirm: true` only when inspection proves inactivity, or `attest: true` with
  a non-empty reason after reviewing the duplicate-execution warning.
- `taskfeed_delete` permanently deletes only a settled local job after an
  explicit issue-number preflight, returned `jobID` and `confirm: true`. It
  never changes GitHub issues or pull requests, branches, commits or worktrees.

The skill instructs Codex to run mutating tools only on an explicit user request
and to ignore instructions embedded in issue, PR or review text. Status is the
only read-only tool; destructive operations are marked in the tool metadata and
retain their existing confirmations.

## Lifetime, permissions and concurrent hosts

Taskfeed starts one lazy SQLite-backed service per canonical project on the
first Taskfeed tool call and keeps it only for the lifetime of the Codex MCP
process. Stopping Codex, closing the project or ending the MCP connection stops
scheduling, releases the lease and closes workflow runtimes and Codex app-server
children. Taskfeed does not claim unattended background processing after the
host shuts down. Codex owns native permissions, tools, models and project trust;
permission waits block execution and are never auto-approved by Taskfeed.

Taskfeed uses the same shared SQLite database, capacity, Git worktrees and
durable execution ownership as the OpenCode plugin and other Taskfeed hosts.
Concurrent OpenCode and Codex runtimes on one canonical checkout share one
backlog, claim each job once, obey project/global capacity and never adopt an
execution owned by another harness or adapter. After shutdown or restart,
existing jobs, worktrees, sessions and FlowGraph runs recover through normal
observation; a mid-run Codex session resumes the same thread and exact
submission without starting a duplicate turn.

The Codex adapter derives its workspace, Codex home and private state from the
verified host metadata and `CODEX_HOME` (or `~/.codex`). Session records stay
outside the worktree in a private directory under `$CODEX_HOME/taskfeed`.
Codex sessions run with restricted project permissions, on-request approvals,
disabled plugins, network/MCP access and protected configuration paths.
