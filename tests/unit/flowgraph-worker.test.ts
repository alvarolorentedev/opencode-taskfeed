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
  workerSchedulerGenerationKey,
  type WorkerRequest,
} from "../../src/executors/flowgraph/worker.js"
import { MemoryKV } from "../../src/storage/jobs.js"
import { MemoryLogger } from "../../src/util/logger.js"

const projectKey = "project"
const directory = "/tmp/taskfeed-worktree"
const trust = { agents: { build: "a" }, plugins: { taskfeed: "p" } }

const dirs: string[] = []
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "taskfeed-worker-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function worker(input: {
  kv: MemoryKV
  calls: string[]
  claimRoot: string
  trust?: () => Promise<typeof trust>
}) {
  const instance = new FlowgraphWorker({
    kv: input.kv,
    projectKey,
    directory,
    claimRoot: input.claimRoot,
    trust: input.trust ?? (async () => trust),
    logger: new MemoryLogger(),
    client: {
      startRun: async () => {
        input.calls.push("startRun")
        return { runID: "run_1", status: "running", revision: 1 }
      },
      respondRun: async () => {
        input.calls.push("respondRun")
        return { run: { runID: "run_1", status: "running", revision: 2 } }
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
    input: { workflowID: "wf", objective: "x", requestID: "tf-run", },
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
    await kv.set(workerSchedulerGenerationKey(projectKey), "gen1" as never)
    const expired = await request(kv, { id: "expired", expiresAt: Date.now() - 1 })
    const cancelled = await request(kv, { id: "cancelled" })
    await kv.set(workerCancelKey(projectKey, directory, cancelled.id), { at: Date.now() } as never)
    const instance = await worker({ kv, calls, claimRoot: root })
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
    await kv.set(workerSchedulerGenerationKey(projectKey), "gen1" as never)
    await kv.set(workerReadyKey(projectKey, directory), { at: Date.now() } as never)
    const client = new WorkerFlowgraphClient({
      kv,
      projectKey,
      canonicalDirectory: "/tmp/canonical",
      localClient: {},
      logger: new MemoryLogger(),
      generation: () => "gen1",
      trust: async () => trust,
      timeoutMs: 150,
    })
    await expect(client.startRun({ workflowID: "wf", objective: "x", requestID: "tf-run" }, { location: { directory } })).rejects.toThrow(
      /timed out/,
    )
    expect(await kv.get(workerCancelKey(projectKey, directory, "unknown"))).toBeUndefined()
    const instance = await worker({ kv, calls, claimRoot: root })
    await instance.tick()
    expect(calls).toEqual([])
  })

  it("rejects an obsolete scheduler generation and an untrusted context", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    await kv.set(workerSchedulerGenerationKey(projectKey), "gen2" as never)
    const obsolete = await request(kv, { id: "obsolete", generation: "gen1" })
    const untrusted = await request(kv, {
      id: "untrusted",
      generation: "gen2",
      trust: { agents: { build: "changed" }, plugins: { taskfeed: "p" } },
    })
    const instance = await worker({ kv, calls, claimRoot: root })
    await instance.tick()
    expect(calls).toEqual([])
    expect((await kv.get(workerResponseKey(projectKey, directory, obsolete.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "obsolete_generation",
    })
    expect((await kv.get(workerResponseKey(projectKey, directory, untrusted.id))) as { errorCode?: string }).toMatchObject({
      errorCode: "untrusted_context",
    })
  })

  it("processes a request queued before the worker restarted", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    await kv.set(workerSchedulerGenerationKey(projectKey), "gen1" as never)
    await request(kv, { id: "queued-while-down" })
    const first = await worker({ kv, calls, claimRoot: root })
    await first.stop()
    expect(calls).toEqual(["startRun"])
    const second = await worker({ kv, calls, claimRoot: root })
    await second.tick()
    await second.stop()
    expect(calls).toEqual(["startRun"])
  })

  it("executes one duplicate request once and keeps a request across worker restart", async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const root = await temp()
    await kv.set(workerSchedulerGenerationKey(projectKey), "gen1" as never)
    const first = await request(kv, { id: "same" })
    await kv.set(`${workerRequestPrefix(projectKey, directory)}same-copy`, first as never)
    const one = await worker({ kv, calls, claimRoot: root })
    await one.tick()
    await one.stop()
    expect(calls).toEqual(["startRun"])
    const two = await worker({ kv, calls, claimRoot: root })
    await two.tick()
    await two.stop()
    expect(calls).toEqual(["startRun"])
  })
})
