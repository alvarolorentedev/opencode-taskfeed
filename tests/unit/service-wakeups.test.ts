import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createJob, type Artifact, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import type { Scheduler } from "../../src/core/scheduler.js"
import type { OpenCodePluginContext } from "../../src/executors/native/bridge.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"

const roots: string[] = []
const services: TaskfeedService[] = []
const previousState = process.env.XDG_STATE_HOME
const workspace: NonNullable<Job["workspace"]> = {
  directory: "/isolated", branch: "task/1", baseBranch: "main", baseSHA: "b".repeat(40), strategy: "test", createdAt: 1,
}
const artifact: Artifact = { number: 2, sha: "a".repeat(40), url: "https://example.test/review/2", branch: "task/1", base: "main" }

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(services.splice(0).map((service) => service.stop()))
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function createService(root: string, canonical: string, directory: string, globalConcurrency = 1) {
  const ctx = {
    rpc: () => ({}),
    options: { globalConcurrency },
    location: { directory, project: { id: "project-id", directory, canonical } },
    storage: new MemoryKV(),
    worktree: { list: async () => [{ directory: canonical }] },
  } as unknown as OpenCodePluginContext
  const service = await TaskfeedService.create({ ctx, logger: new MemoryLogger() })
  services.push(service)
  return service
}

