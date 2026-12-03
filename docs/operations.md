# Operations and recovery

## Startup

- Taskfeed loads as an OpenCode server plugin at each location.
- Only the canonical checkout attempts scheduler ownership.
- Multiple sessions, clients or worktrees therefore converge on one owner.
- Worktree locations run an observer and, when Flowgraph is present, a location RPC worker.
- Nothing runs when automation is disabled, but durable job state remains.
- When the native TUI or Desktop client connects or reconnects, it enumerates OpenCode's registered projects and activates each configured, explicitly enabled canonical checkout. Disabled projects activate only when durable executions or controls need reconciliation. Location failures are isolated so one missing or inaccessible checkout does not stop other projects.
- This restore uses `location.get`; it does not create sessions, invoke a model or require `/taskfeed`. Closing the visualization does not stop the scheduler. OpenCode idle eviction still unloads a location; unattended headless use must set `experimental.location_idle_timeout: false`.

## Headless operation

OpenCode unloads idle locations by default. A plugin cannot retain a location by itself, and a headless server has no native client to enumerate the project registry at startup. For persistent headless operation:

```jsonc
{
  "experimental": { "location_idle_timeout": false }
}
```

Start the server and activate the repository location once:

```sh
opencode serve
opencode api POST /api/session \
  --data '{"location":{"directory":"/absolute/path/to/repo"}}'
```

A session is only used to activate the location; it does not need a prompt or a model call. If the location is evicted, the scheduler stops. Native TUI and Desktop clients restore enabled projects when they connect; bare headless servers require explicit location activation.

## Scheduler ownership

A local lease keyed by project ID + canonical checkout is stored outside the checkout (runtime/temp directory). Acquisition uses an atomic directory create; stale takeover and release are serialized by a breaker; heartbeat updates an open file descriptor so an old owner cannot touch a replacement lease. A former owner checks the lease before dispatching, prompt submission, approval forwarding, workflow observation and publication. On loss it stops.

Only the canonical checkout can acquire the lease or run a tick. Worktree observers reject all scheduler controls with an actionable error; they never dispatch, retry or enable automation locally.

Supported boundary: one local OpenCode server/user on one machine. Cross-host exactly-once execution is not supported. Local state is source of truth for execution ownership; GitHub is source of truth for requirements and decisions.

## Global capacity

Capacity slots are file-backed and shared across projects in the local server boundary. Every adoption, heartbeat, ambiguous mark and release is serialized by a capacity mutex and fenced by token+generation, so a former owner cannot overwrite a newer adoption. A slot is created before workspace/session admission and released only after confirmed completion, confirmed cancellation or proven rejection before admission. Timeouts, missing sessions/runs, failed cancellation and lost provider responses retain the slot in `ambiguous` state. Adopting an existing slot requires explicit recovery and increments its generation.

- Awaiting external approval: capacity released, workspace retained.
- Native permission pending: capacity retained.
- Ambiguous session/run admission or provider outage: capacity retained in `ambiguous` state; do not expect timeout-based release.
- Approval that resumes execution: capacity acquired first; otherwise the decision is persisted and forwarded later.

`globalConcurrency` defaults to 1.

## Restart behavior

On restart Taskfeed observes rather than replays:

- Existing worktrees and branches are never reset.
- Recorded native sessions/Flowgraph runs are reused.
- Native session recovery requires metadata for the exact job, attempt and worktree. A recovered session without a persisted prompt message is resubmitted with the same deterministic message ID, so a prompt that was already accepted is never duplicated.
- A starting job with no execution reference tries provider recovery; if it cannot prove admission, it blocks.
- A running job with an unprovable outcome blocks instead of launching a duplicate.
- Existing capacity obligations are adopted with a new generation; old tokens cannot heartbeat or release them.
- Native completion is tied to the latest prompt message; the previous turn's success cannot complete a newly submitted rework.
- Queued Flowgraph worker requests expire and are cancellable. Immediately before admission the worker rechecks the live lease, generation, claim, job/run identity and capacity. A worker restart does not revive an expired or cancelled request.
- Dirty worktrees are preserved and block publication/cleanup.

