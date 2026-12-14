import { describe, expect, it } from "vitest"
import { createJob, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import type { Executor } from "../../src/core/ports.js"
import { NativeExecutor } from "../../src/executors/native/executor.js"
import type { NativeBridge, NativeSession } from "../../src/executors/native/bridge.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import type { FlowgraphRunDetail } from "../../src/executors/flowgraph/rpc.js"
import { Provider } from "../../src/executors/provider.js"
import { MemoryLogger } from "../helpers/memory.js"

const jobID = "job_orphan"
const directory = "/tmp/taskfeed-worktree"
const canonical = "/tmp/canonical"
const workspace = { directory, branch: "taskfeed/issue-1", baseSHA: "a".repeat(40), strategy: "git", createdAt: 1 }

function nativeSession(id: string, options: { idle?: number; busy?: number } = {}): NativeSession {
  return {
    id, location: { directory },
    time: { ...(options.idle === undefined ? {} : { idle: options.idle }),
      ...(options.busy === undefined ? {} : { busy: options.busy }) },
    metadata: { taskfeed: { managed: true, jobID, attempt: 1 } },
  }
}

function nativeBridge(overrides: Partial<NativeBridge> = {}): NativeBridge {
  return {
    async findJobSessions() { return [] },
    async getSession() { return undefined },
    async messages() { return [] },
    async permissions() { return [] },
    async ensureLocation() {},
    recordIdle() {},
    idleBackground() { return undefined },
    ...overrides,
  } as unknown as NativeBridge
}

describe("native orphan assessment", () => {
  const input = { jobID, attempt: 1, requestID: "msg_request", promptMessageID: "msg_request", workspaceDirectory: directory }

  it("confirms inactivity only when the recorded session is not found and no matching session is active", async () => {
    const result = await new NativeExecutor(nativeBridge()).assessOrphan({ ...input, sessionID: "ses_missing" })
    expect(result).toMatchObject({ kind: "inactive" })
    expect(result.kind === "inactive" && result.evidence).toContain("ses_missing")
  })

  it("refuses when the exact or another matching session may still be active or waiting for permission", async () => {
    const active = await new NativeExecutor(nativeBridge({
      async getSession() { return nativeSession("ses_exact") },
    })).assessOrphan({ ...input, sessionID: "ses_exact" })
    expect(active).toMatchObject({ kind: "refused_active" })

    const permission = await new NativeExecutor(nativeBridge({
      async getSession() { return nativeSession("ses_exact", { idle: 10 }) },
      async permissions() { return [{ id: "perm", action: "bash", resources: ["x"] }] },
    })).assessOrphan({ ...input, sessionID: "ses_exact" })
    expect(permission).toMatchObject({ kind: "refused_active" })

    const other = await new NativeExecutor(nativeBridge({
      async findJobSessions() { return [nativeSession("ses_other", { idle: 5, busy: 10 })] },
    })).assessOrphan(input)
    expect(other).toMatchObject({ kind: "refused_active" })
  })

  it("refuses when session inventory or inspection fails instead of treating failure as absence", async () => {
    const inventory = await new NativeExecutor(nativeBridge({
      async findJobSessions() { throw new Error("connection refused") },
    })).assessOrphan({ ...input, sessionID: "ses_missing" })
    expect(inventory).toMatchObject({ kind: "refused_unavailable" })
    expect(inventory.kind === "refused_unavailable" && inventory.message).toContain("connection refused")

    const lookup = await new NativeExecutor(nativeBridge({
      async getSession() { throw new Error("timeout") },
    })).assessOrphan({ ...input, sessionID: "ses_exact" })
    expect(lookup).toMatchObject({ kind: "refused_unavailable" })

    const permissions = await new NativeExecutor(nativeBridge({
      async findJobSessions() { return [nativeSession("ses_other", { idle: 5 })] },
      async permissions() { throw new Error("permission API unavailable") },
    })).assessOrphan(input)
    expect(permissions).toMatchObject({ kind: "refused_unavailable" })
  })

  it("requires explicit attestation when no exact handle exists or an idle session remains", async () => {
    const noHandle = await new NativeExecutor(nativeBridge()).assessOrphan(input)
    expect(noHandle).toMatchObject({ kind: "attestation_required" })

    const idle = await new NativeExecutor(nativeBridge({
      async getSession() { return nativeSession("ses_exact", { idle: 10 }) },
    })).assessOrphan({ ...input, sessionID: "ses_exact" })
    expect(idle).toMatchObject({ kind: "attestation_required" })
  })

  it("lets Taskfeed reconcile an idle session that already has a settled outcome", async () => {
    const settled = { ...nativeSession("ses_exact", { idle: 10 }), outcome: "succeeded" as const }
    const result = await new NativeExecutor(nativeBridge({
      async getSession() { return settled },
      async messages() { return [{ id: "msg_request", type: "user" }] },
    })).assessOrphan({ ...input, sessionID: "ses_exact" })
    expect(result).toMatchObject({ kind: "refused_active" })
  })
})

function runDetail(runID: string, requestID: string, status = "running"): FlowgraphRunDetail {
  return {
    run: { runID, requestID, project: { directory, canonical }, workflowID: "development",
      status, revision: 2, steps: [] },
    currentSteps: status === "running" ? [{ stepID: "step", sessionID: "ses_step" }] : [],
    pendingPermissions: [],
  }
}

function flowgraph(options: {
  listRuns?: unknown[] | Error
  getRun?: (runID: string) => FlowgraphRunDetail
  sessions?: Partial<ConstructorParameters<typeof FlowgraphExecutor>[0]["sessions"]>
}) {
  const client = {
    async listRuns(input: { limit: number }) {
      if (options.listRuns instanceof Error) throw options.listRuns
      return { runs: (options.listRuns ?? []).slice(0, input.limit) }
    },
    async getRun(input: { runID: string }) {
      const detail = options.getRun?.(input.runID)
      if (!detail) throw Object.assign(new Error("Flowgraph run is unavailable"), { code: "not_found" })
      return detail
    },
    async getRunStep(input: { stepID: string }) { return { stepID: input.stepID } },
  }
  return new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined }, ...options.sessions },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
}

