import { describe, expect, it } from "vitest"
import type { Workspace } from "../../src/core/types.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import { MemoryLogger } from "../helpers/memory.js"

const jobID = "job_find"
const attempt = 1
const requestID = `tf:${jobID}:${attempt}:run`
const directory = "/tmp/taskfeed-findrun-worktree"
const canonical = "/tmp/taskfeed-findrun-canonical"
const workspace: Workspace = {
  directory,
  branch: "taskfeed/issue-1",
  baseSHA: "a".repeat(40),
  strategy: "git",
  createdAt: 1,
}

function summary(runID: string, overrides: Record<string, unknown> = {}) {
  return {
    runID,
    requestID,
    project: { directory, canonical },
    workflowID: "development",
    status: "completed",
    revision: 3,
    runSessionID: "ses_root",
    ...overrides,
  }
}

function detail(runID: string, overrides: Record<string, unknown> = {}) {
  return {
    run: {
      ...summary(runID),
      steps: [{ stepID: "step_1", sessionID: "ses_1", status: "completed", outcome: "complete" }],
      ...overrides,
    },
    currentSteps: [],
    pendingPermissions: [],
  }
}

function fixture(options: {
  findRun?: unknown | Error
  listRuns?: unknown[] | Error
  getRun?: unknown
  authoritativeFindRun?: boolean
}) {
  const calls: string[] = []
  const client = {
    async findRun() {
      calls.push("findRun")
      if (options.findRun instanceof Error) throw options.findRun
      return options.findRun
    },
    async listRuns() {
      calls.push("listRuns")
      if (options.listRuns instanceof Error) throw options.listRuns
      return { runs: options.listRuns ?? [] }
    },
    async getRun() {
      calls.push("getRun")
      if (options.getRun instanceof Error) throw options.getRun
      return options.getRun
    },
    async getRunStep(input: { stepID: string }) {
      return { stepID: input.stepID, result: { outcome: "complete", summary: "Done." } }
    },
  }
  const executor = new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
    ...(options.authoritativeFindRun ? { authoritativeFindRun: true } : {}),
  })
  return { executor, calls }
}

const input = { jobID, workspace, attempt, requestID, workflowID: "development" }

describe("Flowgraph request-scoped recovery", () => {
  it("adopts a verified run returned by findRun without falling back to the inventory", async () => {
    const f = fixture({ findRun: { state: "found", run: summary("run_found") }, getRun: detail("run_found") })
    expect(await f.executor.recover(input)).toEqual({
      kind: "found",
      handle: { runID: "run_found", nativeID: "run_found", runRevision: 3, rootSessionID: "ses_root" },
    })
    expect(f.calls).toEqual(["findRun", "getRun"])
  })

  it("keeps a request reserved when an RPC findRun reports not_found without an authoritative in-process lookup", async () => {
    const f = fixture({ findRun: { state: "not_found" } })
    const result = await f.executor.recover(input)
    expect(result).toMatchObject({ kind: "unknown" })
    expect(result.kind === "unknown" && result.message).toContain("authoritative in-process")
    expect(f.calls).toEqual(["findRun"])
  })

  it("retires only an unhandled request when the lookup is authoritative and in-process", async () => {
    const f = fixture({ findRun: { state: "not_found" }, authoritativeFindRun: true })
    expect(await f.executor.recover(input)).toMatchObject({ kind: "not_admitted" })
    expect(await f.executor.recover({ ...input, hadHandle: true })).toMatchObject({ kind: "unknown" })
  })

  it("falls back to the legacy inventory when findRun is unavailable or fails", async () => {
    const thrown = fixture({
      findRun: new Error("unknown rpc method"),
      listRuns: [summary("run_legacy")],
      getRun: detail("run_legacy"),
    })
    expect(await thrown.executor.recover(input)).toMatchObject({
      kind: "found", handle: { runID: "run_legacy", nativeID: "run_legacy" },
    })
    expect(thrown.calls).toEqual(["findRun", "listRuns", "getRun"])

    const incompatible = fixture({
      findRun: { state: "surprise" },
      listRuns: [summary("run_legacy")],
      getRun: detail("run_legacy"),
    })
    expect(await incompatible.executor.recover(input)).toMatchObject({ kind: "found" })
    expect(incompatible.calls).toEqual(["findRun", "listRuns", "getRun"])
  })

  it("refuses to adopt a found run from a different request, workflow or worktree", async () => {
    const wrongRequest = fixture({
      findRun: { state: "found", run: summary("run_found", { requestID: "tf:other:1:run" }) },
      getRun: detail("run_found", { requestID: "tf:other:1:run" }),
    })
    expect(await wrongRequest.executor.recover(input)).toMatchObject({ kind: "unknown" })

    const wrongWorktree = fixture({
      findRun: { state: "found", run: summary("run_found", { project: { directory: "/tmp/other", canonical } }) },
      getRun: detail("run_found", { project: { directory: "/tmp/other", canonical } }),
    })
    expect(await wrongWorktree.executor.recover(input)).toMatchObject({ kind: "unknown" })

    const wrongWorkflow = fixture({ findRun: { state: "found", run: summary("run_found", { workflowID: "other" }) } })
    expect(await wrongWorkflow.executor.recover(input)).toMatchObject({ kind: "unknown" })
  })
})
