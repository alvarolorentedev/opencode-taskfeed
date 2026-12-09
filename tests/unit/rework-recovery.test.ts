import { describe, expect, it } from "vitest"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import { PreAdmissionError } from "../../src/core/ports.js"
import type { Workspace } from "../../src/core/types.js"
import { MemoryLogger } from "../helpers/memory.js"

const jobID = "tf_6dfba56e-3c08-44c6-86c0-1b2dec4bddb6"
const attempt = 1
const decisionRequestID = `tf:${jobID}:${attempt}:decision:03be209b72241f84`
const primaryRequestID = `tf:${jobID}:${attempt}:primary`
const directory = "/tmp/taskfeed-worktree"
const canonical = "/tmp/canonical"
const workspace: Workspace = {
  directory,
  branch: "taskfeed/issue-147",
  baseSHA: "a".repeat(40),
  strategy: "git",
  createdAt: 1,
}

function runSummary(runID: string, requestID: string, dir = directory) {
  return {
    runID,
    requestID,
    project: { directory: dir, canonical },
    workflowID: "development",
    status: "completed",
    revision: 15,
    runSessionID: "ses_root",
  }
}

function runDetail(runID: string, requestID: string, dir = directory) {
  return {
    run: {
      runID,
      requestID,
      project: { directory: dir, canonical },
      workflowID: "development",
      status: "completed",
      revision: 15,
      runSessionID: "ses_root",
      steps: [{ stepID: "step_1", sessionID: "ses_1", status: "completed", outcome: "done" }],
    },
    currentSteps: [],
    pendingPermissions: [],
  }
}

function executor(lists: { listRuns: unknown[]; getRun?: unknown; startRun?: unknown }) {
  const calls: string[] = []
  const client = {
    async listRuns() {
      calls.push("listRuns")
      return { runs: lists.listRuns }
    },
    async getRun(input: { runID: string }) {
      calls.push("getRun")
      if (lists.getRun instanceof Error) throw lists.getRun
      if (typeof lists.getRun === "function") return (lists.getRun as (id: string) => unknown)(input.runID)
      return lists.getRun
    },
    async startRun() {
      calls.push("startRun")
      if (lists.startRun instanceof Error) throw lists.startRun
      return lists.startRun
    },
  }
  const instance = new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
    trust: {
      async snapshot() {
        return { agents: { build: "agent" }, plugins: { flowgraph: "plugin" }, configHash: "config" }
      },
    },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
  return { instance, calls }
}

const recoverInput = (requestID: string, extra: { workflowID?: string; objective?: string } = {}) => ({
  jobID,
  workspace,
  attempt,
  requestID,
  ...extra,
})

describe("rework recovery after a pre-admission failure", () => {
  it("proves non-admission when a complete inventory has no matching run", async () => {
    // Mirrors alvarolorentedev/opencode-mobile#147: the primary run is present
    // but the failed rework request was never admitted.
    const { instance, calls } = executor({
      listRuns: [runSummary("run_primary", primaryRequestID), runSummary("run_other", "tf:other:1:primary")],
    })
    const recovery = await instance.recover(recoverInput(decisionRequestID))
    expect(recovery).toEqual({
      kind: "not_admitted",
      evidence: "No Flowgraph run matches the admitted request in a complete inventory",
    })
    expect(calls).toEqual(["listRuns"])
  })

  it("matches the request when Flowgraph omits requestID from list summaries", async () => {
    // Flowgraph 1.3.2 summaries do not expose requestID; the run detail does.
    const { instance, calls } = executor({
      listRuns: [{ ...runSummary("run_rework", decisionRequestID), requestID: undefined }],
      getRun: runDetail("run_rework", decisionRequestID),
    })
    const recovery = await instance.recover(recoverInput(decisionRequestID))
    expect(recovery).toEqual({
      kind: "found",
      handle: { runID: "run_rework", runRevision: 15, rootSessionID: "ses_root" },
    })
    expect(calls).toEqual(["listRuns", "getRun"])
  })

  it("keeps a different-worktree match ambiguous instead of adopting it", async () => {
    const { instance } = executor({
      listRuns: [runSummary("run_moved", decisionRequestID, "/tmp/other-worktree")],
      getRun: runDetail("run_moved", decisionRequestID, "/tmp/other-worktree"),
    })
    const recovery = await instance.recover(recoverInput(decisionRequestID))
    expect(recovery.kind).toBe("unknown")
  })

  it("keeps a truncated inventory ambiguous without an objective to reconcile", async () => {
    const { instance, calls } = executor({
      listRuns: Array.from({ length: 200 }, (_, index) => runSummary(`run_${index}`, `tf:other:${index}:primary`)),
    })
    const recovery = await instance.recover(recoverInput(decisionRequestID))
    expect(recovery.kind).toBe("unknown")
    expect(calls).toEqual(["listRuns"])
  })

  it("reconciles a truncated inventory through the idempotent start contract", async () => {
    const { instance, calls } = executor({
      listRuns: Array.from({ length: 200 }, (_, index) => runSummary(`run_${index}`, `tf:other:${index}:primary`)),
      startRun: { runID: "run_reconciled", status: "running", revision: 1 },
      getRun: runDetail("run_reconciled", decisionRequestID),
    })
    const recovery = await instance.recover(
      recoverInput(decisionRequestID, { workflowID: "development", objective: "review feedback" }),
    )
    expect(recovery).toEqual({
      kind: "found",
      handle: { runID: "run_reconciled", runRevision: 15, rootSessionID: "ses_root" },
    })
    expect(calls).toEqual(["listRuns", "startRun", "getRun"])
  })

  it("keeps a rejection of a later replay ambiguous instead of proving non-admission", async () => {
    const { instance } = executor({
      listRuns: Array.from({ length: 200 }, (_, index) => runSummary(`run_${index}`, `tf:other:${index}:primary`)),
      startRun: new PreAdmissionError("Flowgraph rejected the run before admission: invalid workflow"),
    })
    const recovery = await instance.recover(
      recoverInput(decisionRequestID, { workflowID: "development", objective: "review feedback" }),
    )
    expect(recovery.kind).toBe("unknown")
  })

  it("preserves a worker pre-admission rejection across the executor boundary", async () => {
    const { instance } = executor({
      listRuns: [],
      startRun: new PreAdmissionError("Flowgraph start does not match a persisted admission intent"),
    })
    await expect(instance.start({
      jobID,
      task: {} as never,
      workspace,
      execution: { type: "workflow", name: "development" },
      prompt: "feedback",
      attempt,
      requestID: decisionRequestID,
      context: {
        configHash: "c".repeat(64),
        agents: { build: "a".repeat(64) },
        plugins: {},
        workflowHash: "workflow-hash",
      },
    })).rejects.toBeInstanceOf(PreAdmissionError)
  })

  it("treats a conflicting objective during reconciliation as unknown", async () => {
    const { instance } = executor({
      listRuns: Array.from({ length: 200 }, (_, index) => runSummary(`run_${index}`, `tf:other:${index}:primary`)),
      startRun: { _tag: "RpcError", type: "idempotency_conflict", message: "requestID was already used" },
    })
    const recovery = await instance.recover(
      recoverInput(decisionRequestID, { workflowID: "development", objective: "different objective" }),
    )
    expect(recovery.kind).toBe("unknown")
  })
})
