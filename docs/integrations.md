# Integrations

Remote issue controls and authorized ready-label reconsideration are described in [Operations and recovery](operations.md). OpenCode clients can also discover the Taskfeed server commands through the location-scoped command catalog and invoke them through the session command API.

## GitHub

Taskfeed uses the authenticated `gh` CLI. It never asks for a separate GitHub token or stores one. All calls use argument arrays and JSON output; untrusted issue text never enters a shell.

### Authentication

```sh
gh auth login
gh auth status
```

Taskfeed checks repository read/write access because it needs labels and comments. If publication is enabled, the existing Git credentials must also allow pushing the Taskfeed branch to the configured remote.

### Discovery

Taskfeed lists only open, non-PR issues carrying all configured trigger labels. It then checks the timeline for the `labeled` event that applied a trigger label. The latest event actor must be in `enqueue_users`; otherwise the issue is skipped and a warning is shown. This prevents a ready label alone from becoming authorization.

Ordering is deterministic by issue creation/number. Pagination is bounded. Issue bodies and a bounded set of recent comments are treated as untrusted execution context.

### Labels

Taskfeed owns only the configured status labels. It removes the ready trigger when work starts, then moves through running/review/blocked/completed. Unrelated labels are never removed. Labels are not distributed locks.

### Comments and gates

Approval requests and results use hidden markers so a restart can find/edit its previous comment instead of duplicating it. A comment command is accepted only if:

- it is a comment on the same issue, created after the gate;
- the actor is in `authorized_users`;
- the gate, issue, job and revision match;
- the live GitHub PR is open, and its current head SHA matches both the gate's reviewed SHA and the current worktree HEAD;
- the gate is still open;
- the decision is a declared outcome.

Approval comments older than the gate, edited/replayed decisions, stale revisions and malformed commands are rejected. The live PR/worktree check is repeated immediately before forwarding. Natural language is never an approval.

### Rate limits and failures

Rate-limit/auth/network failures are logged, surfaced in the TUI and retried with backoff. Job state is not guessed. A failure does not cause a duplicate execution.

### Linked pull requests

Taskfeed reads issue timeline cross-references and resolves current PR head SHAs and draft state directly for commit-based approval. Flowgraph `review: commit` gates require one linked open PR on the assigned worktree branch with a matching head SHA; draft status is informational. Content-based gates use a verified GitHub comment and do not require a PR. Taskfeed does not create a second PR for a Flowgraph run.

## Native OpenCode agents

Taskfeed validates the configured agent, creates a native session at the worktree location, and prompts it with the issue context marked as untrusted. Existing agent/model/tool/permission definitions are authoritative.

Session creation adds scoped deny rules for external directories, `.taskfeed.yaml` and `.taskfeed/**`. These are additional restrictions, not a sandbox. Taskfeed never replies to a permission request. A pending permission is a blocker.

Completion uses native session outcome, pending permissions, idle-hook background work, and the worktree state. The agent prepares the candidate commit. Publication allows untracked output and reports outstanding uncommitted tracked changes.

Native-agent request-changes decisions continue the same session and worktree, bounded by `max_feedback_iterations`. Decisions at Flowgraph-owned human gates are forwarded to the same run; Flowgraph owns their routing, limits, and internal lifecycle. After a successful workflow run, Taskfeed uses its shared publisher and final review gate. Changes requested at that Taskfeed-owned gate start the configured workflow again in the existing Taskfeed worktree with the original issue requirements and untrusted review feedback. Those final review iterations use `max_feedback_iterations`; internal Flowgraph gate decisions do not.

## Stalled work and delivery

Taskfeed tracks meaningful progress per observable stage. Normal implementation and changes-requested rework use the provider observation (native message/token counts or the Flowgraph run revision/usage). A saved completion being published and delivered to review uses only durable delivery checkpoints: completion head SHA, publication status/head/PR/base advance, candidate history and review gate/artifact identity. An active autonomous integration review adds the reviewer's provider progress to the same review/publication stage. An unchanged fingerprint past the stage threshold produces one suspected-stall diagnostic with indeterminate liveness; it never claims the run stopped, and it retains capacity and saved evidence. Scheduled retry backoff, required checks, human review, permissions, dependencies and capacity waiting are excluded. A stalled integration review resumes from the same reviewer session and saved candidate.

## Flowgraph (experimental)

Flowgraph execution is opt-in and experimental. The stable native-agent execution does not require Flowgraph. A completed workflow run uses Taskfeed's existing publisher, review gate and finalizer, regardless of whether the workflow already opened a pull request.

Taskfeed uses Flowgraph's public RPC:

- `capabilities`
- `listWorkflows` (canonical validation and worktree hash match)
- `startRun`, `getRun`, `getRunStep`
- `respondRun`, `pauseRun`, `resumeRun`, `cancelRun`

It does not read Flowgraph storage, inspect internal graph state or interpret routing. Taskfeed sends an objective, observes public run status and blockers, forwards a decision against the exact provider gate and revision, and cancels through Flowgraph's RPC. Workflow nodes, stages, agents, models, permissions, and routing remain user-owned.

### Worktree location

OpenCode server-plugin RPC is bound to the location where the plugin is loaded. Taskfeed activates the worktree location, then uses a Taskfeed observer at that location as a storage-backed RPC worker for Flowgraph. The canonical Taskfeed instance remains the scheduler owner and verifies:

- the workflow hash at the worktree matches the canonical validated workflow;
- the Flowgraph run session is at the worktree;
- every subsequent/parallel step session is at the worktree.

Mismatch cancels the run and blocks the job. An unverifiable session blocks external review. This is fail-closed.

Human nodes can opt into a public review artifact with `review: content` or `review: commit`. Content exposes the immediately preceding completed agent report summary; commit lets Taskfeed verify the linked open PR for the assigned branch and current SHA. If Flowgraph has no content summary or reports active work alongside a gate, Taskfeed keeps the run blocked without publishing an approval command. Unannotated human nodes remain compatible; a linked verifiable PR can still support the existing legacy review path.

The worktree must be able to load the Taskfeed and Flowgraph plugins. Use a global plugin install or commit the plugin `opencode.jsonc`/workflow files. Otherwise workflow execution fails clearly. Taskfeed does not install Flowgraph or fall back to the canonical checkout.

### Human outcomes

Flowgraph gates expose declared outcomes. `approve` maps to `approved` and `request-changes` maps to `changes_requested` only when declared. Otherwise the external command uses a declared outcome. Taskfeed relays the decision through `respondRun` with the current revision and lets Flowgraph route. These workflow-owned gate decisions do not consume Taskfeed's separate final review feedback allowance.

When a workflow completes, Taskfeed publishes the assigned branch through its shared publisher and opens or reuses the PR for final review. Changes requested at this Taskfeed-owned gate start the configured workflow with the original issue requirements and persisted review feedback. The existing PR must remain open on the assigned branch and match the previously reviewed PR identity; unrelated PRs for the same issue do not affect admission.
