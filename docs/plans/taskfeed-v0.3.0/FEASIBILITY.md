# Taskfeed v0.3.0 feasibility assessment

## Baseline

The inspected Taskfeed baseline is v0.2.0. Server entry is src/index.ts. Each loaded location creates one TaskfeedService in src/runtime/service.ts, registers TaskfeedRpc, then starts the service. Canonical locations own the scheduler lease. Worktrees are observers. TaskfeedEngine already reconciles existing jobs while disabled and only discovers or dispatches when effective automation is enabled and unpaused. Effective automation is settings.enabledOverride ?? config.scheduler.enabled.

Project jobs, settings, capacity and recovery already use OpenCode plugin KV storage and Taskfeed ProjectStore keys. CapacityManager is shared at the server boundary. The TUI page is src/tui.tsx; slash command actions are in src/tui/commands.tsx. Existing RPC controls and confirmations are the source of truth for mutations. Legacy getSnapshot degrades some read failures to an empty snapshot, so new aggregate reads must be strict.

Package version is 0.2.0. @opencode/client, @opencode/plugin and @opencode/theme are pinned at 2.3.2. The installed OpenCode executable is 2.4.3. The inspected 2.3.2 plugin package already exports gui and gui/vite, so no dependency bump is required for the native experimental Desktop extension.

## Verified OpenCode source and behavior

Source snapshots: OpenCode 2.4.3 commit 4e517ca4987fd57daffef1b47dd16c31c165b114 at /tmp/taskfeed-v030-opencode.nKZaG6; OpenCode 2.3.2 commit c0ad18b402eb2827fc1ee71c171b1177b3fc02d1 at /tmp/taskfeed-v030-opencode-base.s42gWv.

