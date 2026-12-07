# Operations and recovery

## Startup

- Taskfeed loads as an OpenCode server plugin at each location.
- Only the canonical checkout attempts scheduler ownership.
- Multiple sessions, clients or worktrees therefore converge on one owner.
- Worktree locations run an observer and, when Flowgraph is present, a location RPC worker.
- With automation disabled, Taskfeed reconciles existing executions and accepts authorized controls. Automatic discovery and dispatch are disabled.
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

## GitHub synchronization and rate limits

The local scheduler still ticks every second for execution monitoring, capacity and local controls. Routine GitHub reads follow `scheduler.poll_interval_seconds`: discovery, issue/PR reconciliation, priority and dependency refresh, and comment-command discovery. A queued or running job, or an approval gate, does not speed up unrelated repository discovery. Approval decisions are checked every 60 seconds when the routine interval is longer. Repository comment snapshots are shared between approval and command readers; old terminal jobs use that shared feed instead of one request per job. Ready-label reconsideration remains part of routine issue discovery.

`/taskfeed-refresh` requests an immediate coordinated synchronization. It clears local snapshots and moves the normal discovery deadline forward, but the client still enforces the host's shared cooldown. A one-second local tick never bypasses that cooldown.

The GitHub client reads REST rate-limit headers and coordinates request spacing and cooldown state through local shared storage across Taskfeed projects and OpenCode processes on the same host. Core and GraphQL primary budgets remain distinct. A `Retry-After` or transient host failure blocks all resources; primary exhaustion blocks the affected resource. Secondary limits, HTTP 429, network errors and transient server errors receive the provider retry time or bounded exponential backoff with jitter. Permission-related 403 responses are not treated as rate limits. Taskfeed resumes remote work automatically when the cooldown expires and does not query the rate-limit endpoint.

Status and the existing dashboard show known requests by repository/operation, estimated CLI mutations, unmeasured API invocations, REST/GraphQL allowance where available, cooldown/reset time, deferred operations and recent failures. Known request counts are measured `gh api` calls; a CLI invocation is not presented as one request when the number of underlying requests is unknown.

When publication is interrupted by GitHub rate limiting, Taskfeed retains the completed candidate and retries the saved publication stage after the cooldown. It does not rerun implementation or start the optional blocker validator for a temporary outage. Approval comments and remote commands are still checked against the exact live comment before they are accepted or executed.

## Dispatch order and priority

Among queued jobs in the configured repository, Taskfeed dispatches highest priority first: `priority-high`, then `priority-normal` (also the default when no priority label is present), then `priority-low`. Within one priority, it preserves durable admission order using the stored job creation time, with the stable task key as the final deterministic tie-break. The sort runs on a copy for each dispatch pass; it never changes admission timestamps, attempts, revisions or event history.

Priority is refreshed from the labels Taskfeed already reads: the bounded ready-issue listing, the issue JSON fetched during external-state reconciliation, and one read of each queued candidate when dispatch capacity becomes available, immediately before that dispatch pass re-orders the candidates. A change affects the issue's next eligible dispatch after a successful read; it never preempts, restarts or reorders running work. These reads are bounded: none run while project or global capacity is full, so a busy scheduler performs no extra reads per tick. If GitHub cannot be read, the last persisted priority is retained rather than falling back to normal. Priorities are stored in the job record and survive restarts. When an issue carries several recognized priority labels, the highest wins and a deterministic warning names the issue and labels. Priority labels do not authorize enqueue and do not bypass disabled or paused automation, retry backoff, blockers, project concurrency or global capacity.

## Global capacity

Capacity slots are file-backed and shared across projects in the local server boundary. Every adoption, heartbeat, ambiguous mark and release is serialized by a capacity mutex and fenced by token+generation, so a former owner cannot overwrite a newer adoption. A slot is created before workspace/session admission and released only after confirmed completion, confirmed cancellation or proven rejection before admission. Timeouts, missing sessions/runs, failed cancellation and lost provider responses retain the slot in `ambiguous` state. Adopting an existing slot requires explicit recovery and increments its generation.

- Awaiting external approval: capacity released, workspace retained.
- Native permission pending: capacity retained.
- Ambiguous session/run admission or provider outage: capacity retained in `ambiguous` state; do not expect timeout-based release.
- Approval that resumes execution: capacity acquired first; otherwise the decision is persisted and forwarded later.

