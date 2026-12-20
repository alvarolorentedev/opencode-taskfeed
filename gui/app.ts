import plugin from "@opencode/plugin"
import type { HostTransport } from "./host.js"
import { TaskfeedActivationController } from "./discovery.js"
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
  const Console = ctx.GetService("Console")
  const transport = transportOf(ctx)
  const controllers = new Map<string, { controller: TaskfeedActivationController; state: string }>()
  let disposed = false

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
        continue
      }
      const existing = controllers.get(server.key)
      const ready = restoreServer(server.key, server.state)
      if (!existing || existing.state !== "ready" || forceRestoreKey === server.key) {
        void ready.restore()
      }
    }
    for (const key of [...controllers.keys()]) {
      if (!present.has(key)) disposeController(key)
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
  })

  // Start once for every server already listed and ready.
  sync()
})
