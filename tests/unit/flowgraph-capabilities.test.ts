import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { createJob } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { ExecutionAdmissionError, PreAdmissionError } from "../../src/core/ports.js"
import type { Workspace } from "../../src/core/types.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import { FlowgraphLocation } from "../../src/executors/flowgraph/location.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryLogger } from "../helpers/memory.js"

const workspace: Workspace = {
  directory: "/tmp/taskfeed-worktree",
  branch: "taskfeed/issue-67",
  baseSHA: "a".repeat(40),
  strategy: "git",
  createdAt: 1,
}
const canonical = "/tmp/canonical"
const baseCapabilities = {
  plugin: { name: "flowgraph", version: "2.1.0" },
  rpc: { id: "flowgraph", version: 1 },
}

function rpcError(type: string, message = "provider rejected the request") {
  return Object.assign(new Error(message), { _tag: "RpcError" as const, type })
}

function fixture(options: { capability?: unknown; startError?: unknown; noCapabilities?: boolean } = {}) {
  const calls: string[] = []
  let lastRequestID = ""
  let lastObjective = ""
  const client: Record<string, unknown> = {
    async capabilities() {
      calls.push("capabilities")
      if (options.capability instanceof Error) throw options.capability
      return options.capability
    },
    async startRun(input: { requestID: string; objective: string }) {
      calls.push("startRun")
      if (options.startError) throw options.startError
      lastRequestID = input.requestID
      lastObjective = input.objective
      return { runID: "run_1", status: "running", revision: 1 }
    },
    async getRun() {
      calls.push("getRun")
      return {
        run: {
          runID: "run_1", requestID: lastRequestID,
          project: { directory: workspace.directory, canonical },
          workflowID: "development", status: "running", revision: 1, steps: [],
        },
        currentSteps: [],
      }
    },
    async getRunStep(input: { stepID: string }) { return { stepID: input.stepID } },
  }
  if (options.noCapabilities) delete client.capabilities
  const executor = new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
  return { executor, calls, objective: () => lastObjective }
}

function input(prompt: string, verifyAdmission?: () => Promise<void>) {
  return {
    jobID: "job_67",
    task: { number: 67, title: "Large objective" },
    workspace,
    execution: { type: "workflow" as const, name: "development" },
    prompt,
    attempt: 1,
    requestID: "tf:job_67:1:run",
    ...(verifyAdmission ? { verifyAdmission } : {}),
  }
}