`globalConcurrency` defaults to 1.

## Stalled stages

Taskfeed persists meaningful progress for each tracked stage from its own observation source. Implementation and changes-requested rework execution use the provider observation: native message count plus token usage, or the Flowgraph run revision and usage. Saved-completion delivery uses only durable checkpoints: completion head SHA, publication status/head/PR/base advance, candidate history length and review gate/artifact comment identity. Scheduler heartbeats, `lastObservedAt` refreshes, labels, comments, retry counters or timestamps and arbitrary checkpoint writes never count as progress. Each successful observation compares the stage fingerprint with the durable stage record. A change records the new progress time; an unchanged fingerprint past the stage threshold blocks the job once with `stage_stalled`. The threshold is `limits.stall_seconds_by_stage.implementation` or `.review_publication`, falling back to `limits.stall_seconds`. A single long model or tool call, or a single publication attempt that produces no checkpoint, can therefore reach the threshold; the diagnostic reports a suspected stall and indeterminate liveness, and the provider is not interrupted.

Active implementation/rework execution and active saved-candidate publication/review delivery can stall. Queued dependency/capacity waiting, awaiting human review, native permission requests, paused executions, pending decisions or cancellation, terminal states, publication that is disabled or not owed, providers that expose no progress fingerprint, and a scheduled retry backoff are excluded. A transient inspection failure blocks the existing `provider_error` path and rebaselines the stage window when the provider becomes observable again, so an outage does not become a stall.

While stalled, Taskfeed keeps observing the relevant source and refreshing its last observation time. It never cancels, restarts, replays or releases the stage. A later fingerprint change clears only that stage's stall blocker and transitions the job back to running with the same capacity token and generation. Restart preserves the stage record, so a restart cannot reset a stall. While a configured independent validator is being reconciled, observation pauses for that bounded validation attempt; retained capacity, execution identity and saved evidence are unaffected. A stalled execution may not be replayed; a stalled publication may retry the same saved candidate without rerunning implementation. The single blocker comment is updated only when its stable content changes; TUI details show stage, activity, last progress age, last successful observation age and the threshold, plus waiting-for-review/retry states.

## Restart behavior

On restart Taskfeed observes rather than replays:

- Existing worktrees and branches are never reset.
- Before creating a new task worktree, Taskfeed resolves the configured remote and base branch, fetches that exact branch, and records the fetched commit as the workspace plan and original base SHA. The canonical checkout's HEAD, index and working files are never modified, so a dirty or behind canonical checkout does not block fresh worktree creation.
- If the configured remote or base branch is missing, the remote default cannot be resolved, or fetching fails, Taskfeed refuses to create execution from stale refs. No worktree or branch is created, capacity is released, and the implementation attempt count is unchanged. Transient failures retry with bounded backoff; permanent failures block.
- An interrupted preparation at any stage reuses the persisted plan and original base SHA; recovery never recomputes the base from mutable refs or the task HEAD and never duplicates a branch or worktree. A legacy/ambiguous branch without a recorded base blocks with `base_unrecorded` and its work is preserved.
- Remote-backed operation is the default. Taskfeed only skips fetching when `workspace.local_only: true` is set explicitly; it then resolves `workspace.base_branch` or the canonical checkout's current branch without fetching. A project with no remote and no explicit local-only policy fails closed before creating anything, and `local_only: true` is rejected with publication enabled. A GitHub `source.repository: auto` still requires a GitHub remote, so a local-only repository normally needs explicit `owner/repo`.
- Recorded native sessions/Flowgraph runs are reused.
- Native session recovery requires metadata for the exact job, attempt and worktree. A recovered session without a persisted prompt message is resubmitted with the same deterministic message ID, so a prompt that was already accepted is never duplicated.
- A starting job with no execution reference tries provider recovery; if it cannot prove admission, it blocks. A start interrupted while preparing is queued without spending an attempt and reuses its persisted workspace plan.
- A running job with an unprovable outcome blocks instead of launching a duplicate.
- Existing capacity obligations are adopted with a new generation; old tokens cannot heartbeat or release them.
- Native completion is tied to the latest prompt message; the previous turn's success cannot complete a newly submitted rework.
- Queued Flowgraph worker requests expire and are cancellable. Immediately before admission the worker rechecks the live lease, generation, claim, job/run identity and capacity. A worker restart does not revive an expired or cancelled request.
- Dirty worktrees are preserved and block publication/cleanup.