const flowInput = { jobID, attempt: 1, requestID: "tf:job_orphan:1:run", workspaceDirectory: directory }

describe("Flowgraph orphan assessment", () => {
  it("requires attestation for a missing, short or truncated inventory without active sessions", async () => {
    const missing = await flowgraph({ listRuns: [] }).assessOrphan(flowInput)
    expect(missing).toMatchObject({ kind: "attestation_required" })
    expect(missing.kind === "attestation_required" && missing.evidence).toContain("0-run inventory")

    const hidden = await flowgraph({
      listRuns: Array.from({ length: 200 }, (_, index) => ({
        runID: `run_${index}`, requestID: `tf:other:${index}:run`, project: { directory, canonical },
        workflowID: "development", status: "completed", revision: 1, objective: "other",
      })),
    }).assessOrphan(flowInput)
    expect(hidden).toMatchObject({ kind: "attestation_required" })
    expect(hidden.kind === "attestation_required" && hidden.evidence).toContain("truncated")
  })

  it("refuses when Flowgraph inventory or detail inspection is unavailable", async () => {
    const unavailable = await flowgraph({ listRuns: new Error("worker timeout") }).assessOrphan(flowInput)
    expect(unavailable).toMatchObject({ kind: "refused_unavailable" })

    const detailError = await flowgraph({
      listRuns: [{ runID: "run_1", requestID: flowInput.requestID, project: { directory, canonical },
        workflowID: "development", status: "completed", revision: 1, objective: "x" }],
      getRun: () => { throw new Error("rpc unavailable") },
    }).assessOrphan(flowInput)
    expect(detailError).toMatchObject({ kind: "refused_unavailable" })
  })

  it("refuses active, pending or unsettled matching runs and duplicate runs", async () => {
    const summary = { runID: "run_1", requestID: flowInput.requestID, project: { directory, canonical },
      workflowID: "development", status: "running", revision: 2, objective: "x" }
    const active = await flowgraph({
      listRuns: [summary],
      getRun: () => runDetail("run_1", flowInput.requestID, "running"),
    }).assessOrphan(flowInput)
    expect(active).toMatchObject({ kind: "refused_active" })

    const pending = await flowgraph({
      listRuns: [summary],
      getRun: () => ({ ...runDetail("run_1", flowInput.requestID, "completed"), pendingPermissions: [{ id: "p" }] }),
    }).assessOrphan(flowInput)
    expect(pending).toMatchObject({ kind: "refused_active" })

    const duplicate = await flowgraph({
      listRuns: [summary, { ...summary, runID: "run_2", status: "completed" }],
      getRun: (runID) => runDetail(runID, flowInput.requestID, "completed"),
    }).assessOrphan(flowInput)
    expect(duplicate).toMatchObject({ kind: "refused_active" })
  })

  it("refuses when an associated harness session may still be active or uninspectable", async () => {
    const session = { id: "ses_active", location: { directory }, time: {},
      metadata: { taskfeed: { managed: true, jobID, attempt: 1 } } }
    const active = await flowgraph({
      listRuns: [],
      sessions: { async findJobSessions() { return [session] } },
    }).assessOrphan(flowInput)
    expect(active).toMatchObject({ kind: "refused_active" })

    const root = await flowgraph({
      listRuns: [],
      sessions: {
        async getSession(id) {
          return id === "ses_root" ? { id, location: { directory }, time: { idle: 10 } } : undefined
        },
        idleBackground(id) { return id === "ses_root" ? ["background-task"] : undefined },
      },
    }).assessOrphan({ ...flowInput, rootSessionID: "ses_root" })
    expect(root).toMatchObject({ kind: "refused_active" })

    const failing = await flowgraph({
      listRuns: [],
      sessions: { async findJobSessions() { throw new Error("session backend down") } },
    }).assessOrphan(flowInput)
    expect(failing).toMatchObject({ kind: "refused_unavailable" })
  })
})