describe("Flowgraph objective capability limits", () => {
  it("rejects an objective over an advertised finite limit before startRun with actionable bytes", async () => {
    const prompt = "x".repeat(18_937)
    const { executor, calls } = fixture({
      capability: { ...baseCapabilities, limits: { maxObjectiveBytes: 16_384 } },
    })
    let verified = 0
    const error = await executor.start(input(prompt, async () => { verified++ })).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(PreAdmissionError)
    expect((error as PreAdmissionError).transient).toBe(false)
    expect((error as Error).message).toContain("16384 bytes")
    expect((error as Error).message).toContain("18937 bytes")
    expect((error as Error).message).toContain("will not truncate")
    expect((error as Error).message).toContain("issue #25")
    expect((error as Error).message).toContain("retry this job")
    expect(verified).toBe(1)
    expect(calls).toEqual(["capabilities"])
  })

  it("compares advertised limits using UTF-8 bytes rather than UTF-16 length", async () => {
    const { executor, calls } = fixture({
      capability: { ...baseCapabilities, limits: { maxObjectiveBytes: 16_384 } },
    })
    const oversized = "é".repeat(9_000)
    expect(oversized.length).toBeLessThan(16_384)
    expect(Buffer.byteLength(oversized, "utf8")).toBe(18_000)
    await expect(executor.start(input(oversized))).rejects.toThrow(/18000 bytes/u)
    expect(calls).toEqual(["capabilities"])

    const atLimit = "é".repeat(8_000)
    const accepted = fixture({
      capability: { ...baseCapabilities, limits: { maxObjectiveBytes: 16_384 } },
    })
    await accepted.executor.start(input(atLimit))
    expect(accepted.objective()).toBe(atLimit)
  })

  it.each([
    ["null limit", { ...baseCapabilities, limits: { maxObjectiveBytes: null } }],
    ["absent limits", { ...baseCapabilities }],
    ["null limits", { ...baseCapabilities, limits: null }],
    ["malformed limit", { ...baseCapabilities, limits: { maxObjectiveBytes: "invalid" } }],
    ["capabilities error", new Error("capabilities unavailable")],
  ])("accepts a >128 KiB objective unchanged for the new contract (%s)", async (_name, capability) => {
    const prompt = `OBJECTIVE-${"需求🙂".repeat(14_000)}-END`
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(128 * 1024)
    const { executor, calls, objective } = fixture({ capability })
    await expect(executor.start(input(prompt))).resolves.toMatchObject({ runID: "run_1", nativeID: "run_1" })
    expect(calls).toContain("startRun")
    expect(objective()).toBe(prompt)
  })

  it("lets startRun decide when capabilities are absent from the client", async () => {
    const { executor, calls, objective } = fixture({ noCapabilities: true })
    const prompt = `NO-CAPABILITIES-${"x".repeat(140_000)}-END`
    await expect(executor.start(input(prompt))).resolves.toMatchObject({ runID: "run_1", nativeID: "run_1" })
    expect(objective()).toBe(prompt)
    expect(calls).toEqual(["startRun", "getRun"])
  })

  it("classifies definitive start rejections as pre-admission and project_busy as transient", async () => {
    for (const type of ["invalid_input", "invalid_state", "invalid_workflow", "not_found", "unsafe_path", "too_many_runs"]) {
      const { executor } = fixture({ capability: baseCapabilities, startError: rpcError(type) })
      const error = await executor.start(input("objective")).catch((value: unknown) => value)
      expect(error, type).toBeInstanceOf(PreAdmissionError)
      expect((error as PreAdmissionError).transient, type).toBe(false)
      expect((error as Error).message, type).toContain("rejected the run before admission")
    }
    const busy = await fixture({ capability: baseCapabilities, startError: rpcError("project_busy") })
      .executor.start(input("objective")).catch((value: unknown) => value)
    expect(busy).toBeInstanceOf(PreAdmissionError)
    expect((busy as PreAdmissionError).transient).toBe(true)

    const uncertain = await fixture({ capability: baseCapabilities, startError: rpcError("internal") })
      .executor.start(input("objective")).catch((value: unknown) => value)
    expect(uncertain).toBeInstanceOf(ExecutionAdmissionError)
    expect(uncertain).not.toBeInstanceOf(PreAdmissionError)
    expect((uncertain as ExecutionAdmissionError).handle).toBeUndefined()
  })

  it("preserves definitive pre-admission and project_busy classifications across the location worker", async () => {
    const workerError = async (type: string) => {
      const root = mkdtempSync(path.join(tmpdir(), "taskfeed-flowgraph-worker-"))
      const canonical = path.join(root, "canonical")
      const worktree = path.join(root, "worktree")
      mkdirSync(canonical)
      mkdirSync(worktree)
      const database = new ProjectDatabase("fixture", 1, ":memory:")
      try {
        database.lease()
        const base = createJob({
          issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Worker",
            url: "https://example.test/issues/1" },
          authorization: { id: "local", actor: "maintainer", at: 1 }, priority: 1,
        }, { id: "job_1", project: "fixture", now: 1,
          selection: { type: "workflow", name: "development" }, publication: false })
        if (!database.insert(base)) throw new Error("insert failed")
        const executing = change(base, 2, {
          phase: "executing", attempt: 1, started: 2,
          workspace: { directory: realpathSync(worktree), branch: "taskfeed/issue-1",
            baseSHA: "a".repeat(40), strategy: "git", createdAt: 1 },
          request: { id: "tf:job_1:1:run", prompt: "objective", dispatched: true },
          ownership: { harness: "opencode", adapter: "workflow", executionID: "exec_job_1_1",
            requestID: "tf:job_1:1:run", attempt: 1, at: 2 },
        })
        if (!database.save(base, executing, 1)) throw new Error("reserve failed")
        if (!database.claimJob("job_1", executing.revision, { slot: false })) throw new Error("claim failed")
        const bridge = { async ensureLocation() {} } as never
        const location = new FlowgraphLocation(database, realpathSync(canonical),
          { async startRun() { throw new Error("wrong location") } } as never, bridge)
        const worker = new FlowgraphLocation(database, realpathSync(worktree),
          { async startRun() { throw rpcError(type) } } as never, bridge)
        const pending = location.run(executing, () => location.client.startRun(
          { workflowID: "development", objective: "objective", requestID: "tf:job_1:1:run" },
          { location: { directory: realpathSync(worktree) } },
        ))
        await new Promise((resolve) => setTimeout(resolve, 10))
        await (worker as unknown as { tick(): Promise<void> }).tick()
        return await pending.catch((error: unknown) => error)
      } finally {
        database.close(true)
        rmSync(root, { recursive: true, force: true })
      }
    }
    const busy = await workerError("project_busy")
    expect(busy).toBeInstanceOf(PreAdmissionError)
    expect((busy as PreAdmissionError).transient).toBe(true)
    const invalid = await workerError("invalid_state")
    expect(invalid).toBeInstanceOf(PreAdmissionError)
    expect((invalid as PreAdmissionError).transient).toBe(false)
  })

  it("answers a non-owner runtime's workflow preflight through the canonical location worker", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-flowgraph-preflight-"))
    const canonical = path.join(root, "canonical")
    const worktree = path.join(root, "worktree")
    mkdirSync(canonical)
    mkdirSync(worktree)
    const filename = path.join(root, "v4.sqlite")
    const ownerDb = new ProjectDatabase("fixture", 1, filename)
    const workerDb = new ProjectDatabase("fixture", 1, filename)
    const workflows = [{ id: "development", valid: true, errors: [], warnings: [] }]
    const bridge = { async ensureLocation() {} } as never
    const owner = new FlowgraphLocation(ownerDb, canonical,
      { async listWorkflows() { return { workflows, directory: canonical } } } as never, bridge)
    const worker = new FlowgraphLocation(workerDb, worktree,
      { async listWorkflows() { throw new Error("wrong location") } } as never, bridge)
    try {
      expect(ownerDb.lease()).toBe(true)
      ownerDb.heartbeatRuntime("opencode", "owner")
      workerDb.heartbeatRuntime("opencode", "worker")
      owner.start()
      const executor = new FlowgraphExecutor({
        client: worker.client,
        sessions: { async ensureLocation() {}, async getSession() { return undefined } },
        logger: new MemoryLogger(),
        canonicalDirectory: canonical,
      })
      await expect(executor.preflight("development")).resolves.toEqual({ ok: true })
      await expect(executor.preflight("missing")).resolves.toMatchObject({
        ok: false, message: expect.stringContaining("missing"),
      })
    } finally {
      await owner.stop()
      workerDb.close(true)
      ownerDb.close(true)
      rmSync(root, { recursive: true, force: true })
    }
  })
})