#### Execution policy and recovery

New executions save the authorized OpenCode configuration, agent and plugin fingerprints, and the Flowgraph workflow hash when applicable. Advancing canonical main or changing its configuration affects new admissions. Existing jobs still compare the assigned worktree to their saved policy. Review rework uses that same policy and worktree. Older jobs without a saved snapshot continue to require a matching canonical configuration. A worktree policy or executable plugin change requires restoring the authorized policy or explicit maintainer intervention.

A failed preparation uses its own retry budget. After implementation completes, Taskfeed retries transient publication and review notice errors from their saved checkpoints. Status shows the next retry time and exhausted notice attempts. Use `/taskfeed retry` or `/taskfeed-retry <issue>` to retry a stopped delivery stage. If a repair changed a completed candidate, an explicit retry of the clean assigned branch records the replacement SHA, preserves the earlier evidence, scans the complete outgoing history and requests fresh review. Check application-specific test results in that review. The previous approval is tied to the previous artifact.

An interrupted Flowgraph checkpoint can resume in the original run when Flowgraph and OpenCode both confirm that all affected turns stopped and no permission is pending. With the scheduler enabled and unpaused, Taskfeed records at most two automatic attempts per run. It retains capacity when admission or inactivity is uncertain. Use `/taskfeed-resume-job <issue>` to retry a confirmed interrupted checkpoint explicitly.

## Recover, resume and retry

- **Recover** checks the existing execution and reconciles its current state. Confirmed inactive references go into job history. Recovery preserves the assigned branch and worktree and does not spend an implementation attempt.
- **Resume** uses the existing Flowgraph run when it is safely paused. For a terminal or interrupted attempt, it queues the configured execution in the same worktree after inactivity is proven. The next execution gets the issue, recovery reason and previous summary when available.
- **Retry** can queue a new implementation attempt after a confirmed stop. If execution completed with a recorded candidate commit, retry uses that commit for publication and external review without starting the provider again.
- **Dirty completion** blocks publication. Resume or retry allows the configured execution to inspect, validate and finish the work. Taskfeed never resets or stashes the worktree and leaves commit decisions to the configured native agent or workflow. If its instructions or permissions prevent the work, use the execution's reported reason to resolve the conflict.

For an admitted native prompt whose recorded session is confirmed deleted, Taskfeed checks for an exact job, attempt and worktree match. It adopts a positively identified replacement session, or archives the deleted reference if a complete provider inventory has no potentially active match. A deleted legacy session without proof of prompt admission still needs the TUI's explicit orphan recovery confirmation. A temporarily inaccessible provider, a live permission request, and unproven admissions retain capacity.

Flowgraph recovery uses its public location-scoped API. New runs carry a Taskfeed identity in the objective for recovery after a lost response. If Flowgraph cannot identify a run or prove native execution has stopped, capacity remains reserved. Use the original run in Flowgraph to resolve the blocker, then recover the Taskfeed job.

Interrupted attempts with a remaining budget get a scheduled retry after backoff while scheduling is enabled. Temporary publication failures retry the saved candidate after bounded backoff. Explicit retry preserves the attempt counter. At the limit the TUI can authorize one extra attempt. GitHub and server commands respect the configured limit.

### Independent blocker validation

When `blocker_validation.agent` is configured, an eligible blocked job may be diagnosed by that existing native agent before Taskfeed declares that human intervention is required. Deterministic retry and interrupted-node reconciliation take precedence: a validator starts only when no deterministic retry is scheduled. Eligible blockers are a saved-candidate `publication_failed`, `external_state_unavailable` or `workspace_unavailable`, with a clean worktree at the recorded commit, plus a `stage_stalled` implementation/rework execution (read-only worktree inspection, existing capacity) or a `stage_stalled` saved-candidate delivery (clean worktree at the saved commit and existing capacity). Exact-artifact and history blockers, secrets, protected/generated content, review/approval, permissions, capacity ambiguity and interrupted execution never start a validator. A retry repeats worktree verification and publication at the same saved commit; it never reruns implementation, creates a worktree or spends an implementation attempt. An execution stall can never retry or release the active run; a publication stall may retry the same saved candidate.

