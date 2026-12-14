import { beforeEach, describe, expect, it, vi } from "vitest"
import { TaskfeedDesktopActions } from "../../src/gui/actions.js"
import { createAggregateJobActions } from "../../src/gui/project-actions.js"
import type { TaskfeedRpcClient } from "../../src/client/projects.js"
import type { JobView, OrphanAssessmentView, TaskfeedOperation, TaskfeedSnapshot } from "../../src/ui/contracts.js"

const snapshot = { jobs: [] } as unknown as TaskfeedSnapshot
const job = {
  jobID: "job-1",
  revision: 7,
  status: "blocked",
  attempts: 2,
  canRecoverOrphan: true,
  canDelete: true,
  task: { issueNumber: 41, repository: "owner/repo" },
  sessionID: "ses-1",
  runID: null,
  workspaceDirectory: "/tmp/repo/.worktrees/job-1",
  branch: "taskfeed/41",
  capacity: { state: "ambiguous", generation: 3 },
} as unknown as JobView

const operation = (outcome: TaskfeedOperation["outcome"], message: string): TaskfeedOperation => ({
  outcome, message, snapshot,
})

describe("Taskfeed Desktop actions", () => {
  const calls: Array<{ name: string; input: unknown; options: unknown }> = []
  const rpc = {
    retry: vi.fn(async (input, options) => {
      calls.push({ name: "retry", input, options })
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
    archiveJob: vi.fn(async (input, options) => {
      calls.push({ name: "archiveJob", input, options })
      return operation("succeeded", "archived")
    }),
    deleteJob: vi.fn(async (input, options) => {
      calls.push({ name: "deleteJob", input, options })
      return operation("succeeded", "deleted")
    }),
    assessOrphan: vi.fn(async (input, options) => {
      calls.push({ name: "assessOrphan", input, options })
      return {
        jobID: "job-1", revision: 7, outcome: "inactive", message: "session not found",
        evidence: "getSession not found",
      } satisfies OrphanAssessmentView
    }),
    recoverOrphan: vi.fn(async (input, options) => {
      calls.push({ name: "recoverOrphan", input, options })
      return operation("succeeded", "retired")
    }),
    refresh: vi.fn(async (input, options) => {
      calls.push({ name: "refresh", input, options })
      return snapshot
    }),
    reset: vi.fn(async () => { throw new Error("not used") }),
    getSnapshot: vi.fn(async () => snapshot),
  } as unknown as TaskfeedRpcClient
  const confirm = vi.fn<(...args: never[]) => Promise<boolean>>()
  const toast = vi.fn()
  const alert = vi.fn(async () => undefined)
  const prompt = vi.fn(async (): Promise<string | undefined> => undefined)
  const select = vi.fn(async () => undefined)
  const onSnapshot = vi.fn()
  let actions: TaskfeedDesktopActions

  beforeEach(() => {
    calls.length = 0
    vi.clearAllMocks()
    confirm.mockResolvedValue(true)
    vi.mocked(rpc.assessOrphan).mockResolvedValue({
      jobID: "job-1", revision: 7, outcome: "inactive", message: "session not found",
      evidence: "getSession not found",
    })
    vi.mocked(rpc.recoverOrphan).mockResolvedValue(operation("succeeded", "retired"))
    vi.mocked(rpc.deleteJob).mockResolvedValue(operation("succeeded", "deleted"))
    vi.mocked(rpc.archiveJob).mockResolvedValue(operation("succeeded", "archived"))
    actions = new TaskfeedDesktopActions({
      rpc: () => rpc,
      directory: "/repos/project-a",
      ui: { confirm: confirm as never, alert, prompt, select, toast },
      onSnapshot,
      scopeCurrent: () => true,
    })
  })

  it("routes retries through the exact canonical location", async () => {
    await actions.retry(job)
    expect(calls).toEqual([{
      name: "retry",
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

  it("recovers a confirmed inactive orphan after confirmation and refreshes the snapshot", async () => {
    await actions.recoverOrphan(job)
    expect(rpc.assessOrphan).toHaveBeenCalledWith({ jobID: "job-1" }, { location: { directory: "/repos/project-a" } })
    expect(rpc.recoverOrphan).toHaveBeenCalledWith(
      { jobID: "job-1", expectedRevision: 7, mode: "confirm" },
      { location: { directory: "/repos/project-a" } },
    )
    expect(onSnapshot).toHaveBeenCalledWith(snapshot)
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Recover orphan", variant: "success" }))
  })

  it("requires an attestation reason and duplicate-execution confirmation for unproven absence", async () => {
    vi.mocked(rpc.assessOrphan).mockResolvedValue({
      jobID: "job-1", revision: 7, outcome: "attestation_required", message: "0-run inventory",
      evidence: "checked 0 sessions", warning: "Duplicate execution risk warning",
    })
    prompt.mockResolvedValue("operator verified host stopped")
    await actions.recoverOrphan(job)
    expect(rpc.assessOrphan).toHaveBeenCalledOnce()
    expect(rpc.recoverOrphan).toHaveBeenCalledWith(
      { jobID: "job-1", expectedRevision: 7, mode: "attest", reason: "operator verified host stopped" },
      { location: { directory: "/repos/project-a" } },
    )
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: "Confirm duplicate-execution warning",
      description: expect.stringContaining("Duplicate execution risk warning"),
    }))
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining("operator verified host stopped"),
    }))
  })

  it("refuses attestation without a reason and refreshes after assessment refusal", async () => {
    vi.mocked(rpc.assessOrphan).mockResolvedValueOnce({
      jobID: "job-1", revision: 7, outcome: "attestation_required", message: "0-run inventory",
      evidence: "checked 0 sessions", warning: "Duplicate execution risk warning",
    })
    prompt.mockResolvedValue("  ")
    await actions.recoverOrphan(job)
    expect(rpc.recoverOrphan).not.toHaveBeenCalled()
    expect(rpc.refresh).toHaveBeenCalledOnce()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }))

    vi.clearAllMocks()
    vi.mocked(rpc.assessOrphan).mockResolvedValueOnce({
      jobID: "job-1", revision: 7, outcome: "refused_active", message: "session still active",
    })
    await actions.recoverOrphan(job)
    expect(rpc.recoverOrphan).not.toHaveBeenCalled()
    expect(rpc.refresh).toHaveBeenCalledOnce()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Recover orphan refused", description: "session still active", variant: "error",
    }))
  })

  it("does not recover when confirmation is declined", async () => {
    confirm.mockResolvedValue(false)
    await actions.recoverOrphan(job)
    expect(rpc.recoverOrphan).not.toHaveBeenCalled()
  })

  it("permanently deletes only after destructive confirmation identifying the issue and job revision", async () => {
    await actions.deleteJob(job)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: "Delete Taskfeed job permanently", danger: true,
      description: expect.stringContaining("job-1"),
    }))
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining("owner/repo#41"),
    }))
    expect(rpc.deleteJob).toHaveBeenCalledWith(
      { jobID: "job-1", expectedRevision: 7, confirm: true },
      { location: { directory: "/repos/project-a" } },
    )
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Delete job", variant: "success" }))
  })

  it("refuses delete for ineligible jobs and respects a declined confirmation", async () => {
    const ineligible = { ...job, canDelete: false } as JobView
    await actions.deleteJob(ineligible)
    expect(rpc.deleteJob).not.toHaveBeenCalled()
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Delete job refused", variant: "error" }))

    vi.clearAllMocks()
    confirm.mockResolvedValue(false)
    await actions.deleteJob(job)
    expect(rpc.deleteJob).not.toHaveBeenCalled()
  })

  it("keeps Archive distinct from permanent deletion", async () => {
    await actions.archiveJob(job)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Archive Taskfeed job" }))
    expect(rpc.archiveJob).toHaveBeenCalledWith(
      { jobID: "job-1" }, { location: { directory: "/repos/project-a" } },
    )
    expect(rpc.deleteJob).not.toHaveBeenCalled()
  })

  it("routes aggregate job controls to the owning project canonical path and job ID", async () => {
    const aggregate = createAggregateJobActions({
      rpc,
      directory: "/repos/owning-project",
      ui: { confirm: confirm as never, alert, prompt, select, toast },
      onSnapshot,
    })
    await aggregate.deleteJob(job)
    expect(rpc.deleteJob).toHaveBeenCalledWith(
      { jobID: "job-1", expectedRevision: 7, confirm: true },
      { location: { directory: "/repos/owning-project" } },
    )
  })
})
