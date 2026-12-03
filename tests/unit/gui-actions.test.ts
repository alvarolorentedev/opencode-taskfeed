import { beforeEach, describe, expect, it, vi } from "vitest"
import { TaskfeedDesktopActions } from "../../src/gui/actions.js"
import type { TaskfeedRpcClient } from "../../src/client/projects.js"
import type { JobView, TaskfeedSnapshot } from "../../src/core/types.js"

const snapshot = { jobs: [] } as unknown as TaskfeedSnapshot
const job = {
  jobID: "job-1",
  status: "blocked",
  attempts: 2,
  task: { issueNumber: 41, repository: "owner/repo" },
  sessionID: "ses-1",
  runID: null,
  workspaceDirectory: "/tmp/repo/.worktrees/job-1",
  branch: "taskfeed/41",
  capacity: { state: "ambiguous", generation: 3 },
} as unknown as JobView

describe("Taskfeed Desktop actions", () => {
  const calls: Array<{ name: string; input: unknown; options: unknown }> = []
  const rpc = {
    dispatch: vi.fn(async (input, options) => {
      calls.push({ name: "dispatch", input, options })
      return snapshot
    }),
    reEnqueue: vi.fn(async (input, options) => {
      calls.push({ name: "reEnqueue", input, options })
      return snapshot
    }),
    cancel: vi.fn(async (input, options) => {
      calls.push({ name: "cancel", input, options })
      return snapshot
    }),
    deleteJob: vi.fn(async (input, options) => {
      calls.push({ name: "deleteJob", input, options })
      return snapshot
    }),
    reset: vi.fn(async (input, options) => {
      calls.push({ name: "reset", input, options })
      return {
        projectKey: "project-a",
        dryRun: input.dryRun,
        executed: false,
        automationEnabled: false,
        blocked: [],
        jobs: [],
        indexes: [],
        controls: [],
        tombstones: [],
        capacity: [],
        settings: false,
        warnings: [],
      }
    }),
    getSnapshot: vi.fn(async () => snapshot),
  } as unknown as TaskfeedRpcClient
  const confirm = vi.fn<(...args: never[]) => Promise<boolean>>()
  const toast = vi.fn()
  const alert = vi.fn(async () => undefined)
  const prompt = vi.fn(async (): Promise<string | undefined> => undefined)
  const select = vi.fn(async () => undefined)
  let actions: TaskfeedDesktopActions

  beforeEach(() => {
    calls.length = 0
    vi.clearAllMocks()
    confirm.mockResolvedValue(true)
    actions = new TaskfeedDesktopActions({
      rpc: () => rpc,
      directory: "/repos/project-a",
      ui: { confirm: confirm as never, alert, prompt, select, toast },
      onSnapshot: () => undefined,
    })
  })

  it("routes project mutations through the exact canonical location", async () => {
    await actions.dispatch(job)
    expect(calls).toEqual([{
      name: "dispatch",
      input: { jobID: "job-1" },
      options: { location: { directory: "/repos/project-a" } },
    }])
  })

  it("shows the message from a plain RPC error when re-enqueue fails", async () => {
    prompt.mockResolvedValue("11")
    vi.mocked(rpc.reEnqueue).mockRejectedValueOnce({
      type: "unavailable",
      message: "Issue #11 cannot be re-enqueued",
      data: {},
    })

    await actions.enqueue()

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Re-enqueue #11",
      description: "Issue #11 cannot be re-enqueued",
      variant: "error",
    }))
  })

  it("keeps ordinary Error messages readable when re-enqueue fails", async () => {
    prompt.mockResolvedValue("11")
    vi.mocked(rpc.reEnqueue).mockRejectedValueOnce(new Error("location unavailable"))

    await actions.enqueue()

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Re-enqueue #11",
      description: "location unavailable",
      variant: "error",
    }))
  })

  it("does not cancel when the user declines the confirmation", async () => {
    confirm.mockResolvedValue(false)
    await actions.cancel(job)
    expect(rpc.cancel).not.toHaveBeenCalled()
  })

  it("requires a separate override confirmation before deleting ambiguous execution", async () => {
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await actions.deleteJob(job)
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(rpc.deleteJob).not.toHaveBeenCalled()
  })

  it("keeps reset at dry run when confirmation is declined", async () => {
    confirm.mockResolvedValue(false)
    await actions.reset()
    expect(rpc.reset).toHaveBeenCalledTimes(1)
    expect(rpc.reset).toHaveBeenCalledWith({ dryRun: true }, { location: { directory: "/repos/project-a" } })
  })

  it("reports a successful reset when the follow-up snapshot read fails", async () => {
    vi.mocked(rpc.reset).mockResolvedValueOnce({
      projectKey: "project-a", dryRun: true, executed: false, automationEnabled: false,
      blocked: [], jobs: [], indexes: [], controls: [], tombstones: [], capacity: [], settings: false, warnings: [],
    }).mockResolvedValueOnce({
      projectKey: "project-a", dryRun: false, executed: true, automationEnabled: false,
      blocked: [], jobs: [], indexes: [], controls: [], tombstones: [], capacity: [], settings: false, warnings: [],
    })
    vi.mocked(rpc.getSnapshot).mockRejectedValueOnce(new Error("location unavailable"))

    await actions.reset()

    expect(rpc.reset).toHaveBeenCalledTimes(2)
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Taskfeed reset succeeded",
      description: expect.stringContaining("location unavailable"),
    }))
  })
})
