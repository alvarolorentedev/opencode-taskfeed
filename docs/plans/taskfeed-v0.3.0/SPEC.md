# Taskfeed v0.3.0 implementation specification

## Project identity and response contracts

Add src/project-contract.ts with strict Zod schemas and inferred types. Import JobStatusSchema and TaskfeedSnapshotSchema from src/core/types.ts.

ProjectRef is a strict object: id is a nonempty string, maximum 1024 characters, no ASCII controls, and not the sentinel global. canonical is a nonempty absolute native directory, maximum 4096 characters, no controls or parent path segments. Its identity is exact OpenCode project id plus canonical checkout path.

ProjectInspection is strict and has:

- project: ProjectRef
- config: valid | missing | invalid | unknown
- repository: string | null
- automation: {enabled:boolean, paused:boolean} | null
- shouldActivate: boolean
- issue: checkout_unavailable | stale_project | moved_project | invalid_config | state_unavailable | null

AttentionJob is strict and has project, jobID, status, sessionID|null, workspaceDirectory|null, pullRequestURL|null, pullRequestNumber|null, blocker|null, updatedAt, and task {repository, issueNumber, issueURL, title}. Do not expose prompt/gate tokens, provider credentials or authorization evidence.

ProjectOverview is strict and has project, existing snapshot config, existing snapshot scheduler, counts for every JobStatus as nonnegative integers, and attention: AttentionJob[]. Initialize every known status count to zero before counting.

GlobalCapacity is strict and has positive limit plus nonnegative used and ambiguous counts. It is the existing CapacityManager snapshot, not a sum of project snapshots.

## RPC

Add to TaskfeedRpc:

- inspectProject: input ProjectRef, output ProjectInspection, declared unavailable error.
- getProjectOverview: empty input, output ProjectOverview, declared unavailable error.
- getGlobalCapacity: empty input, output GlobalCapacity, declared unavailable error.

inspectProject is callable on the current loaded Taskfeed location and checks a target identity using native worktree.list({projectID}). Require a row with exact directory and no strategy. Reject archived/missing ID, path mismatch, nonabsolute/parent path, symlink/redirection and inaccessible checkout. It loads config only from verified canonical checkout using existing bounded loadConfig/repository validation. Read runtime override through the existing projectKeyFor(id,canonical) storage key. Do not inspect or disclose other project storage.

getProjectOverview is canonical-only and uses a new strict service snapshot. Counts cover every status. Attention contains starting, running, awaiting_approval, blocked and paused only. Any store/capacity/config read failure is unavailable. Leave legacy getSnapshot behavior untouched.

getGlobalCapacity reads the same CapacityManager used by the running engine through shared server KV. Return its limit, used and ambiguous. Read failure is unavailable, not zero. Project snapshot globalLimit disagreement means the UI reports inconsistent configuration, never a sum or guessed global limit.

All inputs and outputs are Zod validated. Clients route project calls with {location:{directory: ref.canonical},signal}. Mutations route to that same exact canonical and reuse current operations. Worktree observer still rejects all controls. The server verifies project identity again.

## Lifecycle and startup activation

Modules:

- src/runtime/project-catalog.ts is the server adapter for native identity, config and existing runtime state.
- src/client/projects.ts enumerates OpenCode registry rows and calls inspect RPC with bounded concurrency.
- src/client/activation.ts owns client census, location.get, connection coalescing, timeouts and disposal.
- src/project-contract.ts contains portable types only. It imports no Node/OpenCode plugin/Git/GitHub/Flowgraph/TUI module.

On TUI setup and Desktop main setup, enumerate client.project.list({archived:true}) once per server.connected event. For each non-archived project, call worktree.list({projectID}) and select only the no-strategy canonical row. Exclude linked worktrees. Dedupe {id,canonical}. Max four worktree/inspect/activation operations concurrently. Preserve archived rows for display but never inspect or activate them.

