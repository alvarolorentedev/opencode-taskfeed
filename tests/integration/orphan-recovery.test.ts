import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createJob, type Intake, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { Scheduler, type Observation, type SchedulePolicy } from "../../src/core/scheduler.js"
import { Provider } from "../../src/executors/provider.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import type { FlowgraphRunDetail } from "../../src/executors/flowgraph/rpc.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryLogger } from "../helpers/memory.js"

const directories: string[] = []
const databases: ProjectDatabase[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close(true)
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const intake: Intake = {
  issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Orphan recovery", url: "https://example.test/issues/1" },
  authorization: { id: "ready-event", actor: "maintainer", at: 1 }, priority: 1,
}

async function harness(options: { publication?: boolean; candidateSHA?: string } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-orphan-recovery-"))
  directories.push(root)
  const workspace: NonNullable<Job["workspace"]> = { directory: path.join(root, "worktree"),
    branch: "taskfeed/issue-1", baseBranch: "main", baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 }
  const candidate = options.candidateSHA ?? workspace.baseSHA
  const canonical = path.join(root, "canonical")
  const run = (runID: string, requestID: string, status = "running"): FlowgraphRunDetail => ({
    run: { runID, requestID, project: { directory: workspace.directory, canonical }, workflowID: "development",
      status, revision: 2, steps: [] },
    currentSteps: [], pendingPermissions: [],
  })
  const db = new ProjectDatabase("fixture", 1, path.join(root, "jobs.sqlite"))
  databases.push(db)
  db.lease()
  const runs = new Map<string, FlowgraphRunDetail>()
  const startCalls: Array<{ requestID: string; directory: string }> = []
  const client = {
    async startRun(input: { requestID: string }, options?: { location?: { directory?: string } }) {
      const directory = options?.location?.directory ?? workspace.directory
      startCalls.push({ requestID: input.requestID, directory })
      const runID = `run_started_${startCalls.length}`
      runs.set(runID, run(runID, input.requestID))
      return { runID, status: "running", revision: 1 }
    },
    async listRuns(input: { limit: number }) {
      return { runs: [...runs.values()].slice(0, input.limit).map((detail) => ({ ...detail.run, objective: "Implement the issue" })) }
    },
    async getRun(input: { runID: string }) {
      const detail = runs.get(input.runID)
      if (!detail) throw Object.assign(new Error("Flowgraph run is unavailable"), { code: "not_found" })
      return detail
    },
    async getRunStep(input: { stepID: string }) {
      return { stepID: input.stepID }
    },
  }
  const executor = new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
  const provider = new Provider(executor, undefined,
    { run: async (_job: Job, action: () => Promise<unknown>) => await action() } as never)
  const published: string[] = []
  let now = 10
  const policy: SchedulePolicy = { enabled: true, concurrency: 1, publication: options.publication ?? false,
    deliveryMode: "manual", selection: { type: "workflow", name: "development" }, attempts: 1, pollMs: 1 }
  const createScheduler = () => new Scheduler({
    store: db, project: "fixture", id: () => "job", clock: () => now, policy: () => policy,
    report: (error) => (error instanceof Error ? error.message : String(error)),
    ownership: () => ({ harness: "opencode", instance: "test-runtime" }),
    source: {
      observe: async (): Promise<Observation> => ({ ready: [], issues: new Map([[intake.issue.key, "open"]]),
        pulls: new Map(), waiting: new Map(), controls: [], rejections: [] }),
      authorize: async (candidate) => candidate,
      authorizeStart: async () => true,
      requirements: async () => "Implement the issue",
    },
    workspace: {
      prepare: async () => workspace,
      candidate: async () => ({ sha: candidate, unchanged: false, dirty: false }),
    },
    execution: () => provider,
    delivery: {
      publish: async (job, verify) => {
        await verify()
        published.push(job.candidate!)
        return { number: 1, url: "https://example.test/pull/1", sha: job.candidate!, branch: workspace.branch, base: "main" }
      },
      feedback: async () => undefined, authorizeFeedback: async () => false,
      completion: async () => undefined, authorizeCompletion: async () => false,
      merge: async () => ({ kind: "rejected", message: "not used" }),
      openReviewWindow: async () => now, notifyReview: async () => 1, findReviewNotice: async () => undefined,
    },
  })
  let scheduler = createScheduler()
  const seed = (handle?: Job["handle"]) => {
    const base = createJob(intake, { id: "job", project: "fixture", now: 1, selection: policy.selection,
      publication: policy.publication })
    if (!db.insert(base)) throw new Error("Could not insert the fixture job")
    const executing = change(base, 10, { phase: "executing", attempt: 1, started: 10, workspace,
      request: { id: "tf:job:1:run", prompt: "Implement the issue", dispatched: true },
      ...(handle ? { handle } : {}) })
    if (!db.save(base, executing, 1)) throw new Error("Could not reserve the fixture execution")
    return executing
  }
  const seedPublishing = () => {
    const executing = seed({ runID: "run_completed", runRevision: 4 })
    const publishing = change(executing, 20, { phase: "publishing", request: undefined, handle: undefined, candidate })
    if (!db.save(executing, publishing)) throw new Error("Could not create the fixture publication")
    return publishing
  }
  return {
    db, policy, workspace, runs, startCalls, seed, seedPublishing, run, published,
    job: () => db.get("job")!,
    scheduler: () => scheduler,
    tick: async () => { now += 10_000; await scheduler.tick() },
    restart: () => { scheduler = createScheduler() },
  }
}

describe("orphaned admitted execution recovery", () => {
  it("resumes an admitted run whose handle was never persisted without starting another run", async () => {
    const h = await harness()
    const seeded = h.seed()
    h.runs.set("run_adopted", h.run("run_adopted", seeded.request!.id))
    h.restart()
    await h.tick()
    expect(h.job()).toMatchObject({ phase: "executing", handle: { runID: "run_adopted" }, attempt: 1 })
    expect(h.startCalls).toHaveLength(0)
    expect(h.db.capacity().used).toBe(1)

    h.runs.set("run_adopted", h.run("run_adopted", seeded.request!.id, "completed"))
    await h.tick()
    expect(h.job()).toMatchObject({ phase: "done", outcome: "local", handle: { runID: "run_adopted" } })
    expect(h.startCalls).toHaveLength(0)
    expect(h.db.capacity().used).toBe(0)
  })

  it("keeps a persisted handle reserved when its stored run disappears across a restart", async () => {
    const h = await harness()
    const seeded = h.seed({ runID: "run_lost", runRevision: 3 })
    h.restart()
    await h.tick()
    const pending = h.job()
    // A missing entry in an empty or short inventory cannot prove that the
    // acknowledged run was never admitted or that its harness stopped.
    expect(pending).toMatchObject({ phase: "executing", reserved: true, attempt: 1, health: { kind: "unknown" },
      request: { id: seeded.request!.id }, handle: { runID: "run_lost", runRevision: 3 } })
    expect(pending.workspace).toEqual(seeded.workspace)
    expect(pending.health?.message).toContain(seeded.request!.id)
    expect(pending.health?.message).toContain("will not launch a second execution")
    expect(pending.operationGeneration).toBe(seeded.operationGeneration)
    expect(pending.retryEligibleAt).toBeUndefined()
    expect(h.db.capacity()).toMatchObject({ used: 1, ambiguous: 1 })
    expect(h.startCalls).toHaveLength(0)
    expect(h.scheduler().control(pending, "retry")).toBe(false)

    h.runs.set("run_lost", h.run("run_lost", seeded.request!.id, "completed"))
    await h.tick()
    expect(h.job()).toMatchObject({ phase: "done", outcome: "local", handle: { runID: "run_lost" } })
    expect(h.startCalls).toHaveLength(0)
    expect(h.db.capacity().used).toBe(0)
  })

  it("keeps capacity and a duplicate-free reservation while the inventory cannot prove absence", async () => {
    const h = await harness()
    const seeded = h.seed({ runID: "run_lost" })
    for (let index = 0; index < 200; index++) {
      h.runs.set(`run_other_${index}`, h.run(`run_other_${index}`, `tf:other:${index}:run`, "completed"))
    }
    h.restart()
    await h.tick()
    const pending = h.job()
    expect(pending).toMatchObject({ phase: "executing", reserved: true, health: { kind: "unknown" } })
    expect(pending.handle).toEqual(seeded.handle)
    expect(pending.health?.message).toContain("truncated")
    expect(h.db.capacity()).toMatchObject({ used: 1, ambiguous: 1 })
    expect(h.startCalls).toHaveLength(0)

    await h.tick()
    expect(h.job()).toMatchObject({ phase: "executing", handle: seeded.handle })
    expect(h.db.capacity().used).toBe(1)
    expect(h.startCalls).toHaveLength(0)

    h.runs.clear()
    await h.tick()
    expect(h.job()).toMatchObject({ phase: "executing", handle: seeded.handle, health: { kind: "unknown" } })
    expect(h.job().health?.message).toContain("0-run inventory")
    expect(h.db.capacity()).toMatchObject({ used: 1, ambiguous: 1 })
    expect(h.startCalls).toHaveLength(0)
  })

  it("publishes the recorded candidate after a restart without re-admitting execution", async () => {
    const sha = "c".repeat(40)
    const h = await harness({ publication: true, candidateSHA: sha })
    const publishing = h.seedPublishing()
    expect(publishing).toMatchObject({ phase: "publishing", candidate: sha, attempt: 1 })
    h.restart()
    await h.tick()
    expect(h.job()).toMatchObject({ phase: "review", candidate: sha, artifact: { sha }, attempt: 1 })
    expect(h.published).toEqual([sha])
    expect(h.startCalls).toHaveLength(0)
    expect(h.db.capacity().used).toBe(0)
  })
})
