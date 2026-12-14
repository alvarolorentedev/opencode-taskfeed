import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createJob, type Artifact, type Intake, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { ProjectDatabase, WorkerCall } from "../../src/storage/database.js"

const roots: string[] = []
const databases: ProjectDatabase[] = []
afterEach(async () => {
  for (const database of databases.splice(0)) { try { database.close(true) } catch {} }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const sha = "a".repeat(40)
const artifact: Artifact = { number: 5, sha, url: "https://example.test/pull/5", branch: "task/1", base: "main" }
const workspace = { directory: "/tmp/worktree", branch: "task/1", baseBranch: "main", baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 }

function intake(number = 1, auth = "comment:10"): Intake {
  return {
    issue: { key: `fixture:issue#${number}`, repository: "fixture/repo", number, title: "Test", url: `https://example.test/issues/${number}` },
    authorization: { id: auth, actor: "owner", at: 1, command: { actorID: "10", bodyHash: "hash" } },
    priority: 1,
  }
}

function seed(database: ProjectDatabase, options: { id?: string; number?: number; issue?: string; now?: number } = {}) {
  const base = createJob(intake(options.number ?? 1, options.issue ?? `comment:${options.number ?? 1}`), {
    id: options.id ?? "job-1", project: database.project, now: options.now ?? 1,
    selection: { type: "agent", name: "build" }, publication: true,
  })
  if (!database.insert(base)) throw new Error("could not insert base job")
  return base
}

function settled(database: ProjectDatabase, options: { id?: string; number?: number; issue?: string } = {}): Job {
  const base = seed(database, options)
  const review = change(base, 2, { phase: "review", artifact })
  if (!database.save(base, review)) throw new Error("could not seed review")
  const done = change(review, 3, { phase: "done", outcome: "merged", mergeCommit: sha })
  if (!database.save(review, done)) throw new Error("could not seed settled job")
  return done
}

describe("permanent local job deletion", () => {
  it("deletes only the selected settled job, preserves other projects and operational state, and persists tombstones", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-delete-"))
    roots.push(root)
    const filename = path.join(root, "state.sqlite")
    const dbA = new ProjectDatabase("project-a", 2, filename)
    const dbB = new ProjectDatabase("project-b", 2, filename)
    databases.push(dbA, dbB)
    dbA.lease(); dbB.lease()
    dbA.setSettings({ paused: true })
    dbA.remoteState("github:test", () => ({ body: "kept", result: undefined }))
    const jobA = settled(dbA, { id: "job-delete", number: 1 })
    const otherA = settled(dbA, { id: "job-keep", number: 2 })
    const jobB = settled(dbB, { id: "job-b", number: 10 })
    // Seed additional fencing receipts on the job before deletion.
    const fencingBase = seed(dbA, { id: "job-receipts", number: 3 })
    const review = change(fencingBase, 2, { phase: "review", artifact })
    if (!dbA.save(fencingBase, review)) throw new Error("could not seed fencing review")
    const done = change(review, 3, { phase: "done", outcome: "merged", mergeCommit: sha,
      feedback: { id: "pr-comment:12", actor: "reviewer", at: 4, sha, text: "old rework" },
      commandReceipts: [
        { id: "comment:3", action: "start", actor: "owner", actorID: "10", at: 1, bodyHash: "h" },
        { id: "comment:11", action: "retry", actor: "reviewer", actorID: "20", at: 2, bodyHash: "h" },
      ],
      controls: ["comment:11"], reviews: ["pr-comment:12"], completionReceipts: [{ id: "pr-comment:13", actor: "reviewer", at: 5, sha }],
    })
    if (!dbA.save(review, done)) throw new Error("could not seed fencing job")

    expect(dbA.deleteJob({ jobID: "job-delete", expectedRevision: jobA.revision - 1, now: 10 }))
      .toMatchObject({ ok: false, code: "conflict" })
    expect(dbA.deleteJob({ jobID: "job-delete", expectedRevision: jobA.revision, now: 20 })).toEqual({ ok: true })
    expect(dbA.deleteJob({ jobID: "job-receipts", expectedRevision: done.revision, now: 20 })).toEqual({ ok: true })
    expect(dbA.get("job-delete")).toBeUndefined()
    expect(dbA.get("job-receipts")).toBeUndefined()
    expect(dbA.get("job-keep")).toEqual(otherA)
    expect(dbB.get("job-b")).toEqual(jobB)
    expect(dbA.jobs().map((job) => job.id)).toEqual(["job-keep"])
    expect(dbA.settings()).toEqual({ paused: true })
    expect(dbA.readRemoteState("github:test")).toBe("kept")
    expect(dbA.isTombstoned("job-delete")).toBe(true)
    expect(dbA.isTombstoned("job-receipts")).toBe(true)
    expect(consumedReceiptIDsOf(dbA)).toEqual(expect.arrayContaining([
      "comment:1", "comment:3", "comment:11", "pr-comment:12", "pr-comment:13",
    ]))
    // Stale worker fencing: the row no longer exists so saves and inserts cannot revive it.
    const stale = change(jobA, 2, { archived: true })
    expect(dbA.save(jobA, stale)).toBe(false)
    expect(dbA.insert(jobA)).toBe(false)

    // Restart persistence.
    dbA.close(true); dbB.close(true)
    databases.splice(0, databases.length)
    const reopened = new ProjectDatabase("project-a", 2, filename)
    databases.push(reopened)
    reopened.lease()
    expect(reopened.get("job-delete")).toBeUndefined()
    expect(reopened.isTombstoned("job-delete")).toBe(true)
    expect(reopened.jobs().map((job) => job.id)).toEqual(["job-keep"])
    expect(consumedReceiptIDsOf(reopened)).toEqual(expect.arrayContaining([
      "comment:1", "comment:3", "comment:11", "pr-comment:12", "pr-comment:13",
    ]))
  })

  it("refuses active, ambiguous, unsettled or in-flight jobs and removes disposable worker calls atomically", () => {
    const db = new ProjectDatabase("p", 2, ":memory:")
    databases.push(db)
    db.lease()
    const executed = settled(db, { id: "executing", number: 1 })
    const reviewBase = seed(db, { id: "review", number: 2 })
    const review = change(reviewBase, 2, { phase: "review", artifact })
    expect(db.save(reviewBase, review)).toBe(true)

    const runningBase = seed(db, { id: "running", number: 3 })
    const running = change(runningBase, 2, { phase: "executing", attempt: 1,
      started: 2, workspace, request: { id: "req", prompt: "x", dispatched: true } })
    expect(db.save(runningBase, running, 2)).toBe(true)
    const queued = seed(db, { id: "queued", number: 4 })
    expect(db.deleteJob({ jobID: "running", expectedRevision: running.revision, now: 10 })).toMatchObject({ ok: false, code: "refused" })
    expect(db.deleteJob({ jobID: "queued", expectedRevision: queued.revision, now: 10 })).toMatchObject({ ok: false, code: "refused" })
    expect(db.deleteJob({ jobID: "review", expectedRevision: review.revision, now: 10 })).toMatchObject({ ok: false, code: "refused" })
    const ambiguous = change(executed, 20, { health: { kind: "unknown", code: "unknown", message: "unknown" } })
    expect(db.save(executed, ambiguous)).toBe(true)
    expect(db.deleteJob({ jobID: "executing", expectedRevision: ambiguous.revision, now: 10 })).toMatchObject({ ok: false, code: "refused" })

    const done = settled(db, { id: "done", number: 5 })
    const activeCall = WorkerCall.parse({
      id: "00000000-0000-4000-8000-000000000001", project: "p", owner: db.owner, directory: "/tmp",
      expires: Date.now() + 30_000, method: "listRuns", job: done.id, revision: done.revision,
    })
    db.enqueue(activeCall)
    expect(db.deleteJob({ jobID: done.id, expectedRevision: done.revision, now: Date.now() }))
      .toMatchObject({ ok: false, code: "refused" })

    // Disposable (expired) worker calls do not block and are removed with the job.
    const disposable = WorkerCall.parse({ ...activeCall, id: "00000000-0000-4000-8000-000000000002",
      expires: Date.now() - 1 })
    db.enqueue(disposable)
    expect(db.deleteJob({ jobID: done.id, expectedRevision: done.revision, now: Date.now() + 31_000 })).toEqual({ ok: true })
    expect(db.claim("/tmp")).toBeUndefined()
    expect(() => db.verifyWorker(activeCall)).toThrow(/stale/u)
  })

  it("keeps deletion idempotent and refuses consumed receipt admission while allowing a fresh start for the same issue", () => {
    const db = new ProjectDatabase("p", 1, ":memory:")
    databases.push(db)
    db.lease()
    const done = settled(db, { id: "old-job", number: 1 })
    expect(db.deleteJob({ jobID: done.id, expectedRevision: done.revision, now: 10 })).toEqual({ ok: true })
    expect(db.deleteJob({ jobID: done.id, expectedRevision: done.revision, now: 11 }))
      .toMatchObject({ ok: false, code: "not_found" })
    expect(db.jobs()).toHaveLength(0)

    // Replaying the old start authorization cannot create a job.
    const replay = createJob(intake(1, "comment:1"), { id: "replayed", project: "p", now: 12,
      selection: { type: "agent", name: "build" }, publication: true })
    expect(db.insert(replay)).toBe(false)
    // A new authorized start on the same open issue can create a new job with a new ID.
    const fresh = createJob(intake(1, "comment:99"), { id: "fresh-job", project: "p", now: 13,
      selection: { type: "agent", name: "build" }, publication: true })
    expect(db.insert(fresh)).toBe(true)
    expect(db.jobs().map((job) => job.id)).toEqual(["fresh-job"])
  })
})

function consumedReceiptIDsOf(db: ProjectDatabase): string[] {
  return [...db.consumedReceipts()].sort()
}