Call inspectProject via an already loaded canonical anchor. Valid disabled empty projects are listed but not activated. For shouldActivate=true call client.location.get({location:{directory:canonical},signal}, with 12-second timeout; verify returned project id, canonical, and directory. Wait for active taskfeed plugin through plugin.list every 250ms for at most 5 seconds when cold. No session endpoint is called. Stop on cleanup with AbortController. One location error only marks that row unavailable. No recurring census timer; retry on reconnect or explicit dashboard refresh.

Effective enabled is settings.enabledOverride ?? config.scheduler.enabled. Reconcile-only eligibility when disabled requires one or more existing reservations, pending controls, jobs in starting/running/paused/awaiting_approval, or blocked jobs with executionRef/pendingDecision. queued/discovered alone does not qualify.

Use existing project store keys. Add ProjectStore.hasRecoverableState() using the existing jobs and control reads. Keep the existing per-project key derivation. Add one identity pin under the Taskfeed plugin KV namespace, keyed by a stable hash of native project ID and containing only {projectID, canonical}. This is a path continuity guard, not a project registry: it is not enumerable and never drives discovery or enablement. The existing projectKeyFor(id,canonical) cannot identify an older path after a move, so the pin is required to fail closed rather than silently create a new state bucket. Do not migrate state when a pin differs. Projects with no Taskfeed config and no prior pin are listed as missing config without creating a pin. Load `.taskfeed.yaml` from the canonical checkout, with a symlink-safe `.taskfeed/config.yaml` legacy fallback.

Register RPC before TaskfeedService.start(). Enabled canonical services acquire the existing fenced lease and use normal tick. Disabled recovery-only services reconcile but do not discover/dispatch. Worktree services remain observers. Stop is idempotent and clears interval and delayed initial timeout before lease release. Do not change token/generation fences, deterministic prompt IDs or existing ambiguity/capacity behavior. Serialize setAutomation(false) with scheduler tick/admission so acknowledged disable prevents later dispatch admission.

## Shared aggregation/view model

Add src/client/overview.ts and src/ui/view-model.ts. Queue count is discovered+queued; running is starting+running; review is awaiting_approval; intervention is blocked+paused. Attention group ordering is blocked, paused, review, running; each group sorts updatedAt descending, then project id and jobID ascending. Unavailable projects have unknown counts, not zero. Request capacity once per current server batch. Reload project summaries only on their changed event, reconnect or explicit refresh; batch dirty project refreshes by 250ms and abort/suppress late requests. No polling and no GitHub request.

## TUI

Keep /taskfeed as current project page and every existing operation. Exact trimmed lowercase argument dashboard navigates to separate plugin route taskfeed-dashboard. Other slash command strings go to current handler unchanged. Add src/tui/dashboard.tsx. It displays configured/available projects, repository, enabled/paused/owner, counts, capacity, attention and job details. Selecting project opens existing project page with a registry-validated ProjectRef.

Add src/client/dashboard.ts as the shared non-polling catalog/overview controller, and src/client/session-target.ts. Verify job.workspaceDirectory or ref.canonical through location.get; call the pinned session.get({sessionID}) interface (it has no location request option); require returned projectID and native session location directory to match exactly. If verified, TUI navigates via ctx.ui.router.navigate({type:\"session\",sessionID}). Otherwise do not navigate; display issue/PR URL and the mismatch/missing-session reason. Use OpenTUI's native `a` element only for URLs accepted by src/ui/links.ts as HTTPS github.com issue/PR links. Preserve current action controls and confirmation messages. Replace existing 3-second refresh loop with changed/server.connected event refresh and cleanup.

## Desktop

Add src/gui.tsx and src/gui/dashboard.tsx using @opencode/plugin/gui native API and Solid. Build ./gui-experimental CommonJS with gui() from @opencode/plugin/gui/vite, following sibling Flowgraph's vite.gui.config.ts and package export. Keep current server/tui/rpc/core exports. main(ctx) restores locations per live server on server.connected; use new ctx.server ref/client after reconnect, AbortController, cleanup, no periodic census. Register native Taskfeed Dashboard Command globally and Taskfeed Project for current session. Open ctx.dialogs.open with ctx.ui.Dialog. Dashboard drills to project view and back within dialog. Capture server/project at open.

The GUI mirrors TUI summary/detail and calls the same RPC operations. Preserve confirmation semantics, including ambiguous override, reset dry run and destructive actions. It must not mutate job state itself. For job session, validate through shared resolver then ctx.tabs.open({server:server.id,id:sessionID},{focus:true}) and close dialog. Open external links only when URL is HTTPS on github.com. No embedded web app.

## Error behavior

- Registry failure keeps UI usable and gives catalog-level unavailable with explicit retry.
- Individual project failure is isolated, project stays visible with reason and unknown counts.
- Config invalid/missing is displayed; does not abort census.
- Timeout/stale generation marks only that project unavailable; ignore late completion.
- Capacity failure is unknown, never 0/limit.
- Capacity limit disagreement displays configuration inconsistency.
- Moved project does not migrate state.
- Session identity mismatch prevents navigation.
- Action failure reloads from owner and displays RPC error; no synthesized transition.

## Preserve and do not duplicate

OpenCode owns projects, agents, models, sessions, permissions and lifecycle. Taskfeed owns discovery/scheduling/execution state/external synchronization. GitHub owns requirements/decisions. User owns merge approval. Flowgraph remains optional. Reuse existing ProjectStore, Engine, CapacityManager, RPC control methods and TUI behavior. Do not add registry, scheduler, agent/model config, approval engine, recovery ledger, daemon, web UI, database, broker, analytics or cross-server policy.
