# Phase 2 acceptance fixtures

These are user-owned OpenCode and Flowgraph definitions for opt-in acceptance checks. They live under `tests/fixtures`, outside the published Taskfeed package. Copy the `project` tree into a disposable project to exercise the reference lifecycle; Taskfeed does not install or require them.

The primary agents inherit their model, tools, and permissions from the disposable project's OpenCode configuration. The publisher uses that project's authorized GitHub environment to keep one draft PR on the assigned branch. Taskfeed publication remains disabled in the fixture.

To demonstrate workflow independence, the fixture also includes `.flowgraph/workflows/inventory.yaml` and the user-owned primary agent `.opencode/agents/inventory-scout.md`. Change only `execution.name` from `phase2-reference` to `inventory` in `.taskfeed/config.yaml`. No Taskfeed code or other Taskfeed setting changes.
