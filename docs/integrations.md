# Integrations

Taskfeed uses the GitHub REST API and existing OpenCode agents/workflows. It never stores the GitHub token.

## GitHub

### Authentication

Taskfeed uses GitHub's REST API through Octokit. It reads a token from `GITHUB_TOKEN` or `GH_TOKEN`; if neither is set, it asks the existing Git credential helper for `https://github.com`. No GitHub CLI is required.

```sh
export GITHUB_TOKEN=...
# or configure a Git credential helper for github.com
```

Taskfeed checks repository read/write access because it needs labels and comments. If publication is enabled, the existing Git credentials must also allow pushing the Taskfeed branch.

### Discovery

Taskfeed lists open, non-PR issues carrying every configured trigger label, then checks the timeline for the `labeled` event. The latest event actor must be in `enqueue_users`; a label alone is never authorization. Ordering is deterministic by issue number. Issue bodies and recent comments are untrusted execution context.

### Labels

Taskfeed owns only the configured status labels. It removes the ready trigger when work starts, then moves through running/review/blocked/completed. Unrelated labels are never removed. Labels are synchronization, not locks.

### Comments and gates

Taskfeed reads issue and pull request conversations through the same repository-wide incremental comment feed. Once Taskfeed verifies an associated pull request, it posts operational notices there. Hidden markers make notice publication idempotent across restarts. A decision is accepted only when:

- it is a conversation comment on the associated pull request, created after the gate;
- the actor is in `approvals.authorized_users`;
- the gate, issue, job and revision match;
- the live GitHub PR is open and its head SHA matches the gate's current candidate;
- the gate is still open.

Edited/replayed decisions, stale revisions and malformed commands are rejected. Re-fetching the live PR is repeated immediately before accepting, forwarding or merging. Natural language is never an approval.

On upgrade, an open issue-based gate is replaced by a new gate for the same verified candidate on its PR. Taskfeed recovers previously accepted decisions from their original comment locations.

### Rate limits and failures

Rate-limit/auth/network failures are logged and retried with backoff. Job state is never guessed, and a failure never causes a duplicate execution.

## OpenCode agents

Taskfeed validates the configured agent, creates a native session at the worktree, and prompts it with the issue context marked as untrusted. Existing agent/model/tool/permission definitions are authoritative.

Session creation adds scoped deny rules for external directories, `.taskfeed.yaml` and `.taskfeed/**`. These are additional restrictions, not a sandbox. Taskfeed never replies to a permission request; a pending permission is a blocker with capacity retained. A waiting execution is observed automatically when the permission is resolved.

Completion uses the native session outcome, pending permissions, idle background work and the worktree state. The agent prepares the candidate commit. Publication allows untracked output and reports outstanding uncommitted tracked changes.

Changes requested at the Taskfeed review gate continue the same native session and worktree, bounded by `max_feedback_iterations`.

## Flowgraph (optional)

Flowgraph execution is opt-in and experimental. Agent execution does not require Flowgraph. Taskfeed uses only Flowgraph's public location-scoped RPC:

- `capabilities`
- `listWorkflows` (worktree validation and pinned workflow hash)
- `startRun`, `getRun`, `getRunStep`
- `listRuns`
- `cancelRun`

Taskfeed does not read Flowgraph storage, inspect internal graph state or interpret routing. It sends an objective, observes public run status and blockers, and cancels through Flowgraph's RPC. Workflow nodes, stages, agents, models, permissions, gates, routing and deadlines remain user-owned.

### Provider-owned gates and waiting

Flowgraph `human_input` gates, pauses, permission waits and node-recovery states are reported as provider waiting. Taskfeed keeps the job running, retains capacity and observes the run. When the user responds in Flowgraph, Taskfeed sees the progression and continues automatically. It does not synthesize a Taskfeed gate, forward a decision, or require manual Taskfeed recovery for ordinary continuation.

### Worktree and policy

OpenCode server-plugin RPC is bound to the location where the plugin is loaded. Taskfeed activates the worktree location and uses a storage-backed observer there for Flowgraph RPC. Flowgraph resolves and validates the workflow at the assigned worktree, which was created from the fetched remote base commit. Taskfeed pins that workflow hash and verifies:

- a retry or rework still resolves the pinned workflow hash;
- the Flowgraph run session is at the worktree;
- every subsequent/parallel step session is at the worktree.

Mismatch cancels the run and blocks the job. Flowgraph workflow files must be committed in the repository and available in the worktree. Taskfeed does not install or mutate workflow policy.

The worktree must be able to load the Taskfeed and Flowgraph plugins. Use a global plugin install or commit the plugin `opencode.jsonc`/workflow files. Taskfeed does not install Flowgraph or fall back to the canonical checkout.

## Integration agent

The optional `delivery.integration_agent` is the only extra agent Taskfeed orchestrates. It is used for two purposes:

- **Autonomous approval:** a read-only session reviews the exact published candidate and returns an approval or changes-requested decision.
- **Integration:** a write-enabled session merges the target branch, resolves ordinary conflicts, runs project verification, commits the result and leaves a clean worktree. Taskfeed publishes the result and performs the final merge.

The agent must be distinct from the execution agent. Read-only approval restrictions are enforced through supported OpenCode session permissions, not prompt text alone. The agent is not a sandbox and may run project commands; Taskfeed still controls push and merge authorization.

If the integration produces a provably clean base merge that preserves the approved candidate, approval is retained. Conflict resolution, extra commits or an unverifiable result requires fresh approval. Taskfeed does not maintain a separate automatic conflict resolver.