| Capability | Verified source/interface | Behavior and limitation |
|---|---|---|
| Plugin startup | packages/plugin/src/promise/plugin.ts: Plugin.define({id, setup(ctx)}); packages/cli/src/services/plugin-startup.ts; packages/cli-rs/crates/plugin/src/pipe/compat/v2.ts | Setup is location-scoped after that location loads. No server-global plugin hook and no ctx.project API. |
| Project registry | packages/client/src/promise/generated/client.ts and types.ts: project.list({archived?}); worktree.list({projectID}) | Server registry is durable. Canonical is the worktree row with no strategy. Ignore linked worktree rows for project scheduling. |
| Location activation | generated client API location.get({location:{directory}}); CLI opencode api location.get | Loads the location and plugins without creating a session or making an LLM request. One bad location returns its own error. |
| Idle eviction | packages/core/src/location-services.ts, location-activity.ts, location-lifecycle.ts | Default idle timeout is 60 minutes. Supported global setting is experimental.location_idle_timeout: false. There is no public plugin pin/lease. Do not write OpenCode config, patch internals or make dummy sessions. |
| Cross-location RPC | packages/plugin/src/promise/rpc.ts and generated client | Client RPC accepts method(input, {location:{directory}, signal}). A server RPC registration remains scoped to its loaded location. Use exact canonical directories from native APIs and re-check identity server-side. |
| Plugin storage | packages/core/src/plugin/host.ts | ctx.storage is plugin-namespaced server KV shared by plugin locations; Taskfeed additionally scopes its keys by project key. |
| TUI startup/navigation | packages/plugin/src/tui/context.ts; packages/client/src/promise/generated/client.ts; CLI TUI | TUI plugin setup can use native client APIs. data.on(\"server.connected\") signals startup/reconnect. Slash command args arrive as a string. router.navigate({type:\"session\",sessionID}) is supported. |
| Desktop extension | packages/plugin/src/gui/plugin.ts, context.ts, host-apis.ts, vite.ts; packages/desktop/src/main/plugin/host.ts and module.ts | Native experimental ./gui-experimental bundle. gui() from @opencode/plugin/gui/vite emits CommonJS. Command, dialogs, ctx.tabs.open({server,id},{focus:true}) and ctx.system.openExternal are supported. Desktop window rendering was not tested. |
| Sessions/worktrees | packages/protocol/src/groups/{project,location,rpc}.ts and client session API | worktree.list distinguishes canonical/linked worktree. session.get returns projectID and directory for session identity checks. |

Real source/runtime fixtures against 2.4.3 confirmed project registration without opening a session; location.get activates plugins without a prompt/session; a missing path fails independently; canonical and Git worktree rows are distinct; default idle eviction and supported idle_timeout=false behavior; TUI slash routing and navigation to a different project/worktree session; and a 200 response from /api/plugin/gui. Real Desktop window interaction remains a manual check and is not claimed.

## Flowgraph pattern

Sibling ../opencode-flowgraph at 6c64abcc0014a0a235ed0328585a704584ec3431 ships src/gui.tsx, src/ui/runs.ts, vite.gui.config.ts and ./gui-experimental. It uses Plugin.define, native Command, usePlugin, public clients, location-scoped RPC, ctx.dialogs.open, ctx.ui.Dialog, and ctx.tabs.open. Its catalog helper uses project.list/worktree.list, bounds and isolates location requests. Reuse those native integration patterns. Do not import Flowgraph behavior or state.

## Locked decisions

1. TUI and Desktop clients restore eligible locations at initial connection and server.connected. A headless server with no native client cannot auto-activate because the supported server-global startup hook does not exist. This is an upstream blocker.
2. OpenCode project registry is the only project registry. Census runs on client connection and explicit dashboard refresh, not on a timer. Taskfeed keeps one non-enumerable identity pin per previously configured native project ID, recording only its last verified canonical path. This is necessary because existing Taskfeed state keys hash both ID and canonical path and cannot otherwise detect a moved project. The pin never lists projects, stores enablement or activates locations.
3. Effective enabled state is persisted enabledOverride first, YAML second. Empty disabled projects do not cold-activate. Disabled projects with recoverable durable execution/control state may activate only to reconcile.
4. Only canonical checkout is project/scheduler owner. Do not activate linked worktrees in startup census.
5. Reuse ProjectStore, TaskfeedEngine, scheduler lease, existing shared CapacityManager and control RPCs. Global dashboard projects existing state; it does not introduce another ledger.
6. Scope is one OpenCode server. A project identity is exact {id, canonical}. Location-scoped RPC receives the native canonical directory and server revalidates it.
7. Closing a page/dialog does not change automation. Normal OpenCode eviction runs normal cleanup. For unattended long-lived service monitoring, document experimental.location_idle_timeout=false.
8. No model invocation, dummy session, GitHub census, daemon, database, broker, web UI, scheduler or Flowgraph dependency.
9. Keep old getSnapshot behavior. New overview/capacity reads fail as unavailable rather than showing fabricated zero state.
10. Frontends own presentation and call existing management RPCs; they do not implement job transitions, approvals, scheduling or recovery.

## Smallest upstream blocker

OpenCode has no public global plugin startup hook and no per-location idle pin. Supported clients can activate registered enabled locations when they connect, and users can disable idle eviction through OpenCode's supported setting. Autonomous activation for a bare server with no client needs an upstream public server lifecycle hook receiving the project registry and supporting location activation. Do not implement an alternative daemon or patch.

## Exclusions

No enumerable Taskfeed project registry, server, daemon, database, broker, web dashboard, scheduler, cross-server aggregation, global priority policy, analytics/history product, global settings writes, custom agents/models/prompts, auto-approval, Taskfeed-owned SDLC, Flowgraph dependency, GitHub reads for global aggregation, publish, push, merge, deploy or infrastructure changes. The path pin is only a move guard and does not replace OpenCode registry discovery.

## Baseline checks

Before v0.3 work, bun run check passed with 166 passed and 10 skipped. OPENCODE_BIN="$(command -v opencode)" bun run test:real:native passed 3 tests; test:real:flowgraph passed 3. These are baseline only, not v0.3 acceptance. No real GitHub test ran. Runtime research used temporary repositories and a mock provider.
