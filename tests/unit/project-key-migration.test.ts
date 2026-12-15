import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { createJob } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import {
  PROJECT_TABLES,
  ProjectDatabase,
  ProjectKeyMigrationError,
  type ProjectKeyMigration,
} from "../../src/storage/database.js"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const workspace = {
  directory: "/existing/worktree", branch: "taskfeed/issue-1", baseBranch: "main",
  baseSHA: "b".repeat(40), strategy: "git", createdAt: 1,
}

function tempDatabase() {
  const root = mkdtempSync(path.join(tmpdir(), "taskfeed-key-migration-"))
  roots.push(root)
  return path.join(root, "v4.sqlite")
}

function intake(number = 1) {
  return {
    issue: {
      key: `github:1#${number}`, repository: "owner/repo", number, title: "Migrated",
      url: `https://github.com/owner/repo/issues/${number}`,
    },
    authorization: { id: `comment:${number}`, actor: "owner", at: 1, command: { actorID: "10", bodyHash: "hash" } },
    priority: 1,
  }
}

function seedLegacyStore(filename: string, oldKey: string) {
  const db = new ProjectDatabase(oldKey, 2, filename)
  db.lease()
  const base = createJob(intake(1), {
    id: "active-job", project: oldKey, now: 1, selection: { type: "agent", name: "build" }, publication: true,
  })
  if (!db.insert(base)) throw new Error("could not insert fixture job")
  const executing = change(base, 2, {
    phase: "executing", attempt: 1, started: 2, workspace,
    request: { id: "request-1", prompt: "Implement", dispatched: true }, handle: { sessionID: "session-1" },
    health: { kind: "unknown", code: "unknown", message: "observing" },
  })
  if (!db.save(base, executing, 2)) throw new Error("could not reserve fixture job")
  db.setSettings({ paused: true })
  const settled = createJob(intake(2), {
    id: "deleted-job", project: oldKey, now: 3, selection: { type: "agent", name: "build" }, publication: false,
  })
  if (!db.insert(settled)) throw new Error("could not insert settled fixture")
  const review = change(settled, 4, {
    phase: "review", artifact: { number: 2, url: "https://example.test/pull/2", sha: "a".repeat(40),
      branch: "taskfeed/issue-2", base: "main" },
  })
  if (!db.save(settled, review)) throw new Error("could not seed review")
  const done = change(review, 5, { phase: "done", outcome: "merged" })
  if (!db.save(review, done)) throw new Error("could not finish fixture")
  const deleted = db.deleteJob({ jobID: "deleted-job", expectedRevision: done.revision, now: 6 })
  if (!deleted.ok) throw new Error("could not seed tombstone")
  db.enqueue({
    id: "00000000-0000-4000-8000-000000000001", project: oldKey, owner: db.owner,
    directory: workspace.directory, expires: Date.now() + 15_000, method: "listRuns",
    input: {}, job: "active-job", revision: executing.revision,
  })
  db.close()
}