A blocked job exposes the `g` recovery action in the TUI. Recovery re-inspects the exact native session and releases retained capacity only when the provider proves the session is inactive: no active run, pending inbox prompt, background operation or unresolved permission. The old execution reference is retained in job history. A failed recovery keeps both the reference and the blocker.

When the recorded native session was deleted, `g` cannot prove inactivity and the job stays blocked. The TUI exposes a separate `o` orphan recovery action for this case. Taskfeed re-confirms that the provider reports the exact session as not found, searches sessions for the exact job, attempt and worktree, and refuses the action if any discoverable execution may still be active. Connectivity and inspection errors are not treated as confirmation. The confirmation dialog states that the developer accepts responsibility for the remaining uncertainty. After confirmation, Taskfeed releases only this job's token+generation-fenced capacity slot, archives the old execution reference, and marks the job failed with blocker `manual_orphan_recovery`. The workspace, branch, commits, admission authorization and attempt history are preserved; pressing `t` retries the same issue. Orphan recovery is never performed automatically.

Retry never resets the attempt counter. When `limits.max_attempts` is exhausted, the TUI explicitly offers one additional authorized attempt; that authorization is recorded and cannot be reused. Further attempts require increasing `limits.max_attempts`. A retried job keeps its admitted GitHub authorization even though the trigger label was already consumed.

## Job removal

The TUI `z` action removes the selected job after showing its state, GitHub issue, native session or Flowgraph run, worktree and retained capacity. Terminal jobs, stale jobs, blocked jobs with a missing native session and inconsistent jobs with missing worktrees or execution references can be removed. A blocked job or an ambiguous capacity reservation requires a second explicit administrative override. Running, starting, paused and review-waiting jobs are refused.

Taskfeed verifies inactivity before deletion. A confirmed missing native session is searched for the exact job, attempt and worktree; a running, pending-permission or unverifiable session blocks deletion. Provider connectivity and inspection failures are not treated as missing resources.

Deletion writes a durable removal tombstone first, releases only that job's fenced capacity slot, removes pending controls and decisions, removes the job record and issue index, and best-effort removes Taskfeed-owned GitHub status labels. Git branches, commits, worktrees, pull requests and native sessions are preserved. Repeating deletion resumes after a crash. The tombstone prevents the scheduler from recreating the job from an existing ready label. Use `e` or `/taskfeed enqueue <issue-number>` to explicitly re-enqueue a still-ready issue.

## Maintenance

`/taskfeed maintenance` scans without modifying anything and reports:

- missing native sessions and missing worktrees;
- orphaned or unreferenced capacity reservations;
- dangling issue indexes and pending controls that point to missing jobs;
- jobs whose GitHub issue is closed or deleted.

Temporary provider, filesystem or GitHub failures are returned as warnings rather than confirmed findings. Selecting a finding offers explicit removal. Orphaned capacity requires a separate administrative override because no job or execution reference remains to prove inactivity.

## Project reset

`/taskfeed reset preview` lists the exact jobs, indexes, controls, removal tombstones, runtime settings and capacity reservations that would be removed. `/taskfeed reset` requires explicit confirmation and refuses unless automation is disabled, `scheduler.enabled` is `false` in configuration, and every retained execution is verified inactive. Jobs with unverified provider inspection, orphaned capacity or unreferenced capacity block the reset.

Reset removes only the current project's Taskfeed keys and releases only that project's capacity slots using token+generation fencing. It preserves Git branches, commits, worktrees, `.taskfeed.yaml`, legacy `.taskfeed/config.yaml`, pull requests, native OpenCode sessions and other Taskfeed projects. The scheduler generation used by Flowgraph workers is retained. Reset does not rewrite GitHub labels or comments; use individual job deletion when Taskfeed status-label cleanup is required. After reset, a new ready label can create a fresh job.

## Failure recovery actions

