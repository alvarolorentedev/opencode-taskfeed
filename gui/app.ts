import plugin from "@opencode/plugin"
import type { HostTransport } from "./host.js"
import { TaskfeedActivationController, defaultLocation } from "./discovery.js"
import { TaskfeedDashboardController } from "./dashboard.js"
import { AttentionNotifier } from "./supervision.js"
import { errorMessage } from "./validate.js"

function transportOf(ctx: AppContext): HostTransport {
  const Server = ctx.GetService("Server")
  return {
    request: (method, path, body, options) => Server.RequestAsync(method, path, body, options),
    rpc: (rpcId, method, input, options) => Server.RpcAsync(rpcId, method, input, options),
  }
}

export default plugin.defineApp((ctx) => {
  const Servers = ctx.GetService("Servers")
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Notifications = ctx.GetService("Notifications")
  const System = ctx.GetService("System")
  const Sessions = ctx.GetService("Sessions")
  const Console = ctx.GetService("Console")
  const transport = transportOf(ctx)
  const controllers = new Map<string, { controller: TaskfeedActivationController; state: string }>()
  const watchers = new Map<string, {
    controller: TaskfeedDashboardController
    timer: ReturnType<typeof setInterval>
    debounce?: ReturnType<typeof setTimeout>
    disconnect?: () => void
  }>()
  const watchGenerations = new Map<string, number>()
  const watchedSessions = new Map<string, Set<string>>()
  let disposed = false

  function syncSessionMarkers(key: string, badges: ReadonlyMap<string, string>) {
    const previous = watchedSessions.get(key) ?? new Set<string>()
    for (const sessionId of previous) {
      if (!badges.has(sessionId)) Sessions.SetOwner(sessionId, undefined)
    }
    for (const [sessionId, badge] of badges) Sessions.SetOwner(sessionId, { badge })
    watchedSessions.set(key, new Set(badges.keys()))
  }

  function stopWatcher(key: string) {
    watchGenerations.set(key, (watchGenerations.get(key) ?? 0) + 1)
    const watcher = watchers.get(key)
    if (!watcher) return
    clearInterval(watcher.timer)
    if (watcher.debounce) clearTimeout(watcher.debounce)
    watcher.disconnect?.()
    watcher.controller.dispose()
    watchers.delete(key)
    const previous = watchedSessions.get(key)
    for (const sessionId of previous ?? []) Sessions.SetOwner(sessionId, undefined)
    watchedSessions.delete(key)
  }

  function startWatcher(key: string) {
    stopWatcher(key)
    const generation = watchGenerations.get(key) ?? 0
    void defaultLocation({ transport, server: key }).then((location) => {
      if (disposed || generation !== watchGenerations.get(key) || watchers.has(key)) return
      const notifier = new AttentionNotifier()
      const controller = new TaskfeedDashboardController({
        transport,
        server: key,
        anchorDirectory: () => location.directory,
        onState: (state) => {
          if (disposed || state.loading || state.error) return
          const badges = new Map<string, string>()
          for (const job of state.model.jobs) {
            if (!job.job.sessionID) continue
            const label = job.status === "blocked" || job.status === "failed"
              ? "Taskfeed · needs attention"
              : job.status === "awaiting_approval"
                ? "Taskfeed · review"
                : job.status === "starting" || job.status === "running" || job.status === "publishing"
                  ? "Taskfeed · working"
                  : null
            if (label && (!badges.get(job.job.sessionID)?.includes("attention") || label.includes("attention"))) {
              badges.set(job.job.sessionID, label)
            }
          }
          syncSessionMarkers(key, badges)
          for (const notification of notifier.observe(state.model.conditions, key)) {
            const condition = notification.condition
            Notifications.Notify({
              id: notification.id,
              title: notification.title,
              body: notification.body,
              ...(condition.sessionID ? { sessionId: condition.sessionID, server: key } : {}),
              variant: "default",
              sound: false,
              ...(condition.pullRequestURL
                ? { onClick: () => System.OpenExternal(condition.pullRequestURL!) }
                : {}),
            })
          }
        },
      })
      const entry: {
        controller: TaskfeedDashboardController
        timer: ReturnType<typeof setInterval>
        debounce?: ReturnType<typeof setTimeout>
        disconnect?: () => void
      } = { controller, timer: setInterval(() => void controller.refresh(), 60_000) }
      try {
        const signal = Server.OnEvent("rpc.taskfeed.changed", { server: key })
        entry.disconnect = signal.Connect(() => {
          if (entry.debounce) clearTimeout(entry.debounce)
          entry.debounce = setTimeout(() => void controller.refresh(), 250)
        }).Disconnect
      } catch {
        // Polling remains the fallback on reduced hosts without server events.
      }
      watchers.set(key, entry)
      controller.start()
    }).catch(() => {})
  }

  function disposeController(key: string) {
    const existing = controllers.get(key)
    if (!existing) return
    existing.controller.dispose()
    controllers.delete(key)
  }

  function restoreServer(key: string, state: string) {
    const existing = controllers.get(key)
    if (existing) {
      existing.state = state
      return existing.controller
    }
    const controller = new TaskfeedActivationController({
      transport,
      server: key,
      currentDirectory: () => undefined,
      onResult: (rows) => {
        if (disposed) return
        const failed = rows.filter((row) => row.inspection?.shouldActivate && !row.active).length
        if (failed > 0) {
          Toast.Show({
            title: "Taskfeed activation incomplete",
            description: `${failed} enabled or recoverable project(s) could not be confirmed. Open the Taskfeed Dashboard to inspect them.`,
            variant: "error",
          })
        }
      },
      onError: () => {
        if (disposed) return
        Toast.Show({
          title: "Taskfeed project restore failed",
          description: "OpenCode could not read registered projects. Reconnect and retry from the Taskfeed Dashboard.",
          variant: "error",
        })
      },
    })
    controllers.set(key, { controller, state })
    return controller
  }

  function sync(forceRestoreKey?: string) {
    if (disposed) return
    const list = Servers.List()
    const present = new Set<string>()
    for (const server of list) {
      if (!server || typeof server.key !== "string" || server.key.length === 0) continue
      present.add(server.key)
      if (server.state !== "ready") {
        disposeController(server.key)
        stopWatcher(server.key)
        continue
      }
      const existing = controllers.get(server.key)
      const ready = restoreServer(server.key, server.state)
      if (!existing || existing.state !== "ready" || forceRestoreKey === server.key) {
        void ready.restore()
        startWatcher(server.key)
      }
    }
    for (const key of [...controllers.keys()]) {
      if (!present.has(key)) disposeController(key)
    }
    for (const key of [...watchers.keys()]) {
      if (!present.has(key)) stopWatcher(key)
    }
  }

  try {
    Servers.Changed.Connect(() => sync())
    Server.Connected.Connect((connected) => {
      if (!connected) return
      const key = Servers.Current() ?? "local"
      const existing = controllers.get(key)
      if (existing) {
        existing.state = "ready"
        void existing.controller.restore()
      } else {
        sync(key)
      }
    })
  } catch (error) {
    Console.Error(`Taskfeed activation setup failed: ${errorMessage(error)}`)
  }

  ctx.Disposing.Connect(() => {
    disposed = true
    for (const key of [...controllers.keys()]) disposeController(key)
    for (const key of [...watchers.keys()]) stopWatcher(key)
  })

  // Start once for every server already listed and ready.
  sync()
})