describe("canonical project key migration", () => {
  it("atomically moves active reservations, leases, settings, worktrees, tombstones and receipts without re-enqueueing", () => {
    const filename = tempDatabase()
    const oldKey = "legacy-old-key"
    const newKey = "canonical-new-key"
    seedLegacyStore(filename, oldKey)
    const rawBefore = new DatabaseSync(filename)
    const leaseBefore = rawBefore.prepare("SELECT project, owner, expires, global_limit FROM leases WHERE project=?").get(oldKey) as {
      project: string; owner: string; expires: number; global_limit: number
    }
    const jobBefore = JSON.parse(String((rawBefore.prepare("SELECT body FROM jobs WHERE id=?").get("active-job") as { body: string }).body))
    rawBefore.close()

    const migration: ProjectKeyMigration = { checkout: "/checkout/repo", legacyKeys: [oldKey] }
    const migrated = new ProjectDatabase(newKey, 2, filename, migration)
    try {
      expect(migrated.settings()).toEqual({ paused: true })
      const active = migrated.get("active-job")!
      expect(active).toMatchObject({
        project: newKey, id: "active-job", revision: jobBefore.context.revision, reserved: true,
        workspace, request: { id: "request-1", dispatched: true }, handle: { sessionID: "session-1" },
        health: { kind: "unknown", code: "unknown" },
      })
      expect(migrated.capacity()).toMatchObject({ used: 1, projects: 1, ambiguous: 1 })
      expect(migrated.isTombstoned("deleted-job")).toBe(true)
      expect(migrated.consumedReceipts()).toContain("comment:2")
      expect(migrated.issueDeletedAt("github:1#2")).toBe(6)
    } finally { migrated.close(true) }

    const rawAfter = new DatabaseSync(filename)
    try {
      for (const table of PROJECT_TABLES) {
        expect(Number((rawAfter.prepare(`SELECT count(*) AS count FROM ${table} WHERE project=?`).get(oldKey) as { count: number }).count)).toBe(0)
      }
      const leaseAfter = rawAfter.prepare("SELECT project, owner, expires, global_limit FROM leases WHERE project=?").get(newKey)
      expect(leaseAfter).toEqual({
        project: newKey, owner: leaseBefore.owner, expires: leaseBefore.expires, global_limit: leaseBefore.global_limit,
      })
      const jobRow = rawAfter.prepare("SELECT project, body FROM jobs WHERE id=?").get("active-job") as { project: string; body: string }
      expect(jobRow.project).toBe(newKey)
      expect(JSON.parse(jobRow.body).context.project).toBe(newKey)
      const tombstone = rawAfter.prepare("SELECT project, body FROM job_tombstones WHERE job_id=?").get("deleted-job") as { project: string; body: string }
      expect(tombstone.project).toBe(newKey)
      expect(JSON.parse(tombstone.body).project).toBe(newKey)
      const worker = rawAfter.prepare("SELECT project, body FROM worker_calls WHERE id=?").get("00000000-0000-4000-8000-000000000001") as { project: string; body: string }
      expect(worker.project).toBe(newKey)
      expect(JSON.parse(worker.body).project).toBe(newKey)
    } finally { rawAfter.close() }

    // Reopening through either spelling is idempotent: no duplicate rows and no re-enqueue.
    const reopened = new ProjectDatabase(newKey, 2, filename, migration)
    const old = new ProjectDatabase(oldKey, 2, filename)
    try {
      expect(reopened.jobs().map((job) => job.id)).toEqual(["active-job"])
      expect(reopened.jobs()[0]!.reserved).toBe(true)
      expect(old.jobs()).toEqual([])
    } finally {
      reopened.close(true)
      old.close(true)
    }
  })

  it("refuses conflicting state under canonical and legacy keys before changing any project rows", () => {
    const filename = tempDatabase()
    const oldKey = "legacy-old-key"
    const newKey = "canonical-new-key"
    seedLegacyStore(filename, oldKey)
    const target = new ProjectDatabase(newKey, 2, filename)
    target.lease()
    target.setSettings({ paused: false })
    target.close(true)
    const snapshot = () => {
      const raw = new DatabaseSync(filename)
      try {
        return Object.fromEntries(PROJECT_TABLES.map((table) =>
          [table, raw.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()]))
      } finally { raw.close() }
    }
    const before = snapshot()

    let caught: unknown
    try {
      new ProjectDatabase(newKey, 2, filename, { checkout: "/checkout/repo", legacyKeys: [oldKey] })
    } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(ProjectKeyMigrationError)
    const error = caught as ProjectKeyMigrationError
    expect(error.code).toBe("project_key_conflict")
    expect(error.message).toContain("/checkout/repo")
    expect(error.message).toContain(newKey)
    expect(error.message).toContain(oldKey)
    expect(error.message).toContain("settings=1")
    expect(error.message).toContain("jobs=1")
    expect(error.details.target).toMatchObject({ settings: 1 })
    expect(error.details.legacy[0]?.counts).toMatchObject({ jobs: 1, leases: 1, settings: 1 })
    expect(snapshot()).toEqual(before)
  })

  it("refuses multiple legacy buckets and lists their per-table counts", () => {
    const filename = tempDatabase()
    const newKey = "canonical-new-key"
    const first = new ProjectDatabase("legacy-a", 2, filename)
    first.lease()
    first.setSettings({ paused: true })
    first.close(true)
    const second = new ProjectDatabase("legacy-b", 2, filename)
    second.lease()
    second.setSettings({ paused: false })
    second.close(true)

    expect(() => new ProjectDatabase(newKey, 2, filename, {
      checkout: "/checkout/repo", legacyKeys: ["legacy-a", "legacy-b", "legacy-a", newKey],
    })).toThrow(ProjectKeyMigrationError)
    try {
      new ProjectDatabase(newKey, 2, filename, {
        checkout: "/checkout/repo", legacyKeys: ["legacy-a", "legacy-b"],
      })
    } catch (error) {
      const conflict = error as ProjectKeyMigrationError
      expect(conflict.details.legacy.map((entry) => entry.key)).toEqual(["legacy-a", "legacy-b"])
      expect(conflict.message).toContain("settings=1")
    }
  })

  it("keeps independent project keys isolated while issue deduplication stays repository-wide", () => {
    const filename = tempDatabase()
    const first = new ProjectDatabase("clone-a", 1, filename)
    const second = new ProjectDatabase("clone-b", 1, filename)
    try {
      first.lease()
      second.lease()
      const job = createJob(intake(7), {
        id: "first-job", project: "clone-a", now: 1, selection: { type: "agent", name: "build" }, publication: false,
      })
      expect(first.insert(job)).toBe(true)
      expect(first.jobs()).toHaveLength(1)
      expect(second.jobs()).toEqual([])
      expect(second.seen("github:1#7")).toBe(true)
      const duplicate = createJob(intake(7), {
        id: "second-job", project: "clone-b", now: 2, selection: { type: "agent", name: "build" }, publication: false,
      })
      expect(second.insert(duplicate)).toBe(false)
      expect(second.jobs()).toEqual([])
    } finally {
      first.close(true)
      second.close(true)
    }
  })
})
