import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  FlowgraphWorker,
  WorkerFlowgraphClient,
  workerCancelKey,
  workerReadyKey,
  workerRequestPrefix,
  workerResponseKey,
  type WorkerRequest,
} from "../../src/executors/flowgraph/worker.js"
import { MemoryKV } from "../helpers/memory.js"
import { schedulerGenerationKey } from "../../src/storage/jobs.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { MemoryLogger } from "../helpers/memory.js"
import { createJob } from "../../src/core/state.js"
import { JobSchema, type ExecutionContext } from "../../src/core/types.js"
import { stableHash } from "../../src/util/ids.js"

const projectKey = "project"
const jobID = "job_1"
const directory = "/tmp/taskfeed-worktree"
const trust = {
  agents: { build: stableHash("a", 64) },
  plugins: { taskfeed: stableHash("p", 64) },
  configHash: stableHash("config", 64),
  workflowHash: "workflow",
}

function workflows(hash = trust.workflowHash) {
  return { directory, workflows: [{ id: "wf", valid: true, hash }] }
}
const labels = { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" }

const dirs: string[] = []
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "taskfeed-worker-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function setup(kv: MemoryKV, root: string, executionContext: ExecutionContext = trust) {
  const capacity = new CapacityManager(1, path.join(root, "capacity"))
  const slot = await capacity.acquire({ projectKey, jobID })
  const issue = {
    repository: "owner/repo",
    number: 1,
    title: "Task",
    url: "https://github.com/owner/repo/issues/1",
    body: "body",
    bodyHash: "hash",
    labels: ["agent-ready"],
    updatedAt: new Date().toISOString(),
    enqueuedBy: "alice",
    enqueuedAt: Date.now(),
    comments: [],
    linkedPullRequests: [],
  }
  const base = createJob({
    projectKey,
    issue,
    execution: { type: "workflow", name: "wf" },
    idempotencyKey: "idem",
    statusLabels: labels,
    now: Date.now(),
    jobID,
  })
  const job = JobSchema.parse({
    ...base,
    status: "starting",
    attempts: 1,
    launch: "admitting",
    launchAttempt: 1,
    executionContext,
    workspace: { directory, branch: "taskfeed/issue-1", baseSHA: "base", strategy: "git", createdAt: 1 },
    executionRef: { mode: "workflow", runID: "run_1", runRevision: 1, startedAt: Date.now() },
    capacity: { token: slot!.token, generation: slot!.generation, state: "active" },
  })
  await kv.set(`${projectKey}/jobs/${jobID}`, job as never)
  return capacity
}

async function worker(input: {
  kv: MemoryKV
  calls: string[]
  claimRoot: string
  capacity: CapacityManager
  trust?: () => Promise<ExecutionContext>
  workflowHash?: string
  leaseGeneration?: () => string
}) {
  const instance = new FlowgraphWorker({
    kv: input.kv,
    projectKey,
    directory,
    claimRoot: input.claimRoot,
    capacity: input.capacity,
    schedulerLease: async (generation) => generation === (input.leaseGeneration?.() ?? "gen1"),
    trust: input.trust ?? (async () => trust),
    logger: new MemoryLogger(),
    client: {
      listWorkflows: async () => workflows(input.workflowHash),
      startRun: async () => {
        input.calls.push("startRun")
        return { runID: "run_1", status: "running", revision: 1 }
      },
      cancelRun: async () => {
        input.calls.push("cancelRun")
        return { run: { runID: "run_1", status: "cancelled", revision: 2 } }
      },
    },
  })
  await instance.start()
  return instance
}

async function request(kv: MemoryKV, input: Partial<WorkerRequest> = {}): Promise<WorkerRequest> {
  const full: WorkerRequest = {
    version: 1,
    id: "req_1",
    method: "startRun",
    input: { workflowID: "wf", objective: "x", requestID: "tf:job_1:1:primary" },
    directory,
    createdAt: Date.now(),
    expiresAt: Date.now() + 10_000,
    generation: "gen1",
    trust,
    ...input,
  }
  await kv.set(`${workerRequestPrefix(projectKey, directory)}${full.id}`, full as never)
  return full
}