Each validator session receives redacted stage, blocker, job/worktree, candidate, review, completion, publication and capacity evidence as untrusted data. It may return only `retry` or `human_required`. Invalid output, a missing agent, an exhausted per-candidate budget, a changed candidate, a timeout or an ambiguous capacity release fails closed. Taskfeed releases validator capacity only after confirmed inactivity, preserves the completion, candidate history, publication evidence and worktree, and updates the single blocker diagnostic with the validator reason and evidence plus why recovery was refused or exhausted. Omitting `blocker_validation` disables the feature.

### GitHub controls

Reapply the configured ready labels from an account in `approvals.enqueue_users` to reconsider an existing job. Taskfeed admits new issues, keeps existing queued, running, review and completed jobs, and attempts safe recovery of failed, blocked or cancelled jobs. A fresh event produces one durable result. When no action can proceed, read the posted reason and next action.

Post one of these commands on the issue associated with an existing job:

| Comment | Operation |
|---|---|
| `/taskfeed status` | Report the job, attempt, blocker and pull request when available |
| `/taskfeed resume` | Continue existing work |
| `/taskfeed recover` | Reconcile the preceding execution |
| `/taskfeed retry` | Retry execution or publication according to the saved outcome |
| `/taskfeed cancel` | Request cancellation and report whether it is confirmed |

The commands use the enqueue allowlist. Taskfeed re-fetches the exact original unedited issue comment before acting, records its outcome, and reports it on the issue. Submit a new comment for a new request. Commands older than seven days expire. Review decisions continue to use the independent approver allowlist, gate ID and revision.

### OpenCode server commands

Run these in a session at the canonical checkout. They use OpenCode's authenticated, location-scoped server command catalog and deliver synthetic responses without model prompts. Project controls are `/taskfeed-status`, `/taskfeed-on`, `/taskfeed-off`, `/taskfeed-pause`, `/taskfeed-resume` and `/taskfeed-refresh`. For one issue, append its number to `/taskfeed-status`, `/taskfeed-resume-job`, `/taskfeed-recover`, `/taskfeed-retry`, `/taskfeed-cancel` or `/taskfeed-enqueue`. Enqueue still requires a current authorized ready label. A queued retry waits for scheduling and execution capacity. The interactive dashboard remains at `/taskfeed`.

A blocked job publishes a single diagnostic comment per job. Taskfeed updates that comment when the blocker, capacity state or independent validation outcome changes. The comment shows the blocker code, reason, retained capacity, validator reason/evidence when present and the next recovery action; server status commands show the blocker code, reason, retained capacity and next recovery action. A `stage_stalled` comment also shows the stage, execution/delivery activity, absolute last-progress/stall/threshold evidence, why no waiting state applies and that liveness is indeterminate; age-based values stay in the TUI, so repeated ticks do not edit the comment.

An external merge of the associated PR at the reviewed SHA records a completed external outcome and invalidates the old gate. Closing or deleting the issue stops outstanding execution through the provider and retains ambiguous capacity until inactivity is confirmed. A closed unmerged or changed PR invalidates its gate; a draft-state change alone does not. Restore the associated open PR if review should continue, then retry publication from the saved candidate. Taskfeed publishes an actionable result comment for merged or closed issues once terminal reconciliation is confirmed. Deleted/missing issues are reconciled locally and reported through status without a GitHub result comment. Transient GitHub API failures are retried and never treated as a closed, merged or deleted resource.