describe("provider orphan assessment", () => {
  function executingJob(): Job {
    const base = createJob({
      issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Orphan", url: "https://example.test/issues/1" },
      authorization: { id: "evt", actor: "maintainer", at: 1 }, priority: 1,
    }, { id: jobID, project: "fixture", now: 1, selection: { type: "agent", name: "build" }, publication: false })
    return change(base, 2, { phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: "msg_request", prompt: "x", dispatched: true }, handle: { sessionID: "ses_1" },
      health: { kind: "unknown", code: "unknown", message: "waiting" } })
  }

  it("routes the exact attempt, request, handle and worktree to the configured executor and fails closed without support", async () => {
    const seen: unknown[] = []
    const executor: Executor = {
      mode: "agent",
      async start() { throw new Error("not used") },
      async inspect() { throw new Error("not used") },
      async cancel() { return { confirmed: true } },
      async recover() { return { kind: "unknown", message: "x" } },
      async assessOrphan(input) {
        seen.push(input)
        return { kind: "inactive", message: "missing", evidence: "getSession not found" }
      },
    }
    expect(await new Provider(executor).assessOrphan(executingJob())).toMatchObject({ kind: "inactive" })
    expect(seen).toEqual([{
      jobID, attempt: 1, requestID: "msg_request", sessionID: "ses_1",
      workspaceDirectory: directory, promptMessageID: undefined,
    }])

    const unsupported: Executor = {
      mode: "agent",
      async start() { throw new Error("not used") },
      async inspect() { throw new Error("not used") },
      async cancel() { return { confirmed: true } },
      async recover() { return { kind: "unknown", message: "x" } },
    }
    expect(await new Provider(unsupported).assessOrphan(executingJob())).toMatchObject({ kind: "refused_unavailable" })
  })
})
