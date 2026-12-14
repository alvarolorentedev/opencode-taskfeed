import { describe, expect, it, vi } from "vitest"
import { archiveJobAction, deleteJobAction, recoverOrphanAction, type TuiActionUi, type TuiJobTarget } from "../../src/tui/actions.js"
import type { TaskfeedRpcClient } from "../../src/tui/commands.js"
import type { OrphanAssessmentView, TaskfeedOperation, TaskfeedSnapshot } from "../../src/ui/contracts.js"

const snapshot = { jobs: [] } as unknown as TaskfeedSnapshot
const operation = (message: string): TaskfeedOperation => ({ outcome: "succeeded", message, snapshot })
const job: TuiJobTarget = {
  jobID: "job-1", revision: 7, status: "blocked", attempts: 2, canRecoverOrphan: true, canDelete: true,
  task: { repository: "owner/repo", issueNumber: 41 },
}

function rpc(calls: Array<{ name: string; input: unknown; options: unknown }>, assessment?: Partial<OrphanAssessmentView>) {
  return {
    assessOrphan: vi.fn(async (input, options) => {
      calls.push({ name: "assessOrphan", input, options })
      return { jobID: "job-1", revision: 7, outcome: "inactive", message: "session missing",
        evidence: "getSession not found", ...assessment } as OrphanAssessmentView
    }),
    recoverOrphan: vi.fn(async (input, options) => {
      calls.push({ name: "recoverOrphan", input, options })
      return operation("retired")
    }),
    deleteJob: vi.fn(async (input, options) => {
      calls.push({ name: "deleteJob", input, options })
      return operation("deleted")
    }),
    archiveJob: vi.fn(async (input, options) => {
      calls.push({ name: "archiveJob", input, options })
      return operation("archived")
    }),
  } as unknown as TaskfeedRpcClient
}

function ui(overrides: Partial<TuiActionUi> = {}): TuiActionUi & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    confirm: vi.fn(async () => { calls.push("confirm"); return true }),
    prompt: vi.fn(async () => { calls.push("prompt"); return "operator verified host stopped" }),
    alert: vi.fn(async () => { calls.push("alert") }),
    ...overrides,
  }
}