Taskfeed refreshes the configured remote base before creating a worktree. If an existing Flowgraph worktree has different executable policy, bring its policy into agreement with the canonical checkout before resuming it. A fast-forward to the trusted base is appropriate when it preserves the assigned branch and all local work. Taskfeed checks the policy before activating the location.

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
| `stage_stalled` | A suspected stall: Taskfeed has not observed meaningful implementation/rework execution progress or a saved-candidate publication/review delivery checkpoint within the stage threshold. Liveness is indeterminate, so Taskfeed does not claim the work stopped. Capacity, the execution reference or saved publication evidence, and the worktree are retained; Taskfeed never kills, restarts or replays a slow run. Inspect the worktree/session/publication state, then either wait for a fingerprint change (the job resumes automatically and clears the blocker), or cancel explicitly. `/taskfeed-recover` refuses while the provider reports the run active. When `blocker_validation.agent` is configured, one read-only diagnosis runs per stall episode; an execution stall can never retry or release the run, while a publication stall may retry the same saved candidate. |
| `publication_disabled` | Enable publication and retry; or accept local-only. |
| `publication_failed` | Deterministic retries run first. When configured, the independent validator may retry the saved candidate when no deterministic retry remains; otherwise, or after its budget, use retry to publish the completed work after fixing the reported problem. If the task branch diverged, reconcile it manually. Rotate confirmed credentials and remove them from the outgoing history before retrying. |
| `external_state_unavailable` | Restore GitHub access. Taskfeed retries publication from the saved completion; when configured, the independent validator may retry the same saved candidate immediately for a non-retryable error, or after deterministic retries are exhausted. |
| `workspace_unavailable` | Restore access to the assigned worktree and branch. Taskfeed retries worktree verification with bounded backoff; when configured, the independent validator may retry the saved candidate after deterministic retries are exhausted. |
| `publication_head_changed` | Commit the repair in the assigned worktree, then explicitly retry to scan the new commit and request fresh review. |
| `workspace_fetch_failed` | A transient remote fetch/authentication/network or worktree creation failure occurred before any execution side effect. Capacity is released, the attempt count is unchanged, and Taskfeed retries with bounded backoff. If it persists, fix the reported environment and retry explicitly. |
| `workspace_preparation_failed` | The configured remote, base branch or default branch could not be resolved, no remote exists while `workspace.local_only` is false, the repository/worktree was ambiguous, or preparation retries were exhausted. No execution was admitted. Fix the reported remote/branch/worktree problem and retry; existing branches, commits and dirty files are preserved. |
| `base_unrecorded` (workspace preparation detail) | A legacy task branch exists without a persisted original base. Inspect it manually; Taskfeed will not recompute a base or delete/reset the work. |
| `dirty_worktree` | Resume the configured execution in the existing worktree. Check its reported commit or permission blocker. |
| `remote_artifact_missing` (Flowgraph human gate) | Publish a pull request on the assigned Taskfeed branch for commit-based workflow review, or expose a typed content artifact for plan review. Taskfeed rechecks. |
| `remote_sha_mismatch` | Update the PR or rerun explicitly. |
| `decision_stale` | Wait for a fresh gate and decide the new revision. |
| `review_artifact_changed` | The PR state/head, worktree HEAD, content digest or original approval comment changed. Review the current artifact and start a fresh review; the old decision is not replayed. |
| `trusted_context_changed` | Worktree executable policy, agent definitions or plugins no longer match the canonical snapshot. Restore them and start a fresh workflow; the run is cancelled. |
| `decision_precheck_failed` | No provider side effect occurred. Taskfeed rechecks the persisted decision/artifact before forwarding. |
| `decision_forward_ambiguous` | The provider may have admitted the decision. Capacity is retained; inspect the provider and do not replay automatically. |
| `workflow_rework_ambiguous` | Taskfeed retries the same persisted Flowgraph request ID and objective. Capacity remains reserved until admission is confirmed or rejected; the previous completed run is not used to resolve the replacement. |
| `execution_ambiguous` / `provider_error` | Restore provider access, then use recover or cancel. If a legacy native session was deleted and admission cannot be proven, use the explicit TUI orphan recovery confirmation. |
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
- **Queued issue waits on dependencies:** read `queueReason` in the TUI or status output. Verify each prerequisite is closed as completed (or explicitly closed non-code). When its Taskfeed job recorded an implementation pull request, that pull request must be freshly verified merged in the configured repository; when none was recorded, associated timeline pull requests must include a merged same-repository one. Merged incidental cross-references cannot override an unmerged recorded pull request. Correct any invalid `Depends on:` syntax. Taskfeed retries on the configured routine synchronization interval; the `/taskfeed-refresh` server command forces an immediate coordinated dependency re-read, while TUI `/taskfeed refresh` only requests a scheduler refresh.
- **No jobs:** automation disabled, config invalid, GitHub auth/permission failure, no ready label, or ready label applied by an unauthorized account.