async function fixture(options: { globalConcurrency?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-service-wake-"))
  roots.push(root)
  process.env.XDG_STATE_HOME = root
  const canonical = path.join(root, "repo")
  await mkdir(canonical)
  return { root, canonical, service: await createService(root, canonical, canonical, options.globalConcurrency) }
}

interface Internals {
  scheduler?: Scheduler
  nextConfig: number
  configHash?: string
  backend?: unknown
  db: ProjectDatabase
  pending: boolean
  refreshPending: boolean
  tick(): Promise<void>
  sessionIdle(sessionID: string): void
}

function internals(service: TaskfeedService) {
  return service as unknown as Internals
}

type FakeScheduler = {
  tick: () => Promise<void>
  refresh: () => void
  control: (job: Job, action: "retry" | "cancel") => boolean
  requestEarlyPoll: () => void
}

function fakeScheduler(overrides: Partial<FakeScheduler> = {}) {
  return {
    tick: vi.fn(async () => {}),
    refresh: vi.fn(),
    control: vi.fn(() => false),
    requestEarlyPoll: vi.fn(),
    ...overrides,
  }
}

function installScheduler(service: TaskfeedService, scheduler: ReturnType<typeof fakeScheduler>) {
  const current = internals(service)
  current.scheduler = scheduler as unknown as Scheduler
  current.nextConfig = Date.now() + 60_000
  return current
}

async function settle() {
  for (let index = 0; index < 10; index++) await Promise.resolve()
}

function baseJob(db: ProjectDatabase, id: string, number: number, publication = false) {
  const job = createJob({
    issue: { key: `external:issue-${number}`, repository: "owner/repo", number, title: "Test", url: `https://example.test/issues/${number}` },
    authorization: { id: `evt-${id}`, actor: "maintainer", at: 1 }, priority: 1,
  }, { id, project: db.project, now: 1, selection: { type: "agent", name: "build" }, publication })
  if (!db.insert(job)) throw new Error("Could not insert fixture job")
  return job
}

function seedExecuting(db: ProjectDatabase, id: string, handle: Job["handle"], limit = 1, number = 1) {
  const base = baseJob(db, id, number)
  const executing = change(base, 2, { phase: "executing", attempt: 1, started: 2, workspace,
    request: { id: `request-${id}`, prompt: "Implement", dispatched: true }, ...(handle ? { handle } : {}) })
  if (!db.save(base, executing, limit)) throw new Error("Could not reserve fixture job")
  return executing
}

function seedReview(db: ProjectDatabase, id: string, number: number) {
  const base = baseJob(db, id, number, true)
  const review = change(base, 2, { phase: "review", artifact: { ...artifact, number } })
  if (!db.save(base, review)) throw new Error("Could not seed fixture review")
  return review
}

function seedPublishing(db: ProjectDatabase, id: string, candidate: string) {
  const base = baseJob(db, id, 3, true)
  const executing = change(base, 2, { phase: "executing", attempt: 1, started: 2, workspace,
    request: { id: `request-${id}`, prompt: "Implement", dispatched: true }, handle: { sessionID: "session-publish" } })
  if (!db.save(base, executing, 1)) throw new Error("Could not reserve fixture publication")
  const publishing = change(executing, 3, { phase: "publishing", candidate })
  if (!db.save(executing, publishing)) throw new Error("Could not seed fixture publication")
  return publishing
}

describe("event-driven service wakeups", () => {
  it("coalesces wakes during an active pass into one non-overlapping follow-up", async () => {
    const { service } = await fixture()
    let release!: () => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => { started = resolve })
    let calls = 0
    let active = 0
    let maxActive = 0
    const scheduler = fakeScheduler({
      tick: async () => {
        calls++
        active++
        maxActive = Math.max(maxActive, active)
        try {
          if (calls === 1) {
            started()
            await new Promise<void>((resolve) => { release = resolve })
          }
        } finally { active-- }
      },
    })
    const current = installScheduler(service, scheduler)

    const first = current.tick()
    await firstStarted
    const second = current.tick()
    const third = current.tick()
    expect(calls).toBe(1)
    expect(current.pending).toBe(true)

    release()
    await Promise.all([first, second, third])
    expect(calls).toBe(2)
    expect(maxActive).toBe(1)
    expect(current.pending).toBe(false)
  })

  it("clears timers on stop and skips a queued follow-up", async () => {
    vi.useFakeTimers()
    const { service } = await fixture()
    let release!: () => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => { started = resolve })
    let calls = 0
    const scheduler = fakeScheduler({
      tick: async () => {
        calls++
        if (calls === 1) {
          started()
          await new Promise<void>((resolve) => { release = resolve })
        }
      },
    })
    const current = installScheduler(service, scheduler)
    await service.start()
    expect(vi.getTimerCount()).toBe(2)

    const first = current.tick()
    await firstStarted
    const followup = current.tick()
    const stopping = service.stop()
    release()
    await stopping
    await followup

    expect(calls).toBe(1)
    expect(current.refreshPending).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(calls).toBe(1)
  })

  it("keeps the periodic timer as recovery without events", async () => {
    vi.useFakeTimers()
    const { service } = await fixture()
    const scheduler = fakeScheduler()
    installScheduler(service, scheduler)
    await service.start()

    await vi.advanceTimersByTimeAsync(2_999)
    expect(scheduler.tick).toHaveBeenCalledTimes(2)
    await service.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("serializes refreshNow through an active pass", async () => {
    const { service } = await fixture()
    const current = internals(service)
    current.configHash = "missing"
    const events: string[] = []
    let release!: () => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => { started = resolve })
    let calls = 0
    const scheduler = fakeScheduler({
      tick: async () => {
        calls++
        events.push(`tick${calls}`)
        if (calls === 1) {
          started()
          await new Promise<void>((resolve) => { release = resolve })
          events.push("tick1:end")
        }
      },
      refresh: vi.fn(() => { events.push("refresh") }),
    })
    installScheduler(service, scheduler)
    expect(current.db.lease()).toBe(true)

    const first = current.tick()
    await firstStarted
    const refreshing = service.refreshNow()
    await settle()
    expect(calls).toBe(1)
    expect(scheduler.refresh).not.toHaveBeenCalled()

    release()
    await Promise.all([first, refreshing])
    expect(calls).toBe(2)
    expect(scheduler.refresh).toHaveBeenCalledTimes(1)
    expect(events).toEqual(["tick1", "tick1:end", "refresh", "tick2"])
  })

  it("wakes only for idle events from active handles on the owner scheduler", async () => {
    const primary = await fixture({ globalConcurrency: 2 })
    const current = internals(primary.service)
    expect(current.db.lease()).toBe(true)
    seedExecuting(current.db, "native-job", { sessionID: "session-1" }, 2, 1)
    seedExecuting(current.db, "workflow-job", { rootSessionID: "root-1" }, 2, 2)
    const stale = baseJob(current.db, "stale-job", 9)
    const staleWithHandle = change(stale, 2, { handle: { sessionID: "stale-session" } })
    expect(current.db.save(stale, staleWithHandle)).toBe(true)
    const scheduler = fakeScheduler()
    installScheduler(primary.service, scheduler)

    current.sessionIdle("unrelated-session")
    current.sessionIdle("stale-session")
    await settle()
    expect(scheduler.tick).not.toHaveBeenCalled()

    current.sessionIdle("session-1")
    await settle()
    expect(scheduler.tick).toHaveBeenCalledTimes(1)

    current.sessionIdle("root-1")
    await settle()
    expect(scheduler.tick).toHaveBeenCalledTimes(2)

    const observerDirectory = path.join(primary.root, "observer")
    await mkdir(observerDirectory)
    const observer = await createService(primary.root, primary.canonical, observerDirectory, 2)
    const observerScheduler = fakeScheduler()
    installScheduler(observer, observerScheduler)
    observer.sessionIdle("session-1")
    await settle()
    expect(observerScheduler.tick).not.toHaveBeenCalled()
  })

  it("services an accepted Review control in a follow-up and requests a fresh observation", async () => {
    const { service } = await fixture()
    const current = internals(service)
    expect(current.db.lease()).toBe(true)
    seedReview(current.db, "review-job", 1)
    let release!: () => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => { started = resolve })
    let controlStarted!: () => void
    const controlCalled = new Promise<void>((resolve) => { controlStarted = resolve })
    let calls = 0
    const scheduler = fakeScheduler({
      tick: async () => {
        calls++
        if (calls === 1) {
          started()
          await new Promise<void>((resolve) => { release = resolve })
        }
      },
      control: () => { controlStarted(); return true },
    })
    installScheduler(service, scheduler)

    const first = current.tick()
    await firstStarted
    const request = service.requestControl({ action: "retry", jobID: "review-job" })
    await controlCalled
    expect(scheduler.requestEarlyPoll).toHaveBeenCalledTimes(1)
    expect(calls).toBe(1)

    release()
    await first
    const result = await request
    expect(result.outcome).toBe("succeeded")
    expect(calls).toBe(2)
  })

  it("leaves refused local commands without a wake or early poll", async () => {
    const { service } = await fixture()
    const current = internals(service)
    expect(current.db.lease()).toBe(true)
    seedReview(current.db, "review-job", 1)
    const scheduler = fakeScheduler({ control: vi.fn(() => false) })
    installScheduler(service, scheduler)

    const result = await service.requestControl({ action: "cancel", jobID: "review-job" })
    expect(result.outcome).toBe("refused")
    expect(scheduler.requestEarlyPoll).not.toHaveBeenCalled()
    expect(scheduler.tick).not.toHaveBeenCalled()
  })

  it("runs a follow-up for an adopted publication candidate during an active pass", async () => {
    const { service } = await fixture()
    const current = internals(service)
    expect(current.db.lease()).toBe(true)
    const oldCandidate = "a".repeat(40)
    const newCandidate = "c".repeat(40)
    seedPublishing(current.db, "publish-job", oldCandidate)
    current.backend = {
      workspace: { candidate: async () => ({ sha: newCandidate, unchanged: false, dirty: false }) },
      status: async () => undefined,
    }
    let release!: () => void
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => { started = resolve })
    let calls = 0
    const scheduler = fakeScheduler({
      tick: async () => {
        calls++
        if (calls === 1) {
          started()
          await new Promise<void>((resolve) => { release = resolve })
        }
      },
    })
    installScheduler(service, scheduler)

    const first = current.tick()
    await firstStarted
    const adopting = service.adoptCandidate({
      jobID: "publish-job", expectedHeadSHA: oldCandidate, candidateSHA: newCandidate,
    })
    await settle()
    expect(current.db.get("publish-job")?.candidate).toBe(newCandidate)
    expect(calls).toBe(1)

    release()
    await first
    const snapshot = await adopting
    expect(calls).toBe(2)
    expect(snapshot.jobs.find((job) => job.jobID === "publish-job")?.commitSHA).toBe(newCandidate)
  })
})