describe("Flowgraph worker lifecycle", () => {
  it("does not execute an expired request or a request the caller cancelled", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const expired = await request(kv, { id: "expired", expiresAt: Date.now() - 1 })
    const cancelled = await request(kv, { id: "cancelled" })
    await kv.set(workerCancelKey(projectKey, directory, cancelled.id), { at: Date.now() } as never)
    const instance = await worker({ kv, calls, claimRoot: root, capacity })
    await instance.tick()
    expect(calls).toEqual([])
    expect((await kv.get(workerResponseKey(projectKey, directory, expired.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "expired",
    })
    expect((await kv.get(workerResponseKey(projectKey, directory, cancelled.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "cancelled",
    })
  })

  it("does not revive a request after the caller timed out", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    await kv.set(workerReadyKey(projectKey, directory), { at: Date.now() } as never)
    const client = new WorkerFlowgraphClient({
      kv,
      projectKey,
      canonicalDirectory: "/tmp/canonical",
      localClient: {},
      logger: new MemoryLogger(),
      generation: () => "gen1",
      timeoutMs: 150,
    })
    await expect(
      client.startRun({ workflowID: "wf", objective: "x", requestID: "tf:job_1:1" }, { location: { directory } }),
    ).rejects.toThrow(/timed out/)
    const instance = await worker({ kv, calls, claimRoot: root, capacity })
    await instance.tick()
    expect(calls).toEqual([])
  })

  it("rejects an obsolete scheduler generation and an untrusted context", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen2" as never)
    const obsolete = await request(kv, { id: "obsolete", generation: "gen1" })
    const untrusted = await request(kv, {
      id: "untrusted",
      generation: "gen2",
      trust: { ...trust, configHash: stableHash("changed", 64) },
    })
    const instance = await worker({ kv, calls, claimRoot: root, capacity, leaseGeneration: () => "gen2" })
    await instance.tick()
    expect(calls).toEqual([])
    expect((await kv.get(workerResponseKey(projectKey, directory, obsolete.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "obsolete_generation",
    })
    expect((await kv.get(workerResponseKey(projectKey, directory, untrusted.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "untrusted_context",
    })
  })

  it("accepts a legacy job request after only Taskfeed's plugin version changes", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const previousContext: ExecutionContext = {
      agents: { build: stableHash("a", 64) },
      plugins: { taskfeed: stableHash("plugin-v1", 64) },
      configHash: trust.configHash,
      workflowHash: trust.workflowHash,
    }
    const latestContext = {
      ...previousContext,
      agents: { build: previousContext.agents.build! },
      plugins: { taskfeed: stableHash("plugin-v2", 64) },
      configHash: previousContext.configHash,
    }
    const capacity = await setup(kv, root, previousContext)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const queued = await request(kv, { id: "upgrade", trust: previousContext })
    const instance = await worker({
      kv,
      calls,
      claimRoot: root,
      capacity,
      trust: async () => latestContext,
    })

    await instance.tick()
    expect(calls).toEqual(["startRun"])
    expect((await kv.get(workerResponseKey(projectKey, directory, queued.id))) as { ok?: boolean }).toMatchObject({ ok: true })
    await instance.stop()
  })

  it.each(["workflow", "agent", "plugin"])("rejects live %s drift after a start is queued", async (change) => {
    const kv = new MemoryKV()
    const root = await temp()
    const calls: string[] = []
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const queued = await request(kv)
    const instance = await worker({
      kv, calls, claimRoot: root, capacity,
      trust: async () => ({
        ...trust,
        agents: change === "agent" ? { build: stableHash("changed", 64) } : trust.agents,
        plugins: change === "plugin" ? { flowgraph: stableHash("changed", 64) } : trust.plugins,
      }),
      workflowHash: change === "workflow" ? "changed" : trust.workflowHash,
    })
    await instance.stop()
    expect(calls).toEqual([])
    expect(await kv.get(workerResponseKey(projectKey, directory, queued.id)))
      .toMatchObject({ errorCode: "untrusted_context", admission: "rejected" })
  })

  it("processes a request queued before the worker restarted", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    await request(kv, { id: "queued-while-down" })
    const first = await worker({ kv, calls, claimRoot: root, capacity })
    await first.stop()
    expect(calls).toEqual(["startRun"])
    const second = await worker({ kv, calls, claimRoot: root, capacity })
    await second.tick()
    await second.stop()
    expect(calls).toEqual(["startRun"])
  })

  it("rechecks expiry, cancellation, ownership and claim after trust verification", async () => {
    for (const scenario of ["expired", "cancelled", "generation", "claim"] as const) {
      const kv = new MemoryKV()
      const calls: string[] = []
      const root = await temp()
      const capacity = await setup(kv, root)
      await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
      const queued = await request(kv, { id: scenario })
      let release!: () => void
      let entered!: () => void
      const ready = new Promise<void>((resolve) => (entered = resolve))
      const gate = new Promise<void>((resolve) => (release = resolve))
      const instance = new FlowgraphWorker({
        kv,
        projectKey,
        directory,
        claimRoot: root,
        capacity,
        schedulerLease: async (generation) => generation === "gen1",
        trust: async () => {
          entered()
          await gate
          return trust
        },
        logger: new MemoryLogger(),
        client: {
          listWorkflows: async () => workflows(),
          startRun: async () => {
            calls.push("startRun")
            return { runID: "run_1", status: "running", revision: 1 }
          },
        },
      })
      const starting = instance.start()
      await ready
      if (scenario === "expired") await kv.set(`${workerRequestPrefix(projectKey, directory)}${queued.id}`, { ...queued, expiresAt: Date.now() - 1 } as never)
      if (scenario === "cancelled") await kv.set(workerCancelKey(projectKey, directory, queued.id), { at: Date.now() } as never)
      if (scenario === "generation") await kv.set(schedulerGenerationKey(projectKey), "gen2" as never)
      if (scenario === "claim") {
        const key = stableHash(`${projectKey}\0${directory}`, 40)
        await rm(path.join(root, "flowgraph-worker", key, `${stableHash(queued.id, 40)}.lock`), { recursive: true, force: true })
      }
      release()
      await starting
      expect(calls).toEqual([])
      const response = (await kv.get(workerResponseKey(projectKey, directory, queued.id))) as { errorCode?: string }
      expect(response.errorCode).toBe(
        scenario === "expired"
          ? "expired"
          : scenario === "cancelled"
            ? "cancelled"
            : scenario === "generation"
              ? "obsolete_generation"
              : "claim_lost",
      )
      await instance.stop()
    }
  }, 30_000)

  it("rejects a request whose job, attempt, run or capacity no longer matches", async () => {
    for (const scenario of ["attempt", "run", "capacity"] as const) {
      const kv = new MemoryKV()
      const calls: string[] = []
      const root = await temp()
      const capacity = await setup(kv, root)
      await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
      const queued = await request(kv, {
        id: scenario,
        ...(scenario === "attempt" ? { input: { workflowID: "wf", objective: "x", requestID: "tf:job_1:2" } } : {}),
        ...(scenario === "run" ? { method: "cancelRun", input: { runID: "other", requestID: "tf:job_1:1", expectedRevision: 1 } } : {}),
      })
      if (scenario === "capacity") {
        const slot = (await capacity.snapshot()).slots[0]!
        await capacity.release(slot)
      }
      const instance = await worker({ kv, calls, claimRoot: root, capacity })
      await instance.tick()
      expect(calls).toEqual([])
      const response = (await kv.get(workerResponseKey(projectKey, directory, queued.id))) as { errorCode?: string }
      expect(response.errorCode).toBe(scenario === "capacity" ? "capacity_missing" : "job_mismatch")
      await instance.stop()
    }
  })

  it("admits an initial Flowgraph execution from the persisted launch intent", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const initial = await request(kv, { id: "initial" })
    const instance = await worker({ kv, calls, claimRoot: root, capacity })
    await instance.tick()
    expect(calls).toEqual(["startRun"])
    expect((await kv.get(workerResponseKey(projectKey, directory, initial.id))) as { ok?: boolean }).toMatchObject({ ok: true })
    await instance.stop()
  })

  it("admits a human-requested rework from the persisted decision admission", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const requestID = "tf:job_1:1:decision:9a8b7c6d"
    const stored = (await kv.get(`${projectKey}/jobs/${jobID}`)) as Record<string, unknown>
    await kv.set(`${projectKey}/jobs/${jobID}`, {
      ...stored,
      status: "awaiting_approval",
      pendingDecision: {
        source: "human",
        kind: "changes_requested",
        feedback: "Please address the review",
        gateID: "gate_1",
        gateRevision: 2,
        receivedAt: Date.now(),
        admission: { requestID, startedAt: Date.now() },
      },
    } as never)
    await request(kv, {
      id: "rework",
      input: { workflowID: "wf", objective: "review feedback", requestID },
    })
    const instance = await worker({ kv, calls, claimRoot: root, capacity })
    await instance.tick()
    expect(calls).toEqual(["startRun"])
    expect((await kv.get(workerResponseKey(projectKey, directory, "rework"))) as { ok?: boolean }).toMatchObject({ ok: true })
    await instance.stop()
  })

  it("admits recovery of an ambiguous rework with its original admission", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const requestID = "tf:job_1:1:decision:recovery"
    const stored = (await kv.get(`${projectKey}/jobs/${jobID}`)) as Record<string, unknown>
    await kv.set(`${projectKey}/jobs/${jobID}`, {
      ...stored,
      status: "blocked",
      capacity: { ...(stored.capacity as Record<string, unknown>), state: "ambiguous" },
      blocker: { code: "rework_admission_unknown", message: "uncertain", at: Date.now() },
      pendingDecision: {
        source: "human",
        kind: "changes_requested",
        feedback: "Please address the review",
        gateID: "gate_1",
        gateRevision: 2,
        receivedAt: Date.now(),
        admission: { requestID, startedAt: Date.now() },
      },
    } as never)
    await request(kv, {
      id: "recovery",
      input: { workflowID: "wf", objective: "review feedback", requestID },
    })
    const instance = await worker({ kv, calls, claimRoot: root, capacity })
    await instance.tick()
    expect(calls).toEqual(["startRun"])
    await instance.stop()
  })

  it("does not admit a blocked start without a matching persisted admission intent", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const stored = (await kv.get(`${projectKey}/jobs/${jobID}`)) as Record<string, unknown>
    await kv.set(`${projectKey}/jobs/${jobID}`, {
      ...stored,
      status: "blocked",
      launch: undefined,
      launchAttempt: undefined,
      pendingDecision: null,
    } as never)
    const queued = await request(kv, { id: "blocked-start" })
    const instance = await worker({ kv, calls, claimRoot: root, capacity })
    await instance.tick()
    expect(calls).toEqual([])
    expect((await kv.get(workerResponseKey(projectKey, directory, queued.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "job_mismatch",
    })
    await instance.stop()
  })

  it("allows authorized emergency cancellation after trust mismatch and capacity release", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const stored = (await kv.get(`${projectKey}/jobs/${jobID}`)) as Record<string, unknown>
    await kv.set(`${projectKey}/jobs/${jobID}`, { ...stored, status: "awaiting_approval", capacity: null } as never)
    await request(kv, {
      id: "emergency-cancel",
      method: "cancelRun",
      input: { runID: "run_1", requestID: "tf:job_1:0:cancel:emergency", expectedRevision: 1 },
      trust: { ...trust, configHash: stableHash("changed", 64) },
    })
    const instance = await worker({ kv, calls, claimRoot: root, capacity })
    await instance.tick()
    expect(calls).toEqual(["cancelRun"])
    await instance.stop()
  })

  it("multiple workers cannot admit the same request independently", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    await request(kv, { id: "contended" })
    const first = new FlowgraphWorker({
      kv,
      projectKey,
      directory,
      claimRoot: root,
      capacity,
      schedulerLease: async () => true,
      trust: async () => trust,
      logger: new MemoryLogger(),
      client: { listWorkflows: async () => workflows(), startRun: async () => { calls.push("startRun"); return { runID: "run_1" } } },
    })
    const second = new FlowgraphWorker({
      kv,
      projectKey,
      directory,
      claimRoot: root,
      capacity,
      schedulerLease: async () => true,
      trust: async () => trust,
      logger: new MemoryLogger(),
      client: { listWorkflows: async () => workflows(), startRun: async () => { calls.push("startRun"); return { runID: "run_1" } } },
    })
    await Promise.all([first.start(), second.start()])
    expect(calls).toHaveLength(1)
    await first.stop()
    await second.stop()
  })

  it("executes one duplicate request once and keeps a request across worker restart", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    const capacity = await setup(kv, root)
    await kv.set(schedulerGenerationKey(projectKey), "gen1" as never)
    const first = await request(kv, { id: "same" })
    await kv.set(`${workerRequestPrefix(projectKey, directory)}same-copy`, first as never)
    const one = await worker({ kv, calls, claimRoot: root, capacity })
    await one.tick()
    await one.stop()
    expect(calls).toEqual(["startRun"])
    const two = await worker({ kv, calls, claimRoot: root, capacity })
    await two.tick()
    await two.stop()
    expect(calls).toEqual(["startRun"])

    await kv.remove(workerResponseKey(projectKey, directory, first.id))
    await kv.set(`${workerRequestPrefix(projectKey, directory)}${first.id}`, {
      ...first,
      input: { workflowID: "other", objective: "changed", requestID: "tf:job_1:1" },
    } as never)
    const three = await worker({ kv, calls, claimRoot: root, capacity })
    await three.tick()
    await three.stop()
    expect(calls).toEqual(["startRun"])
    expect((await kv.get(workerResponseKey(projectKey, directory, first.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "job_mismatch",
    })
  })
})
