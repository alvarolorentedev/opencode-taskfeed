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

  it("maps legacy on/off to pause/resume and never writes an enable override", async () => {
    const context = {
      ui: {
        dialog: {},
        router: { navigate: () => undefined },
      },
    } as unknown as TaskfeedTuiContext
    const calls: unknown[] = []
    const toasts: string[] = []
    const rpc = {
      setPaused: async (input: { paused: boolean }) => {
        calls.push(input)
        return { scheduler: { enabled: false, paused: input.paused } }
      },
    } as unknown as TaskfeedRpcClient
    const run = createTaskfeedCommandHandler(context, () => rpc, () => ({ directory: "/project" }), (message) => toasts.push(message))

    await run("off")
    await run("on")
    await run("pause")
    await run("resume")

    expect(calls).toEqual([{ paused: true }, { paused: false }, { paused: true }, { paused: false }])
    expect(toasts.every((message) => message === "Scheduling is disabled by scheduler.enabled in .taskfeed.yaml")).toBe(true)
  })

  it("maps legacy on/off to pause/resume without an enable override", async () => {
    const calls: Array<{ paused: boolean }> = []
    const toasts: Array<{ message: string; variant?: string }> = []
    const rpc = {
      setPaused: async (input: { paused: boolean }) => {
        calls.push(input)
        return { scheduler: { enabled: true, paused: input.paused } }
      },
    } as unknown as TaskfeedRpcClient
    const context = {
      ui: { dialog: {}, router: { navigate: () => undefined } },
    } as unknown as TaskfeedTuiContext
    const run = createTaskfeedCommandHandler(context, () => rpc, () => ({ directory: "/project" }),
      (message, variant) => toasts.push({ message, variant }))

    for (const command of ["off", "on", "pause", "resume"]) await run(command)

    expect(calls).toEqual([{ paused: true }, { paused: false }, { paused: true }, { paused: false }])
    expect(toasts.every((item) => item.variant === "success")).toBe(true)
  })

  it("warns when scheduling stays disabled by configuration", async () => {
    const toasts: Array<{ message: string; variant?: string }> = []
    const rpc = {
      setPaused: async () => ({ scheduler: { enabled: false, paused: false } }),
    } as unknown as TaskfeedRpcClient
    const context = {
      ui: { dialog: {}, router: { navigate: () => undefined } },
    } as unknown as TaskfeedTuiContext
    const run = createTaskfeedCommandHandler(context, () => rpc, () => ({ directory: "/project" }),
      (message, variant) => toasts.push({ message, variant }))

    await run("on")

    expect(toasts).toEqual([{
      message: "Scheduling is disabled by scheduler.enabled in .taskfeed.yaml",
      variant: "warning",
    }])
  })

})