describe("Taskfeed TUI job controls", () => {
  it("confirms an inactive orphan, calls the exact project location, and refuses healthy jobs", async () => {
    const calls: Array<{ name: string; input: unknown; options: unknown }> = []
    const actionsUi = ui()
    const result = await recoverOrphanAction({ rpc: rpc(calls), directory: "/repo/a", job, ui: actionsUi })
    expect(result).toMatchObject({ outcome: "succeeded", message: "retired" })
    expect(calls).toEqual([
      { name: "assessOrphan", input: { jobID: "job-1" }, options: { location: { directory: "/repo/a" } } },
      { name: "recoverOrphan", input: { jobID: "job-1", expectedRevision: 7, mode: "confirm" },
        options: { location: { directory: "/repo/a" } } },
    ])
    expect(actionsUi.calls).toEqual(["confirm"])

    const healthyCalls: Array<{ name: string; input: unknown; options: unknown }> = []
    const healthyUi = ui()
    const refused = await recoverOrphanAction({
      rpc: rpc(healthyCalls), directory: "/repo/a", job: { ...job, canRecoverOrphan: false }, ui: healthyUi,
    })
    expect(refused).toMatchObject({ outcome: "refused" })
    expect(healthyCalls).toEqual([])
    expect(healthyUi.calls).toEqual([])
  })

  it("requires a reason and duplicate-warning confirmation for attestation", async () => {
    const calls: Array<{ name: string; input: unknown; options: unknown }> = []
    const actionsUi = ui()
    const result = await recoverOrphanAction({
      rpc: rpc(calls, { outcome: "attestation_required", message: "0-run inventory",
        evidence: "checked 0 sessions", warning: "Duplicate execution risk warning" }),
      directory: "/repo/b", job, ui: actionsUi,
    })
    expect(result).toMatchObject({ outcome: "succeeded" })
    expect(calls[1]).toMatchObject({
      name: "recoverOrphan",
      input: { jobID: "job-1", expectedRevision: 7, mode: "attest", reason: "operator verified host stopped" },
      options: { location: { directory: "/repo/b" } },
    })
    expect(actionsUi.calls).toEqual(["prompt", "confirm"])

    const emptyCalls: Array<{ name: string; input: unknown; options: unknown }> = []
    const emptyUi = ui({ prompt: vi.fn(async () => "   ") })
    const refused = await recoverOrphanAction({
      rpc: rpc(emptyCalls, { outcome: "attestation_required", warning: "Duplicate execution risk warning" }),
      directory: "/repo/b", job, ui: emptyUi,
    })
    expect(refused).toMatchObject({ outcome: "refused", message: expect.stringContaining("reason") })
    expect(emptyCalls.map((call) => call.name)).toEqual(["assessOrphan"])
  })

  it("shows active and unavailable refusal reasons without calling recovery", async () => {
    for (const outcome of ["refused_active", "refused_unavailable", "ineligible"] as const) {
      const calls: Array<{ name: string; input: unknown; options: unknown }> = []
      const actionsUi = ui()
      const result = await recoverOrphanAction({
        rpc: rpc(calls, { outcome, message: `${outcome} reason` }),
        directory: "/repo/c", job, ui: actionsUi,
      })
      expect(result).toMatchObject({ outcome: "refused", message: `${outcome} reason` })
      expect(calls.map((call) => call.name)).toEqual(["assessOrphan"])
      expect(actionsUi.calls).toEqual(["alert"])
    }
  })

  it("surfaces assessment failures and does not delete ineligible jobs", async () => {
    const failing = { assessOrphan: vi.fn(async () => { throw new Error("provider unreachable") }) } as unknown as TaskfeedRpcClient
    expect(await recoverOrphanAction({ rpc: failing, directory: "/repo/a", job, ui: ui() }))
      .toMatchObject({ outcome: "failed", message: "provider unreachable" })

    const calls: Array<{ name: string; input: unknown; options: unknown }> = []
    const ineligible = await deleteJobAction({
      rpc: rpc(calls), directory: "/repo/a", job: { ...job, canDelete: false }, ui: ui(),
    })
    expect(ineligible).toMatchObject({ outcome: "refused" })
    expect(calls).toEqual([])
  })

  it("requires destructive confirmation and sends job revision for permanent deletion", async () => {
    const calls: Array<{ name: string; input: unknown; options: unknown }> = []
    const actionsUi = ui()
    const result = await deleteJobAction({ rpc: rpc(calls), directory: "/repo/a", job, ui: actionsUi })
    expect(result).toMatchObject({ outcome: "succeeded", message: "deleted" })
    expect(calls).toEqual([{
      name: "deleteJob",
      input: { jobID: "job-1", expectedRevision: 7, confirm: true },
      options: { location: { directory: "/repo/a" } },
    }])

    const declinedCalls: Array<{ name: string; input: unknown; options: unknown }> = []
    const declinedUi = ui({ confirm: vi.fn(async () => false) })
    expect(await deleteJobAction({ rpc: rpc(declinedCalls), directory: "/repo/a", job, ui: declinedUi }))
      .toMatchObject({ outcome: "refused" })
    expect(declinedCalls).toEqual([])
  })

  it("keeps Archive separate from permanent deletion", async () => {
    const calls: Array<{ name: string; input: unknown; options: unknown }> = []
    const result = await archiveJobAction({ rpc: rpc(calls), directory: "/repo/a", job, ui: ui() })
    expect(result).toMatchObject({ outcome: "succeeded", message: "archived" })
    expect(calls).toEqual([{
      name: "archiveJob",
      input: { jobID: "job-1" },
      options: { location: { directory: "/repo/a" } },
    }])
  })
})