| Blocker | Action |
|---|---|
| `permission_pending` | Resolve the native permission in the session; Taskfeed resumes observation. |
| `publication_disabled` | Enable publication and retry; or accept local-only. |
| `publication_failed` | Fix remote/auth/scan failure and use retry to publish the existing completed session. |
| `dirty_worktree` | Review/commit manually; retry publication. |
| `remote_artifact_missing` (Flowgraph human gate) | Publish a draft PR on the assigned Taskfeed branch for commit-based workflow review, or expose a typed content artifact for plan review. Taskfeed rechecks. |
| `remote_sha_mismatch` | Update the PR or rerun explicitly. |
| `decision_stale` | Wait for a fresh gate and decide the new revision. |
| `review_artifact_changed` | The PR/draft state, worktree HEAD, content digest or original approval comment changed. Review the current artifact and start a fresh review; the old decision is not replayed. |
| `trusted_context_changed` | Worktree executable policy, agent definitions or plugins no longer match the canonical snapshot. Restore them and start a fresh workflow; the run is cancelled. |
| `decision_precheck_failed` | No provider side effect occurred. Taskfeed rechecks the persisted decision/artifact before forwarding. |
| `decision_forward_ambiguous` | The provider may have admitted the decision. Capacity is retained; inspect the provider and do not replay automatically. |
| `workflow_rework_ambiguous` | Taskfeed retries the same persisted Flowgraph request ID and objective. Capacity remains reserved until admission is confirmed or rejected; the previous completed run is not used to resolve the replacement. |
| `execution_ambiguous` / `provider_error` | Inspect the native session/run; press `g` to recover once Taskfeed proves inactivity, or cancel. If the native session was deleted, press `o` and accept the documented uncertainty. |
| `recovered_inactive` | Capacity was released and the stale execution reference was archived. Retry to start a new attempt. |
| `manual_orphan_recovery` | The developer confirmed a deleted native session and accepted the remaining uncertainty. Capacity was released; workspace, branch, commits, admission evidence and attempt history were preserved. Retry to start a new attempt. |
| `workspace_isolation_failed` | The run was cancelled; inspect Flowgraph and fix location/plugin configuration. |

## Cleanup

Workspace cleanup is explicit and only for completed/cancelled/failed jobs. Taskfeed checks:

- the directory is in OpenCode's worktree inventory;
- it is not the canonical checkout;
- it is clean (no uncommitted/untracked work);
- the branch is Taskfeed-owned.

It removes the worktree with `force: false` and retains the branch/commits. Dirty or user-managed worktrees are never deleted.

## Logs

Taskfeed logs structured events to the OpenCode server console with `taskfeed:` prefixes. Secrets and credential-like values are redacted. TUI warnings expose the latest actionable failures. Stable job IDs and issue numbers correlate events.

## Verification

```sh
bun run typecheck
bun run test
bun run verify:pack
```

Opt-in real tests are split by scope:

```sh
bun run test:real:native
bun run test:real:flowgraph
```

The native suite starts real OpenCode services with controlled temporary repositories and a deterministic mock OpenAI-compatible model that performs real file edits and commits. Native restart coverage uses a killed process and genuine stale-lease recovery; it does not delete locks. It does not require Flowgraph.

The Flowgraph suites resolve the Flowgraph plugin from `../opencode-flowgraph` or `FLOWGRAPH_PLUGIN`. The plan-review test demonstrates the current upstream blocker: Flowgraph executes a real planning agent, but its public human gate does not expose a typed content artifact, so Taskfeed blocks instead of inferring a plan from prose.

A separately gated real GitHub mutation suite is available but is not run without explicit authorization:

```sh
RUN_REAL_GITHUB=1 \
TASKFEED_TEST_REPOSITORY=owner/disposable-repo \
TASKFEED_GITHUB_ALLOWLIST=owner/disposable-repo \
bun run test:real:github
```

The suite refuses the production Taskfeed repository, requires an exact allowlist match, and cleans up its test issue, label (if created), branch and PR. It is reported as pending until actually executed.

## Troubleshooting

- **RPC unavailable after install:** restart OpenCode; verify the plugin entry is visible from the canonical and worktree locations.
- **Scheduler leader false:** another OpenCode instance owns the project or a stale lease is still within its expiry; inspect the TUI warning/log.
- **Flowgraph unavailable:** ensure Flowgraph is configured and visible in the worktree, not only the canonical checkout.
- **Flowgraph worker inactive:** commit plugin config/workflow files and/or install plugins globally. Taskfeed fails closed.
- **Publication blocked:** check remote credentials, branch fast-forward state, clean worktree, protected paths/secrets and PR head SHA.
- **No jobs:** automation disabled, config invalid, GitHub auth/permission failure, no ready label, or ready label applied by an unauthorized account.
