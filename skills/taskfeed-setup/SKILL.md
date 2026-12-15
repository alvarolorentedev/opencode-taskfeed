---
name: taskfeed-setup
description: Welcome users to Taskfeed and verify their trusted Codex project is ready.
---

# Get started with Taskfeed

1. Call `taskfeed_status` to activate Taskfeed for this trusted project and read
   its current status.
2. If `.taskfeed.yaml` is missing or invalid, explain the exact configuration
   problem and show a minimal v4 configuration for the project. Never overwrite
   an existing configuration without asking.
3. Explain that `execution.type: agent` maps `execution.name` to a Codex profile
   committed at `.codex/agents/<name>.toml` in the base checkout, while
   `execution.type: workflow` maps it to a FlowGraph workflow under `.flowgraph/`
   and Codex profiles for its nodes. Commit profiles and workflows so worktrees
   inherit them. Users keep their existing `.taskfeed.yaml` and GitHub commands.
4. Explain that Taskfeed runs while this Codex plugin connection stays open. It
   is not a daemon; after Codex closes, queued work resumes the next time
   Taskfeed is activated. Existing executions are reconciled conservatively and
   are never relaunched blindly.
5. To admit work, an authorized GitHub user posts `/taskfeed start` as the first
   line of an issue comment on GitHub. Progress, rework, merge and publication
   then use the same GitHub commands as the OpenCode integration. Do not present
   these as Codex slash commands.
6. Use `taskfeed_status` to supervise progress and the documented control tools
   only for explicit local operator actions. Never auto-approve Codex
   permissions.
7. If the plugin prerequisites are missing, name the requirement: Codex CLI
   0.172.0 or later, a signed-in Codex account, Node.js 22.13 or later, a
   trusted project, and GitHub credentials available to Git. Never ask the user
   to install Bun, edit internal MCP settings, or share credentials.
