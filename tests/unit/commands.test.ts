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

  it("keeps reset in preview when the dry run reports a blocker", async () => {
    const resetCalls: boolean[] = []
    const alerts: string[] = []
    let confirmations = 0
    const context = {
      ui: {
        dialog: {
          alert: async ({ title }: { title: string }) => void alerts.push(title),
          confirm: async () => {
            confirmations++
            return true
          },
        },
        router: { navigate: () => undefined },
      },
    } as unknown as TaskfeedTuiContext
    const rpc = {
      reset: async ({ dryRun }: { dryRun: boolean }) => {
        resetCalls.push(dryRun)
        return {
          projectKey: "project",
          dryRun,
          executed: false,
          automationEnabled: false,
          blocked: ["execution is still active"],
          jobs: [],
          controls: [],
          indexes: [],
          tombstones: [],
          capacity: [],
          settings: false,
          warnings: [],
        }
      },
    } as unknown as TaskfeedRpcClient

    const run = createTaskfeedCommandHandler(context, () => rpc, () => ({ directory: "/project" }), () => undefined)
    await run("reset")

    expect(resetCalls).toEqual([true])
    expect(alerts).toEqual(["Taskfeed reset is blocked"])
    expect(confirmations).toBe(0)
  })

  it("requires the administrative confirmation before deleting an ambiguous job", async () => {
    const finding = {
      kind: "job",
      id: "job-1",
      jobID: "job-1",
      title: "Blocked job",
      detail: "Execution inactivity is ambiguous",
      active: false,
      requiresOverride: true,
      capacity: null,
    } as const
    let selectionCalls = 0
    let confirmationCalls = 0
    let deleteCalls = 0
    const context = {
      ui: {
        dialog: {
          select: async () => {
            selectionCalls++
            return finding
          },
          confirm: async () => ++confirmationCalls === 1,
          alert: async () => undefined,
        },
        router: { navigate: () => undefined },
      },
    } as unknown as TaskfeedTuiContext
    const rpc = {
      maintenance: async () => ({ projectKey: "project", checkedAt: 1, findings: [finding], warnings: [] }),
      deleteJob: async () => {
        deleteCalls++
        return {}
      },
    } as unknown as TaskfeedRpcClient

    const run = createTaskfeedCommandHandler(context, () => rpc, () => ({ directory: "/project" }), () => undefined)
    await run("maintenance")

    expect(selectionCalls).toBe(1)
    expect(confirmationCalls).toBe(2)
    expect(deleteCalls).toBe(0)
  })
})
