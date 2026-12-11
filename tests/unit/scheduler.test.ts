import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { change, createJob, type Artifact, type Job } from "../../src/core/job.js"
import { Scheduler, ActionError, type ExecutionStatus, type SchedulePolicy } from "../../src/core/scheduler.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const sha = "a".repeat(40)
const artifact: Artifact = { number: 2, sha, url: "https://example.test/review/2", branch: "task/1", base: "main" }
const intake = {
  issue: { key: "external:issue", repository: "fixture", title: "Test", url: "https://example.test/issues/1", number: 1 },
  authorization: { id: "evt", actor: "maintainer", at: 1 }, priority: 1,
}
const open: Array<() => void> = []
afterEach(() => { for (const close of open.splice(0).reverse()) close() })

function fixture() {
  const db = new ProjectDatabase("p", 1, ":memory:")
  db.lease()
  open.push(() => db.close(true))
  let now = 0
  let admissionError: Error | undefined
  let admitCount = 0
  let status: ExecutionStatus = { kind: "active" }
  let feedback = false
  let merge = false
  let approved = false
  let publishFails = false
  const policy: SchedulePolicy = { enabled: true, concurrency: 1, publication: true, autonomous: true,
    selection: { type: "fixture-engine", name: "work" }, attempts: 2, iterations: 3, pollMs: 1 }
  const scheduler = new Scheduler({
    store: db, project: "p", id: () => "job", clock: () => now, policy: () => policy, report: (error) => String(error),
    source: {
      observe: async (jobs) => ({ ready: jobs.length ? [] : [intake], issues: new Map([[intake.issue.key, "open"]]),
        pulls: new Map(), waiting: new Map(), controls: [] }),
      authorize: async (candidate) => candidate, consume: async () => {},
      requirements: async () => "Implementation requirements",
    },
    workspace: {
      prepare: async () => ({ directory: "/isolated", branch: artifact.branch, baseBranch: artifact.base,
        baseSHA: "b".repeat(40), strategy: "test", createdAt: 0 }),
      candidate: async () => ({ sha, unchanged: false }),
    },
    execution: () => ({
      validate: async () => undefined, requestID: (job) => `start-${job.attempt}`,
      admit: async (_job, verify, save) => {
        await verify()
        admitCount++
        if (admissionError) throw admissionError
        save({ runID: "fixture-run" })
        return { runID: "fixture-run" }
      },
      observe: async () => status, cancel: async () => {},
    }),
    delivery: {
      recoverPublication: async () => undefined,
      publish: async (_job, verify) => {
        await verify()
        if (publishFails) throw new ActionError("deterministic publication check failed")
        return artifact
      },
      feedback: async () => feedback ? { id: "feedback", actor: "reviewer", at: now, sha, text: "Rework" } : undefined,
      authorizeFeedback: async () => feedback,
      merge: async (_job, verify) => {
        if (!approved) return false
        await verify()
        merge = true
        return { sha }
      },
    },
  })
  return {
    db, scheduler, policy, job: () => db.get("job")!,
    tick: async () => { now += 10_000; await scheduler.tick() },
    status: (value: ExecutionStatus) => { status = value },
    loseAdmission: () => { admissionError = new Error("response lost"); status = { kind: "unknown" } },
    feedback: () => { feedback = true },
    approved: () => { approved = true },
    failPublication: () => { publishFails = true },
    admitted: () => admitCount,
    merged: () => merge,
  }
}

describe("portable scheduling with independent fixture adapters", () => {
  it("uses the same lifecycle for an unknown provider and source and releases capacity before publication", async () => {
    const f = fixture()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", reserved: true })
    f.status({ kind: "success" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact, reserved: false })
    expect(f.db.capacity().used).toBe(0)
    await f.tick()
    expect(f.merged()).toBe(false)
    f.approved()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "merged" })
  })

  it("does not duplicate ambiguous execution or release capacity on a cancellation request", async () => {
    const f = fixture()
    f.loseAdmission()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", health: { kind: "unknown" } })
    expect(f.scheduler.control(f.job(), "retry")).toBe(false)
    expect(f.scheduler.control(f.job(), "cancel", "command-1")).toBe(true)
    await f.tick()
    expect(f.db.capacity().used).toBe(1)
    expect(f.admitted()).toBe(1)
    f.status({ kind: "cancelled" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "cancelled" })
    expect(f.db.capacity().used).toBe(0)
  })

  it("retains the open reviewed artifact on exhausted rework, with no autonomous merge or replacement", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback()
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", retryable: true })
    await f.tick()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", health: { kind: "blocked" }, artifact, reserved: false })
    expect(f.admitted()).toBe(3)
    expect(f.merged()).toBe(false)
  })

  it("requires autonomous merge at admission and in the current policy", async () => {
    const f = fixture()
    f.policy.autonomous = false
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.policy.autonomous = true
    f.approved()
    await f.tick()
    expect(f.job().phase).toBe("review")
    expect(f.merged()).toBe(false)
  })

  it("retries a repaired publication without an additional provider admission", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.failPublication()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", candidate: sha, health: { kind: "blocked" } })
    expect(f.scheduler.control(f.job(), "retry")).toBe(true)
    await f.tick()
    expect(f.admitted()).toBe(1)
  })
})

describe("SQLite ownership", () => {
  it("atomically reserves across projects and rejects a former scheduler after takeover", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-db-"))
    open.push(() => rmSync(root, { force: true, recursive: true }))
    const filename = path.join(root, "jobs.sqlite")
    const first = new ProjectDatabase("first", 1, filename)
    const second = new ProjectDatabase("second", 1, filename)
    const replacement = new ProjectDatabase("first", 1, filename)
    open.push(() => first.close(), () => second.close(), () => replacement.close())
    expect(first.lease()).toBe(true)
    expect(second.lease()).toBe(true)
    expect(replacement.lease()).toBe(false)
    const make = (db: ProjectDatabase): Job => createJob({ ...intake, issue: { ...intake.issue, key: db.project } }, {
      id: db.project, project: db.project, now: 1, selection: { type: "fixture", name: "build" },
      publication: true, autonomous: false,
    })
    const a = make(first), b = make(second)
    expect(first.insert(a)).toBe(true)
    expect(second.insert(b)).toBe(true)
    expect(first.save(a, change(a, 2, { phase: "executing" }), 1)).toBe(true)
    expect(second.save(b, change(b, 2, { phase: "executing" }), 1)).toBe(false)
    expect(replacement.lease(Date.now() + 21_000)).toBe(true)
    const active = first.get(a.id)!
    expect(first.save(active, change(active, 3, { phase: "done", outcome: "cancelled" }))).toBe(false)
    expect(replacement.capacity().used).toBe(1)
  })
})
