import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { change, createJob, type Artifact, type Job } from "../../src/core/job.js"
import { Scheduler, ActionError, type ExecutionStatus, type Observation, type SchedulePolicy } from "../../src/core/scheduler.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { projectJob } from "../../src/runtime/projection.js"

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
  let mergeMode: "merged" | "rejected" | "unknown" = "merged"
  let mergeRequests = 0
  let candidateResult = { sha, unchanged: false }
  let candidateError: Error | undefined
  let publicationRecovery: { kind: "published"; artifact: Artifact } | { kind: "partial" | "absent" | "unknown" } = { kind: "unknown" }
  let publishCalls = 0
  let dependencyWait: string | undefined
  let observedPull: Observation["pulls"] extends ReadonlyMap<string, infer Pull> ? Pull : never = { kind: "open" }
  let observationFails = false
  let observationGate: Promise<void> | undefined
  let releaseObservation: (() => void) | undefined
  const policy: SchedulePolicy = { enabled: true, concurrency: 1, publication: true, autonomous: true,
    selection: { type: "fixture-engine", name: "work" }, attempts: 2, iterations: 3, pollMs: 1 }
  const createScheduler = () => new Scheduler({
    store: db, project: "p", id: () => "job", clock: () => now, policy: () => policy, report: (error) => String(error),
    source: {
      observe: async (jobs) => {
        if (observationGate) await observationGate
        if (observationFails) throw new Error("GitHub observation is unavailable")
        return { ready: jobs.length ? [] : [intake], issues: new Map([[intake.issue.key, "open"]]),
          pulls: new Map(jobs.filter((job) => job.artifact).map((job) => [job.id, observedPull])),
          waiting: new Map(dependencyWait ? [[intake.issue.key, dependencyWait]] : []), controls: [] }
      },
      authorize: async (candidate) => candidate, consume: async () => {},
      requirements: async () => "Implementation requirements",
    },
    workspace: {
      prepare: async () => ({ directory: "/isolated", branch: artifact.branch, baseBranch: artifact.base,
        baseSHA: "b".repeat(40), strategy: "test", createdAt: 0 }),
      candidate: async () => { if (candidateError) throw candidateError; return candidateResult },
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
      recoverPublication: async () => publicationRecovery,
      publish: async (job, verify) => {
        publishCalls++
        await verify()
        if (publishFails) throw new ActionError("deterministic publication check failed")
        return { ...artifact, sha: job.candidate ?? sha }
      },
      feedback: async () => feedback ? { id: "feedback", actor: "reviewer", at: now, sha, text: "Rework" } : undefined,
      authorizeFeedback: async () => feedback,
      merge: async (_job, verify) => {
        if (!approved) return false
        await verify()
        mergeRequests++
        if (mergeMode === "unknown") return { kind: "unknown" }
        if (mergeMode === "rejected") return false
        merge = true
        return { sha }
      },
    },
  })
  let scheduler = createScheduler()
  return {
    db, scheduler, policy, job: () => db.get("job")!,
    tick: async () => { now += 10_000; await scheduler.tick() },
    restart: () => { scheduler = createScheduler() },
    holdObservation: () => { observationGate = new Promise((resolve) => { releaseObservation = resolve }) },
    releaseObservation: () => { observationFails = false; releaseObservation?.(); releaseObservation = undefined; observationGate = undefined },
    status: (value: ExecutionStatus) => { status = value },
    loseAdmission: () => { admissionError = new Error("response lost"); status = { kind: "unknown" } },
    feedback: () => { feedback = true },
    approved: () => { approved = true },
    failPublication: () => { publishFails = true },
    recoverAs: (value: typeof publicationRecovery) => { publicationRecovery = value },
    candidate: (value: typeof candidateResult) => { candidateResult = value; candidateError = undefined },
    candidateFails: (error: Error) => { candidateError = error },
    mergeMode: (mode: typeof mergeMode) => { mergeMode = mode },
    pull: (value: typeof observedPull) => { observedPull = value },
    failObservation: () => { observationFails = true },
    resumeObservation: () => { observationFails = false },
    publishCount: () => publishCalls,
    mergeRequestCount: () => mergeRequests,
    waitForDependency: (message: string) => { dependencyWait = message },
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

  it("keeps a job with an unpublished local prerequisite queued without reserving capacity", async () => {
    const f = fixture()
    f.waitForDependency("Waiting for prerequisite #9")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", reserved: false, health: { kind: "waiting", code: "dependency" } })
    expect(f.db.capacity().used).toBe(0)
    expect(f.admitted()).toBe(0)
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
    expect(f.job()).toMatchObject({ phase: "review", health: { kind: "blocked", code: "execution_failed" }, artifact, feedback: { id: "feedback" }, reserved: false })
    expect(f.admitted()).toBe(3)
    expect(f.merged()).toBe(false)
    expect(projectJob(f.job())).toMatchObject({ phase: "review", status: "blocked", pullRequestURL: artifact.url })
    expect(f.scheduler.control(f.job(), "retry")).toBe(true)
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "feedback" }, artifact })
    f.status({ kind: "active" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", reserved: true, artifact })
    expect(f.admitted()).toBe(4)
  })

  it("keeps exhausted rework in review when GitHub observation is still pending after restart", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", artifact, feedback: { id: "feedback" } })

    f.restart()
    f.status({ kind: "failure", retryable: false })
    f.holdObservation()
    const pending = f.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.job()).toMatchObject({ phase: "review", health: { kind: "blocked", code: "execution_failed" }, artifact,
      feedback: { id: "feedback" }, reserved: false })
    expect(f.db.capacity().used).toBe(0)
    f.releaseObservation()
    await pending
  })

  it("records a confirmed PR merge after stopping active rework", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", artifact })

    f.pull({ kind: "merged", sha })
    f.status({ kind: "active" })
    await f.tick()
    f.status({ kind: "cancelled" })
    await f.tick()

    expect(f.job()).toMatchObject({ phase: "done", outcome: "merged", mergeCommit: sha, artifact, reserved: false })
    expect(f.db.capacity().used).toBe(0)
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

  it("retains publishing with no candidate and publishes the repaired worktree on retry", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.candidateFails(new ActionError("The worktree has uncommitted changes"))
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", reserved: false, health: { kind: "blocked", code: "candidate_unavailable" } })
    expect(f.job().candidate).toBeUndefined()
    expect(f.db.capacity().used).toBe(0)
    f.candidate({ sha: "c".repeat(40), unchanged: false })
    expect(f.scheduler.control(f.job(), "retry")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", candidate: "c".repeat(40), artifact: { sha: "c".repeat(40) } })
    expect(f.admitted()).toBe(1)
  })

  it("completes no-change recovery without publishing or re-admitting execution", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.candidateFails(new ActionError("The worktree has uncommitted changes"))
    await f.tick()
    f.candidate({ sha: "b".repeat(40), unchanged: true })
    expect(f.scheduler.control(f.job(), "retry")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "no_change", reserved: false })
    expect(f.publishCount()).toBe(0)
    expect(f.admitted()).toBe(1)
  })

  it("cancels after confirmed partial publication without retrying publication or removing artifacts", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.failPublication()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", publicationIntent: expect.any(Number), candidate: sha })
    expect(f.scheduler.control(f.job(), "cancel")).toBe(true)
    f.recoverAs({ kind: "partial" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "cancelled", candidate: sha, workspace: { branch: artifact.branch } })
    expect(f.job().artifact).toBeUndefined()
    expect(f.job().publicationIntent).toBeUndefined()
    expect(f.publishCount()).toBe(1)
  })

  it("clears a definitively rejected merge so current review feedback can start rework", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.approved()
    f.mergeMode("rejected")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact })
    expect(f.job().mergeIntent).toBeUndefined()
    f.feedback()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "feedback" } })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "feedback" } })
    expect(f.admitted()).toBe(2)
  })

  it("reconciles a lost merge response to merged without another request", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.approved()
    f.mergeMode("unknown")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", mergeIntent: expect.any(Number) })
    f.feedback()
    f.mergeMode("merged")
    f.pull({ kind: "merged", sha })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "merged" })
    expect(f.admitted()).toBe(1)
    expect(f.mergeRequestCount()).toBe(1)
  })

  it("holds review feedback while merge outcome is still uncertain", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.approved()
    f.mergeMode("unknown")
    await f.tick()
    f.feedback()
    f.failObservation()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", mergeIntent: expect.any(Number), health: { kind: "unknown" } })
    expect(f.admitted()).toBe(1)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", mergeIntent: expect.any(Number) })
    f.mergeMode("rejected")
    f.resumeObservation()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "feedback" } })
    expect(f.job().mergeIntent).toBeUndefined()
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
