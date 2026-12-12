import { afterEach, describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { change, createJob, type Artifact, type Job } from "../../src/core/job.js"
import { Scheduler, ActionError, type ExecutionStatus, type Observation, type SchedulePolicy } from "../../src/core/scheduler.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const sha = "a".repeat(40)
const nextSha = "c".repeat(40)
const artifact: Artifact = { number: 2, sha, url: "https://example.test/review/2", branch: "task/1", base: "main" }
const intake = {
  issue: { key: "external:issue", repository: "fixture", title: "Test", url: "https://example.test/issues/1", number: 1 },
  authorization: { id: "evt", actor: "maintainer", at: 1 }, priority: 1,
}
const open: Array<() => void> = []
afterEach(() => { for (const close of open.splice(0).reverse()) close() })

function fixture(database?: ProjectDatabase) {
  const db = database ?? new ProjectDatabase("p", 1, ":memory:")
  db.lease()
  open.push(() => db.close(true))
  let now = 0
  let admitCount = 0
  let authorizeCount = 0
  let admissionError: Error | undefined
  let status: ExecutionStatus = { kind: "active" }
  let publishFails = 0
  let publishCount = 0
  let candidateResult = { sha, unchanged: false, dirty: false }
  let candidateError: Error | undefined
  let dependencyWait: string | undefined
  let observedPull: Observation["pulls"] extends ReadonlyMap<string, infer Pull> ? Pull : never = { kind: "open" }
  let authorized = true
  const feedback: string[] = []
  const policy: SchedulePolicy = { enabled: true, concurrency: 1, publication: true,
    selection: { type: "fixture-engine", name: "work" }, attempts: 2, pollMs: 1 }
  const createScheduler = () => new Scheduler({
    store: db, project: "p", id: () => "job", clock: () => now, policy: () => policy, report: (error) => String(error),
    source: {
      observe: async (jobs) => ({ ready: jobs.length ? [] : [intake], issues: new Map([[intake.issue.key, "open"]]),
        pulls: new Map(jobs.filter((job) => job.artifact).map((job) => [job.id, observedPull])),
        waiting: new Map(dependencyWait ? [[intake.issue.key, dependencyWait]] : []), controls: [] }),
      authorize: async (candidate) => ({ ...candidate, authorization: { ...candidate.authorization, actor: "authorized-maintainer" } }),
      consume: async () => {}, requirements: async () => "Implementation requirements",
    },
    workspace: {
      prepare: async () => ({ directory: "/isolated", branch: artifact.branch, baseBranch: artifact.base,
        baseSHA: "b".repeat(40), strategy: "test", createdAt: 0 }),
      candidate: async () => { if (candidateError) throw candidateError; return candidateResult },
    },
    execution: () => ({
      requestID: (job) => `start-${job.attempt}`,
      admit: async (_job, verify, save) => {
        await verify()
        admitCount++
        if (admissionError) throw admissionError
        save({ runID: `run-${admitCount}` })
        return { runID: `run-${admitCount}` }
      },
      observe: async () => status, cancel: async () => {},
    }),
    delivery: {
      publish: async (job, verify) => {
        publishCount++
        await verify()
        if (publishFails > 0) { publishFails--; throw new ActionError("GitHub PR creation failed") }
        return { ...artifact, sha: job.candidate ?? sha }
      },
      feedback: async (job) => {
        const id = feedback.find((item) => !job.reviews.includes(item))
        return id ? { id, actor: "reviewer", at: now, sha: job.artifact!.sha, text: "Rework" } : undefined
      },
      authorizeFeedback: async (job) => { authorizeCount++; return authorized && Boolean(job.feedback) },
    },
  })
  let scheduler = createScheduler()
  return {
    db, policy, job: () => db.get("job")!,
    tick: async () => { now += 10_000; await scheduler.tick() },
    restart: () => { scheduler = createScheduler() },
    status: (value: ExecutionStatus) => { status = value },
    feedback: (id: string) => { feedback.push(id) },
    authorize: (value: boolean) => { authorized = value },
    failPublication: (times = 1) => { publishFails = times },
    candidate: (value: typeof candidateResult) => { candidateResult = value; candidateError = undefined },
    candidateFails: (error: Error) => { candidateError = error },
    pull: (value: typeof observedPull) => { observedPull = value },
    waitForDependency: (message: string) => { dependencyWait = message },
    admissionFails: (error: Error) => { admissionError = error },
    admitted: () => admitCount,
    authorizedCount: () => authorizeCount,
    published: () => publishCount,
    scheduler: () => scheduler,
    now: () => now,
  }
}

describe("portable scheduling", () => {
  it("authorizes issue intake before inserting one job", async () => {
    const f = fixture()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", authorization: { actor: "authorized-maintainer" } })
    expect(f.admitted()).toBe(1)
  })

  it("publishes the committed Git candidate after successful execution", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success", summary: "Done" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", candidate: sha, artifact: { sha }, reserved: false })
    expect(f.admitted()).toBe(1)
    expect(f.published()).toBe(1)
  })

  it("completes successful execution with no committed changes", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.candidate({ sha: "b".repeat(40), unchanged: true, dirty: false })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "no_change", reserved: false })
    expect(f.published()).toBe(0)
    expect(f.admitted()).toBe(1)
  })

  it("publishes committed changes and reports remaining uncommitted work", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success", summary: "Committed changes" })
    f.candidate({ sha, unchanged: false, dirty: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", candidate: sha, artifact: { sha },
      health: { kind: "waiting", code: "uncommitted_work" } })
    expect(f.job().summary).toContain("only committed changes are published")
    expect(f.admitted()).toBe(1)
  })

  it("keeps completed uncommitted work in publishing until Git has a committed candidate", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.candidate({ sha: "b".repeat(40), unchanged: true, dirty: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", health: { kind: "waiting", code: "uncommitted_work" } })
    expect(f.published()).toBe(0)
    expect(f.admitted()).toBe(1)
  })

  it("retries publication without repeating successful execution, including after restart", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.failPublication()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", candidate: sha, health: { kind: "blocked" } })
    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    f.restart()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", candidate: sha, artifact: { sha } })
    expect(f.admitted()).toBe(1)
    expect(f.published()).toBe(2)
  })

  it("migrates a blocked publication in place and resumes its existing commit without execution", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-migrate-"))
    open.push(() => rmSync(root, { force: true, recursive: true }))
    const filename = path.join(root, "jobs.sqlite")
    const old = new ProjectDatabase("p", 1, filename)
    old.lease()
    const queued = createJob(intake, { id: "job", project: "p", now: 1,
      selection: { type: "agent", name: "build" }, publication: true })
    expect(old.insert(queued)).toBe(true)
    const executing = change(queued, 2, { phase: "executing", attempt: 1, started: 2,
      workspace: { directory: "/existing-worktree", branch: artifact.branch, baseBranch: "main",
        baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 },
      request: { id: "native-request", prompt: "already completed", dispatched: true }, handle: { sessionID: "session" } })
    expect(old.save(queued, executing, 1)).toBe(true)
    const blocked = change(executing, 3, { phase: "publishing", candidate: sha,
      health: { kind: "blocked", code: "action_failed", message: "Legacy scanner blocked this committed candidate" },
      retry: { failures: 2, due: 99_999 } })
    expect(old.save(executing, blocked)).toBe(true)
    old.close(true)

    const raw = new DatabaseSync(filename)
    const body = JSON.parse(String(raw.prepare("SELECT body FROM jobs WHERE id='job'").get()!.body)) as Record<string, unknown>
    body.iterations = 2
    body.autonomous = false
    body.reviewers = ["reviewer"]
    body.policy = { configHash: "legacy" }
    body.publicationIntent = 3
    body.mergeIntent = 3
    raw.prepare("UPDATE jobs SET body=? WHERE id='job'").run(JSON.stringify(body))
    raw.prepare("DELETE FROM schema_migrations WHERE version=5").run()
    raw.close()

    const current = new ProjectDatabase("p", 1, filename)
    const migrated = current.get("job")!
    expect(migrated).toMatchObject({ phase: "publishing", attempt: 1, candidate: sha, workspace: { branch: artifact.branch } })
    expect(migrated.health).toBeUndefined()
    expect(migrated.retry).toBeUndefined()
    const f = fixture(current)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", candidate: sha, artifact: { sha } })
    expect(f.admitted()).toBe(0)
    expect(f.published()).toBe(1)
  })

  it("routes an authorized changes-requested review to execution once at the admission boundary", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("review-1")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "review-1" } })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "review-1" } })
    expect(f.authorizedCount()).toBe(1)
    expect(f.job().reviews).toContain("review-1")
  })

  it("has no artificial limit on distinct explicit review requests", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    for (let index = 1; index <= 5; index++) {
      const currentSHA = index === 1 ? sha : nextSha
      f.feedback(`review-${index}`)
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: `review-${index}` } })
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: `review-${index}` } })
      f.status({ kind: "success" })
      f.candidate({ sha: currentSHA, unchanged: false, dirty: false })
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: currentSHA } })
    }
    expect(f.authorizedCount()).toBe(5)
    expect(f.admitted()).toBe(6)
  })

  it("deduplicates a review that is no longer authorized at the execution boundary", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("review-1")
    await f.tick()
    f.authorize(false)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact })
    expect(f.job().reviews).toContain("review-1")
    expect(f.admitted()).toBe(1)
  })

  it("uses bounded automatic execution retries", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "failure", message: "provider failed", retryable: true })
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "provider failed", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "failed", attempt: 2 })
    expect(f.admitted()).toBe(2)
  })

  it("observes external merge and closure as terminal outcomes", async () => {
    const merged = fixture()
    await merged.tick()
    merged.status({ kind: "success" })
    await merged.tick()
    merged.pull({ kind: "merged", sha: "d".repeat(40) })
    await merged.tick()
    expect(merged.job()).toMatchObject({ phase: "done", outcome: "merged", mergeCommit: "d".repeat(40) })

    const closed = fixture()
    await closed.tick()
    closed.status({ kind: "success" })
    await closed.tick()
    closed.pull({ kind: "closed" })
    await closed.tick()
    expect(closed.job()).toMatchObject({ phase: "done", outcome: "closed" })
  })

  it("retains capacity until provider confirms cancellation", async () => {
    const f = fixture()
    await f.tick()
    expect(f.scheduler().control(f.job(), "cancel")).toBe(true)
    f.status({ kind: "active" })
    await f.tick()
    expect(f.db.capacity().used).toBe(1)
    f.status({ kind: "cancelled" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "cancelled", reserved: false })
    expect(f.db.capacity().used).toBe(0)
  })

  it("keeps dependencies queued without reserving execution capacity", async () => {
    const f = fixture()
    f.waitForDependency("Waiting for prerequisite #9")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", reserved: false, health: { code: "dependency" } })
    expect(f.db.capacity().used).toBe(0)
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
      id: db.project, project: db.project, now: 1, selection: { type: "fixture", name: "build" }, publication: true,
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
