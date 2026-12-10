# OpenCode Taskfeed

**Turn your GitHub backlog into AI coding agent work.**

Label an issue. Let your existing OpenCode agents do the work. Review the pull request.

Taskfeed is an open-source, native [OpenCode](https://opencode.ai/) plugin that turns authorized GitHub issues into scheduled agent jobs — without another coding platform, hosted runner or backlog.

[![npm version](https://img.shields.io/npm/v/@alvarolorentedev/opencode-taskfeed)](https://www.npmjs.com/package/@alvarolorentedev/opencode-taskfeed)
[![CI](https://github.com/alvarolorentedev/opencode-taskfeed/actions/workflows/ci.yml/badge.svg)](https://github.com/alvarolorentedev/opencode-taskfeed/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-black)](https://opencode.ai/)

**[Get started](#quick-start) · [See a real run](https://github.com/alvarolorentedev/taskfeed-playground/issues/7) · [Explore the ecosystem](#the-ecosystem) · [Star this repo](https://github.com/alvarolorentedev/opencode-taskfeed)**

## Stop copying issues into agent chats

You already have a backlog. You already have coding agents. Why spend your time moving requirements between them?

Taskfeed connects the two. Keep requirements, feedback and approvals in GitHub; keep your agents, models, tools and permissions in OpenCode. Your agents work in isolated Git worktrees while you review the results.

~~~mermaid
flowchart LR
    A["GitHub issue<br/>agent-ready"] --> B["Taskfeed<br/>queue + worktree"]
    B --> C["OpenCode agent<br/>or Flowgraph workflow"]
    C --> D["Pull request"]
    D --> E{"External review"}
    E -->|Changes requested| C
    E -->|Approved| F["Done"]
~~~

*With publication enabled. Manual merge is the default.*

## Remote recovery

In GitHub, reapply `agent-ready` from an authorized account or post `/taskfeed status`, `/taskfeed resume`, `/taskfeed recover`, `/taskfeed retry` or `/taskfeed cancel` on an admitted issue. In an OpenCode session at the canonical checkout, use `/taskfeed-status` or `/taskfeed-resume-job <issue-number>`. Recovery preserves the existing branch and worktree. See the [complete command list and recovery behavior](docs/operations.md#recover-resume-and-retry).

## Why Taskfeed?

- **Backlog-driven agentic coding.** Explicitly authorize issues with a label and let Taskfeed schedule them.
- **Dependency-aware queues.** Queue work in advance with a `Depends on: #12` declaration; dependent jobs wait without consuming capacity until their prerequisites are verifiably complete.
- **Your agents, your rules.** Run an existing OpenCode agent or an optional [Flowgraph](https://github.com/alvarolorentedev/opencode-flowgraph) multi-agent workflow. No prescribed development process.
- **Parallel work without checkout conflicts.** Dedicated Git worktrees, project and server-wide concurrency limits, and recoverable job state.
- **Review in GitHub.** Use issues for requirements and pull requests for implementation, verification, exact-commit approval and requests for changes. Manual merge is the default. Autonomous merge is available for explicitly configured protected targets.
- **Native Kanban in OpenCode.** See queued, running, review, needs-attention and completed work in the TUI and Desktop, including a filterable cross-project dashboard with global capacity and per-project partial-data states.

**No additional model API for orchestration.** Polling, scheduling, publication and approval validation use no model tokens. Agent execution uses your configured OpenCode provider and its normal usage limits.

## Quick start

Requires OpenCode V2 (2.3.x or later), Git, a GitHub token or Git credential helper, and an existing selectable agent.

### 1. Install

Add Taskfeed to your global OpenCode configuration or your project's committed `opencode.jsonc`. Keep any existing plugins.

~~~jsonc
{
  "plugins": ["@alvarolorentedev/opencode-taskfeed@0.7.1"]
}
~~~

Restart OpenCode. Taskfeed authenticates with `GITHUB_TOKEN` or `GH_TOKEN`, or a Git credential helper for `github.com`. No GitHub CLI is required.

### 2. Connect your backlog

Create `.taskfeed.yaml` at the repository root:

~~~yaml
version: 3

source:
  repository: auto
  labels: [agent-ready]

execution:
  type: agent
  name: build

scheduler:
  enabled: false
  concurrency: 1

workspace:
  base_branch: main

approvals:
  mode: human
  authorized_users: [your-github-login]
  enqueue_users: [your-github-login]

delivery:
  mode: manual

publication:
  enabled: false
  remote: origin
  draft_pull_request: false
~~~

Replace the GitHub login and choose an existing agent. Commit project-local configuration and agent definitions so they are available in worktrees. Your agent must commit the scoped changes and leave a clean worktree before publication; Taskfeed does not commit arbitrary dirty files.

After verifying the repository, agent and authorized identities, set `publication.enabled: true` to opt into publication. Taskfeed creates a regular pull request by default; set `publication.draft_pull_request: true` to open drafts instead. Explicit `true` and `false` values are preserved, and existing pull requests keep their current draft state.

### 3. Start your first task

Open OpenCode in the canonical checkout, run `/taskfeed` (or open the Taskfeed view in Desktop), and explicitly enable automation.

Create a small GitHub issue with an objective and acceptance criteria. Apply `agent-ready` from an authorized account. Taskfeed takes it from there.

Review the pull request, then copy the exact approval or request-changes command from the originating issue. Approve while the pull request is still open. With `delivery.mode: manual`, merge separately; with `autonomous`, Taskfeed integrates and merges under the configured protection.

## Use multi-agent workflows with Flowgraph

Already have agents that plan, implement, test or review? Connect [Flowgraph](https://github.com/alvarolorentedev/opencode-flowgraph), our YAML workflow engine, instead of hardcoding your process into Taskfeed.

Install both plugins in OpenCode:

~~~jsonc
{
  "plugins": [
    "@alvarolorentedev/opencode-taskfeed@0.7.1",
    "@alvarolorentedev/opencode-flowgraph@1.2.0"
  ]
}
~~~

Change only the execution section of `.taskfeed.yaml`:

~~~yaml
execution:
  type: workflow
  name: development
~~~

Point to your existing workflow and native agents. **Taskfeed decides when to run it; Flowgraph decides how.** With publication enabled, Taskfeed publishes the committed result after successful workflow completion. Final review feedback starts the configured workflow again on the same worktree and PR.

Flowgraph integration is experimental. Native agent execution does not require Flowgraph. See the [integration guide](docs/integrations.md#flowgraph-experimental) and [Flowgraph onboarding](https://github.com/alvarolorentedev/opencode-flowgraph#onboarding) for details.

## See it in action

The [Taskfeed playground](https://github.com/alvarolorentedev/taskfeed-playground) is a real test repository. Follow [issue #7](https://github.com/alvarolorentedev/taskfeed-playground/issues/7) and [PR #8](https://github.com/alvarolorentedev/taskfeed-playground/pull/8) to see a developer/reviewer workflow, publication, requested changes, a revised commit and final approval.

Use your own disposable repository for a first run.

## The ecosystem

Independent tools for the AI-assisted development lifecycle. Use one or combine them.

| Project | What it does |
| --- | --- |
| **Taskfeed** | Turn your backlog into agent jobs and reviewed pull requests. |
| **[Flowgraph](https://github.com/alvarolorentedev/opencode-flowgraph)** | Define repeatable multi-agent workflows, review loops, parallel execution and human gates. |
| **[OpenCode Mobile](https://github.com/alvarolorentedev/opencode-mobile)** | Start and follow OpenCode sessions from Android and iOS. [Get the app](https://getopencode.app/). |
| **[CloudLink](https://opencodecloud.link/)** | Share a local app with clients through an HTTPS preview link, without deploying, and execute the engineering workflow directly from their feedback. Optional subscription service. |

**Build with your agents. Manage work with Taskfeed. Define your process with Flowgraph. Stay connected with OpenCode Mobile. Share the result with CloudLink.**

Each project can be used independently; the table describes complementary products, not a requirement to install them all or a promise of direct integration between every pair.

## Documentation

| Guide | Covers |
| --- | --- |
| [User guide](docs/user-guide.md) | Detailed setup, GitHub commands, review gates, native TUI/Desktop controls and limitations |
| [Configuration](docs/configuration.md) | Full YAML reference and concurrency |
| [Integrations](docs/integrations.md) | GitHub, OpenCode agents and Flowgraph |
| [Operations and recovery](docs/operations.md) | Headless operation, restart recovery, maintenance and troubleshooting |
| [Security](docs/security.md) · [Architecture](docs/architecture.md) · [Development](docs/development.md) | Trust boundaries, internals, tests and releases |

## Control stays with you

Automation and remote publication are opt-in. Authorized GitHub identities control enqueueing and review decisions unless autonomous approval is explicitly configured. Taskfeed never auto-approves native permissions or deploys. It merges only under explicit autonomous delivery and verified branch protection.

Taskfeed runs inside your OpenCode environment; no separate hosted runner is required. GitHub receives the issue updates and published artifacts, and your configured model provider handles inference. Worktrees isolate project files, **not** host permissions or network access. Read the [security model](docs/security.md) before enabling automation on a sensitive repository.

## Help other developers discover Taskfeed

If you want GitHub issues to become real agent work:

- **[Star Taskfeed](https://github.com/alvarolorentedev/opencode-taskfeed)** and share it with another OpenCode user.
- Try it in a small repository and [tell us what works or breaks](https://github.com/alvarolorentedev/opencode-taskfeed/issues).
- [Follow the maintainer](https://github.com/alvarolorentedev) and explore [Flowgraph](https://github.com/alvarolorentedev/opencode-flowgraph) and [OpenCode Mobile](https://github.com/alvarolorentedev/opencode-mobile).

Apache-2.0 licensed. Community-built and independent of the OpenCode team.

