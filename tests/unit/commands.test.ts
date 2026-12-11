import { describe, expect, it } from "vitest"
import { SERVER_STATUS_COMMAND, TUI_COMMAND } from "../../src/commands.js"
import { createTaskfeedCommandHandler, type TaskfeedRpcClient, type TaskfeedTuiContext } from "../../src/tui/commands.js"

describe("command names", () => {
  it("keeps the server status command distinct from the interactive TUI command", () => {
    expect(TUI_COMMAND).toBe("taskfeed")
    expect(SERVER_STATUS_COMMAND).not.toBe(TUI_COMMAND)
  })
})

describe("Taskfeed slash commands", () => {
  it("opens the current project board with the bare command", async () => {
    const destinations: unknown[] = []
    const context = {
      ui: {
        dialog: {},
        router: { navigate: (destination: unknown) => destinations.push(destination) },
      },
    } as unknown as TaskfeedTuiContext
    const run = createTaskfeedCommandHandler(context, () => ({} as TaskfeedRpcClient), () => ({ directory: "/project" }), () => undefined)

    await run()

    expect(destinations).toEqual([{ type: "plugin", name: "taskfeed" }])
  })

  it("routes only the dashboard argument to the all-project page", async () => {
    const destinations: unknown[] = []
    const context = {
      ui: {
        dialog: {},
        router: { navigate: (destination: unknown) => destinations.push(destination) },
      },
    } as unknown as TaskfeedTuiContext
    const rpc = {} as TaskfeedRpcClient
    const run = createTaskfeedCommandHandler(context, () => rpc, () => ({ directory: "/project" }), () => undefined)

    await run("  DASHBOARD  ")
    expect(destinations).toEqual([{ type: "plugin", name: "taskfeed-dashboard" }])
  })


})
