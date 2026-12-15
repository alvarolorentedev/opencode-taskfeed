import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createJob, type Intake, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { Scheduler, type ExecutionProvider, type Observation, type SchedulePolicy } from "../../src/core/scheduler.js"
import type { NativeBridge, NativeMessage } from "../../src/executors/native/bridge.js"
import { NativeExecutor } from "../../src/executors/native/executor.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import type { FlowgraphRunDetail } from "../../src/executors/flowgraph/rpc.js"
import { Provider } from "../../src/executors/provider.js"
import { taskPrompt } from "../../src/sources/github/task-context.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryLogger } from "../helpers/memory.js"

const directories: string[] = []
const databases: ProjectDatabase[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close(true)
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const sha = "a".repeat(40)
const intake: Intake = {
  issue: { key: "fixture:issue#67", repository: "fixture/repo", number: 67, title: "Large requirements",
    url: "https://example.test/issues/67" },
  authorization: { id: "local", actor: "maintainer", at: 1 }, priority: 1,
}

function largeObjective() {
  const body = `REQUIREMENTS-${"需求🙂".repeat(4000)}-REQUIREMENTS-END`
  const instructions = `AUTHORIZED-${"指令".repeat(10_000)}-AUTHORIZED-END`
  const feedback = `FEEDBACK-${"Review feedback ".repeat(5000)}-FEEDBACK-END`
  const recovery = `RECOVERY-${"恢复".repeat(2000)}-RECOVERY-END`
  const prompt = taskPrompt({ ...intake.issue, body, enqueuedBy: "maintainer", enqueuedAt: 1 },
    { instructions, feedback, recovery })
  expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(128 * 1024)
  return { prompt, body, instructions, feedback, recovery }
}

function source(objective: string) {
  let requirementsCalls = 0
  return {
    observe: async (): Promise<Observation> => ({
      ready: [], issues: new Map([[intake.issue.key, "open"]]), pulls: new Map(), waiting: new Map(),
      controls: [], rejections: [],
    }),
    authorize: async (candidate: Intake) => candidate,
    authorizeStart: async () => true,
    requirements: async () => { requirementsCalls++; return objective },
    calls: () => requirementsCalls,
  }
}

const delivery = {
  publish: async (): Promise<never> => { throw new Error("not used") },
  feedback: async () => undefined,
  authorizeFeedback: async (job: Job) => Boolean(job.feedback),
  completion: async () => undefined, authorizeCompletion: async () => false,
  merge: async () => ({ kind: "rejected" as const, message: "not used" }),
  openReviewWindow: async () => 1, notifyReview: async () => 1, findReviewNotice: async () => undefined,
}

async function setup(execution: { provider: () => ExecutionProvider; workspaceDirectory: string },
  seed: (db: ProjectDatabase, policy: SchedulePolicy) => Job, objective: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-large-context-"))
  directories.push(root)
  const filename = path.join(root, "jobs.sqlite")
  const db = new ProjectDatabase("fixture", 1, filename)
  databases.push(db)
  db.lease()
  const workspace: NonNullable<Job["workspace"]> = {
    directory: execution.workspaceDirectory, branch: "taskfeed/issue-67", baseBranch: "main",
    baseSHA: "b".repeat(40), strategy: "git", createdAt: 1,
  }
  const policy: SchedulePolicy = {
    enabled: true, concurrency: 1, publication: false, deliveryMode: "manual",
    selection: { type: "workflow", name: "development" }, conflictAgent: "build", attempts: 2, pollMs: 1,
  }
  const taskSource = source(objective)
  let now = 10
  const createScheduler = () => new Scheduler({
    store: db, project: "fixture", id: () => "job", clock: () => now, policy: () => policy,
    report: (error) => (error instanceof Error ? error.message : String(error)),
    ownership: () => ({ harness: "opencode", instance: "test-runtime" }),
    source: taskSource,
    workspace: {
      prepare: async () => workspace,
      candidate: async () => ({ sha, unchanged: false, dirty: false }),
    },
    execution: () => execution.provider(),
    delivery,
  })
  let scheduler = createScheduler()
  const seeded = seed(db, policy)
  return {
    root, filename, db, policy, workspace, taskSource, seeded,
    job: () => db.get("job")!,
    requirementsCalls: () => taskSource.calls(),
    tick: async () => { now += 10_000; await scheduler.tick() },
    restart: () => { scheduler = createScheduler() },
    scheduler: () => scheduler,
  }
}

async function flowgraphHarness(options: {
  capability: unknown; startError?: unknown; seed?: "queued" | "rework"
}) {
  const objective = largeObjective()
  const workspaceDirectory = "/tmp/taskfeed-large-flowgraph-worktree"
  const canonical = "/tmp/taskfeed-large-flowgraph-canonical"
  const starts: Array<{ objective: string; requestID: string }> = []
  const runs = new Map<string, FlowgraphRunDetail>()
  const client = {
    async capabilities() {
      if (options.capability instanceof Error) throw options.capability
      return options.capability
    },
    async startRun(input: { workflowID: string; objective: string; requestID: string }) {
      starts.push({ objective: input.objective, requestID: input.requestID })
      if (options.startError) throw options.startError
      const runID = `run_${starts.length}`
      runs.set(runID, {
        run: { runID, requestID: input.requestID, project: { directory: workspaceDirectory, canonical },
          workflowID: "development", status: "running", revision: 1, steps: [] },
        currentSteps: [],
      })
      return { runID, status: "running", revision: 1 }
    },
    async listRuns(input: { limit: number }) {
      return { runs: [...runs.values()].slice(0, input.limit).map((detail) => ({ ...detail.run, objective: "" })) }
    },
    async getRun(input: { runID: string }) {
      const detail = runs.get(input.runID)
      if (!detail) throw Object.assign(new Error("Flowgraph run is unavailable"), { _tag: "RpcError", type: "not_found" })
      return detail
    },
    async getRunStep(input: { stepID: string }) { return { stepID: input.stepID } },
    async listWorkflows() {
      return { workflows: [{ id: "development", valid: true, errors: [], warnings: [] }], directory: workspaceDirectory }
    },
  }
  const executor = new FlowgraphExecutor({
    client: client as never, canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
    logger: new MemoryLogger(), verificationTimeoutMs: 50,
  })
  const provider = new Provider(executor, undefined,
    { run: async (_job: Job, action: () => Promise<unknown>) => await action() } as never)
  const harness = await setup({
    provider: () => provider,
    workspaceDirectory,
  }, (db, policy) => {
    const base = createJob(intake, { id: "job", project: "fixture", now: 1,
      selection: policy.selection, publication: policy.publication })
    if (!db.insert(base)) throw new Error("Could not insert fixture job")
    if (options.seed === "rework") {
      const artifact = { number: 1, url: "https://example.test/pull/1", sha, branch: "taskfeed/issue-67", base: "main" }
      const review = change(base, 2, { phase: "review", artifact })
      if (!db.save(base, review)) throw new Error("Could not seed review")
      const queued = change(review, 3, {
        phase: "queued",
        feedback: { id: "pr-comment:67", source: "comment", sha, text: objective.feedback,
          instructions: objective.instructions, actor: "reviewer", actorID: "20", bodyHash: "hash",
          at: 3, windowID: "window", windowOpenedAt: 1, contributors: ["reviewer"] },
      })
      if (!db.save(review, queued)) throw new Error("Could not seed rework")
      return queued
    }
    return base
  }, objective.prompt)
  return { ...harness, objective, starts, runs, client, executor }
}

async function nativeHarness() {
  const objective = largeObjective()
  const workspaceDirectory = "/tmp/taskfeed-large-native-worktree"
  const prompts: string[] = []
  const messages: NativeMessage[] = []
  let createError: unknown = new Error("native location temporarily unavailable")
  let session: {
    id: string; location: { directory: string }; time: { busy?: number; idle?: number };
    outcome?: "succeeded" | "failed" | "interrupted"; metadata?: Record<string, unknown>
  } | undefined
  const bridge = {
    async createSession(input: { jobID: string; attempt: number }) {
      if (createError) throw createError
      session = {
        id: "session_1", location: { directory: workspaceDirectory }, time: {},
        metadata: { taskfeed: { managed: true, jobID: input.jobID, attempt: input.attempt } },
      }
      return session
    },
    async prompt(input: { text: string; jobID: string; attempt: number; kind: string; requestID: string }) {
      prompts.push(input.text)
      messages.push({ id: input.requestID, type: "user",
        metadata: { taskfeed: { jobID: input.jobID, attempt: input.attempt, kind: input.kind } } })
      return { messageID: input.requestID, recovered: false }
    },
    async getSession(id: string) { return id === session?.id ? session : undefined },
    async messages() { return messages },
    async permissions() { return [] },
    async interrupt() { return true },
    async findJobSessions() { return session ? [session] : [] },
    recordIdle() {},
    idleBackground() { return undefined },
    async ensureLocation() {},
  }
  const executor = new NativeExecutor(bridge as unknown as NativeBridge)
  const provider = new Provider(executor, executor, undefined, 0)
  const harness = await setup({
    provider: () => provider,
    workspaceDirectory,
  }, (db, policy) => {
    const base = createJob(intake, { id: "job", project: "fixture", now: 1,
      selection: { type: "agent", name: "build" }, publication: policy.publication })
    if (!db.insert(base)) throw new Error("Could not insert fixture job")
    return base
  }, objective.prompt)
  return {
    ...harness, objective, prompts,
    allowNative() { createError = undefined },
    async completeNative() {
      if (session) session.time = { idle: 2 }
      if (session) session.outcome = "succeeded"
      messages.push({ id: "msg_assistant", type: "assistant", content: [{ type: "text", text: "Completed." }] })
    },
  }
}

describe("complete task context through provider dispatch, persistence, restart and retry", () => {
  it("dispatches an unmodified >128 KiB objective through Flowgraph and retries it after an older limit is removed", async () => {
    const h = await flowgraphHarness({
      capability: { plugin: { name: "flowgraph", version: "2.1.0" }, rpc: { id: "flowgraph", version: 1 },
        limits: { maxObjectiveBytes: 16_384 } },
    })
    await h.tick()
    const blocked = h.job()
    expect(blocked).toMatchObject({ phase: "done", outcome: "failed", reserved: false,
      health: { kind: "blocked", code: "execution_failed" } })
    expect(blocked.health?.message).toContain(`${Buffer.byteLength(h.objective.prompt, "utf8")} bytes`)
    expect(blocked.health?.message).toContain("16384 bytes")
    expect(blocked.health?.message).toContain("will not truncate")
    expect(blocked.request).toBeUndefined()
    expect(h.starts).toHaveLength(0)
    expect(h.db.capacity().used).toBe(0)
    expect(h.requirementsCalls()).toBe(1)

    await h.tick()
    expect(h.job()).toMatchObject({ phase: "done", outcome: "failed" })
    expect(h.starts).toHaveLength(0)
    expect(h.db.capacity().used).toBe(0)

    ;(h.client as unknown as { capabilities: () => Promise<unknown> }).capabilities = async () => ({
      plugin: { name: "flowgraph", version: "2.2.0" }, rpc: { id: "flowgraph", version: 1 },
      limits: { maxObjectiveBytes: null },
    })
    expect(h.scheduler().control(h.job(), "retry")).toBe(true)
    await h.tick()
    expect(h.starts).toHaveLength(1)
    expect(h.starts[0]?.objective).toBe(h.objective.prompt)
    const executing = h.job()
    expect(executing).toMatchObject({ phase: "executing", reserved: true, attempt: 2,
      request: { prompt: h.objective.prompt, dispatched: true } })
    expect(executing.request?.prompt).toContain(h.objective.body)
    expect(executing.request?.prompt).toContain(h.objective.instructions)
    expect(executing.request?.prompt).toContain(h.objective.feedback)
    expect(executing.request?.prompt).toContain(h.objective.recovery)
    expect(h.db.capacity().used).toBe(1)

    h.restart()
    await h.tick()
    expect(h.starts).toHaveLength(1)
    expect(h.job()).toMatchObject({ phase: "executing", request: { prompt: h.objective.prompt },
      handle: { runID: "run_1" } })
    expect(h.db.capacity().used).toBe(1)
  })

  it("releases rework capacity on a pre-admission provider rejection and retries the same operation", async () => {
    const h = await flowgraphHarness({
      seed: "rework",
      capability: { plugin: { name: "flowgraph", version: "2.1.0" }, rpc: { id: "flowgraph", version: 1 },
        limits: { maxObjectiveBytes: 16_384 } },
    })
    await h.tick()
    const blocked = h.job()
    expect(blocked).toMatchObject({ phase: "review", artifact: { sha }, reserved: false,
      feedback: { id: "pr-comment:67" }, health: { kind: "blocked", code: "execution_failed" } })
    expect(blocked.request).toBeUndefined()
    expect(h.starts).toHaveLength(0)
    expect(h.db.capacity().used).toBe(0)
    await h.tick()
    expect(h.job()).toMatchObject({ phase: "review", feedback: { id: "pr-comment:67" },
      health: { kind: "blocked", code: "execution_failed" } })
    expect(h.starts).toHaveLength(0)

    ;(h.client as unknown as { capabilities: () => Promise<unknown> }).capabilities = async () => ({
      plugin: { name: "flowgraph", version: "2.2.0" }, rpc: { id: "flowgraph", version: 1 },
      limits: { maxObjectiveBytes: null },
    })
    expect(h.scheduler().control(h.job(), "retry")).toBe(true)
    await h.tick()
    expect(h.starts).toHaveLength(1)
    expect(h.starts[0]?.objective).toBe(h.objective.prompt)
    expect(h.job()).toMatchObject({ phase: "executing", attempt: 2, reserved: true,
      artifact: { sha }, feedback: { id: "pr-comment:67" },
      request: { prompt: h.objective.prompt, dispatched: true } })
    expect(h.db.capacity().used).toBe(1)
  })

  it("releases capacity on a definitive Flowgraph rejection and retains it on an uncertain start response", async () => {
    const rejected = await flowgraphHarness({
      capability: { plugin: { name: "flowgraph", version: "2.2.0" }, rpc: { id: "flowgraph", version: 1 } },
      startError: Object.assign(new Error("workflow state rejects admission"), { _tag: "RpcError", type: "invalid_state" }),
    })
    await rejected.tick()
    expect(rejected.job()).toMatchObject({ phase: "done", outcome: "failed", reserved: false,
      health: { kind: "blocked", code: "execution_failed" } })
    expect(rejected.job().health?.message).toContain("rejected the run before admission")
    expect(rejected.starts).toHaveLength(1)
    expect(rejected.db.capacity().used).toBe(0)

    const uncertain = await flowgraphHarness({
      capability: { plugin: { name: "flowgraph", version: "2.2.0" }, rpc: { id: "flowgraph", version: 1 } },
      startError: new Error("connection lost while waiting for start response"),
    })
    await uncertain.tick()
    const pending = uncertain.job()
    expect(pending).toMatchObject({ phase: "executing", reserved: true,
      health: { kind: "unknown" }, request: { prompt: uncertain.objective.prompt } })
    expect(pending.handle).toBeUndefined()
    expect(uncertain.db.capacity()).toMatchObject({ used: 1, ambiguous: 1 })
    expect(uncertain.scheduler().control(pending, "retry")).toBe(false)
    await uncertain.tick()
    expect(uncertain.job()).toMatchObject({ phase: "executing", reserved: true })
    expect(uncertain.starts).toHaveLength(1)
    expect(uncertain.db.capacity().used).toBe(1)
  })

  it("dispatches the complete prompt through native execution and retries the same operation after restart", async () => {
    const h = await nativeHarness()
    await h.tick()
    const blocked = h.job()
    expect(blocked).toMatchObject({ phase: "done", outcome: "failed", reserved: false,
      health: { kind: "blocked", code: "execution_failed" } })
    expect(h.prompts).toHaveLength(0)
    expect(h.db.capacity().used).toBe(0)

    h.allowNative()
    expect(h.scheduler().control(blocked, "retry")).toBe(true)
    await h.tick()
    expect(h.prompts).toEqual([h.objective.prompt])
    const executing = h.job()
    expect(executing).toMatchObject({ phase: "executing", attempt: 2, reserved: true,
      request: { prompt: h.objective.prompt, dispatched: true } })
    expect(executing.request?.prompt).toContain(h.objective.body)
    expect(executing.request?.prompt).toContain(h.objective.instructions)
    expect(executing.request?.prompt).toContain(h.objective.feedback)
    expect(executing.request?.prompt).toContain(h.objective.recovery)
    expect(h.db.capacity().used).toBe(1)

    h.restart()
    await h.tick()
    expect(h.prompts).toEqual([h.objective.prompt])
    expect(h.job()).toMatchObject({ phase: "executing", request: { prompt: h.objective.prompt },
      handle: { sessionID: "session_1" } })
    expect(h.db.capacity().used).toBe(1)

    await h.completeNative()
    await h.tick()
    expect(h.job()).toMatchObject({ phase: "done", outcome: "local" })
    expect(h.prompts).toEqual([h.objective.prompt])
    expect(h.db.capacity().used).toBe(0)
  })
})
