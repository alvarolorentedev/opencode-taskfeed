import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { applyJobEvent, createJob } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const sha = "a".repeat(40)
const merged = "b".repeat(40)
const workspace = { directory: "/tmp/legacy-worktree", branch: "taskfeed/issue-1", baseBranch: "main",
  baseSHA: "c".repeat(40), strategy: "git", createdAt: 1 }
const artifact = { number: 5, url: "https://example.test/pull/5", sha, branch: "taskfeed/issue-1", base: "main" }

function legacy(
  id: string,
  number: number,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id, project: "p", issue: { key: `fixture:issue#${number}`, repository: "fixture/repo", number,
      title: "Legacy", url: `https://example.test/issues/${number}` },
    authorization: { id: `comment:${number}`, actor: "owner", at: 1,
      command: { actorID: "10", bodyHash: "hash" } },
    priority: 1, revision: 4, created: 1, updated: 4, attempt: 1,
    operationGeneration: 2, operationStartedAt: 2, retryEligibleAt: 3,
    selection: { type: "agent", name: "build" }, publication: true, reserved: false,
    reviews: [], controls: [], automaticConflicts: 1,
    ...overrides,
  }
}

function seedStore(filename: string) {
  const setup = new ProjectDatabase("p", 2, filename)
  setup.close(true)
  const raw = new DatabaseSync(filename)
  const receipt = { id: "pr-comment:30", actor: "reviewer", at: 4, sha }
  const rows: Array<[string, Record<string, unknown>]> = [
    ["active", legacy("active", 1, {
      phase: "executing", reserved: true, attempt: 3, operationStartedAt: 10, workspace,
      request: { id: "tf:active:3:run", prompt: "Implement", dispatched: true },
      handle: { runID: "run-active", runRevision: 4 }, previous: { sessionID: "ses-session" },
      recoveries: [{ attempt: 1, requestID: "tf:active:1:run", mode: "confirmed", evidence: "missing", at: 3 }],
      health: { kind: "unknown", code: "execution_unconfirmed", message: "observing" },
      feedback: { id: "pr-comment:29", source: "comment", actor: "reviewer", at: 2, sha, text: "Fix" },
    })],
    ["queued", legacy("queued", 2, {
      phase: "queued", health: { kind: "backoff", code: "retry_scheduled", message: "retry" },
      retry: { failures: 1, due: 100 }, retryEligibleAt: 50,
      commandReceipts: [{ id: "comment:2", action: "start", actor: "owner", actorID: "10", at: 1, bodyHash: "hash" }],
    })],
    ["publishing", legacy("publishing", 3, {
      phase: "publishing", workspace, candidate: sha,
      request: { id: "tf:publishing:1:run", prompt: "Implement", dispatched: true },
      handle: { runID: "run-publish" }, summary: "Summary",
    })],
    ["review-manual", legacy("review-manual", 4, {
      phase: "review", artifact, candidate: sha, completionReceipts: [receipt],
      pendingDelivery: { origin: "manual", receiptID: receipt.id, sha, status: "ready" },
      reviewWindow: { id: "window", openedAt: 3 }, reviewContext: { sha, openedAt: 3 },
      reviewNotice: { marker: "<!-- m -->", windowID: "window", status: "sent", attempts: 1, misses: 0,
        outcome: "Ready", commentID: 7 },
      feedback: { id: "pr-comment:31", source: "comment", actor: "reviewer", at: 3, sha, text: "Again" },
      reviews: ["pr-comment:29"],
    })],
    ["review-automatic", legacy("review-automatic", 5, {
      phase: "review", artifact: { ...artifact, number: 6 }, candidate: sha,
      pendingDelivery: { origin: "automatic", publicationID: "publication-1", sha, pullNumber: 6, status: "uncertain" },
    })],
    ["review-conflict", legacy("review-conflict", 6, {
      phase: "review", artifact: { ...artifact, number: 7 }, completionReceipts: [receipt],
      conflict: { deliveryID: receipt.id, agent: "build", automatic: false, counted: false, failed: false },
    })],
    ["review-conflict-failed", legacy("review-conflict-failed", 9, {
      phase: "review", artifact: { ...artifact, number: 9 }, completionReceipts: [receipt],
      conflict: { deliveryID: receipt.id, agent: "build", automatic: false, counted: false, failed: true },
      health: { kind: "waiting", code: "review_window_unavailable", message: "Temporary review window outage" },
    })],
    ["done-merged", legacy("done-merged", 7, {
      phase: "done", artifact: { ...artifact, number: 8 }, candidate: sha,
      outcome: "merged", mergeCommit: merged, completed: undefined,
      controls: ["comment:71"], completionReceipts: [{ id: "pr-comment:71", actor: "reviewer", at: 5, sha }],
    })],
    ["done-failed", legacy("done-failed", 8, {
      phase: "done", outcome: "failed", archived: true,
      health: { kind: "blocked", code: "execution_failed", message: "failed" },
    })],
  ]
  for (const [id, body] of rows) {
    raw.prepare("INSERT INTO jobs(id, project, issue, body) VALUES (?, 'p', ?, ?)")
      .run(id, String((body.issue as { key: string }).key), JSON.stringify(body))
  }
  // A store already migrated through v6/v7 only needs the snapshot conversion.
  raw.prepare("DELETE FROM schema_migrations").run()
  raw.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (6, 1), (7, 1)").run()
  raw.close()
  return rows
}

describe("legacy store conversion to the authoritative machine snapshot", () => {
  it("converts representative records in place without losing identity, history, worktrees, handles, intents or capacity", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-migration-"))
    try {
      const filename = path.join(root, "v4.sqlite")
      seedStore(filename)
      const database = new ProjectDatabase("p", 2, filename)
      try {
        expect(database.capacity()).toMatchObject({ used: 1, projects: 1, ambiguous: 1 })
        expect(database.get("active")).toMatchObject({
          id: "active", project: "p", attempt: 3, reserved: true, phase: "executing",
          authorization: { id: "comment:1", command: { actorID: "10", bodyHash: "hash" } },
          workspace, request: { id: "tf:active:3:run", dispatched: true }, handle: { runID: "run-active", runRevision: 4 },
          previous: { sessionID: "ses-session" }, recoveries: [{ attempt: 1, requestID: "tf:active:1:run" }],
          feedback: { id: "pr-comment:29" }, health: { kind: "unknown", code: "execution_unconfirmed" },
          ownership: { harness: "opencode", adapter: "workflow", executionID: "exec_active_3",
            requestID: "tf:active:3:run", attempt: 3, at: 10 },
        })
        expect(database.get("queued")?.ownership).toBeUndefined()
        expect(database.get("review-manual")?.ownership).toBeUndefined()
        expect(database.get("queued")).toMatchObject({
          phase: "queued", retry: { failures: 1, due: 100 }, retryEligibleAt: 50,
          commandReceipts: [{ id: "comment:2", action: "start" }],
        })
        expect(database.get("publishing")).toMatchObject({
          phase: "publishing", candidate: sha, workspace, summary: "Summary",
          request: { id: "tf:publishing:1:run", dispatched: true }, handle: { runID: "run-publish" },
        })
        expect(database.get("review-manual")).toMatchObject({
          phase: "review", artifact, candidate: sha, completionReceipts: [{ id: "pr-comment:30" }],
          pendingDelivery: { origin: "manual", receiptID: "pr-comment:30", sha, status: "ready" },
          reviewWindow: { id: "window", openedAt: 3 }, reviewNotice: { marker: "<!-- m -->", status: "sent", commentID: 7 },
          feedback: { id: "pr-comment:31" }, reviews: ["pr-comment:29"],
        })
        expect(database.get("review-automatic")).toMatchObject({
          pendingDelivery: { origin: "automatic", publicationID: "publication-1", sha, pullNumber: 6, status: "uncertain" },
        })
        expect(database.get("review-conflict")).toMatchObject({
          conflict: { deliveryID: "pr-comment:30", agent: "build", automatic: false, counted: false, failed: false },
        })
        const conflictFailed = database.get("review-conflict-failed")!
        expect(conflictFailed).toMatchObject({
          phase: "review", conflict: { failed: true },
          health: { kind: "waiting", code: "review_window_unavailable" },
        })
        const afterWait = applyJobEvent(conflictFailed, {
          type: "WAIT", health: { kind: "waiting", code: "review_window_unavailable", message: "still unavailable" },
        }, 50)
        expect(afterWait?.conflict?.failed).toBe(true)
        expect(database.get("done-merged")).toMatchObject({
          phase: "done", outcome: "merged", mergeCommit: merged, artifact: { number: 8 },
          controls: ["comment:71"], completionReceipts: [{ id: "pr-comment:71" }],
        })
        expect(database.get("done-failed")).toMatchObject({ phase: "done", outcome: "failed", archived: true })
      } finally { database.close(true) }

      const raw = new DatabaseSync(filename)
      try {
        const body = JSON.parse(String(raw.prepare("SELECT body FROM jobs WHERE id='review-manual'").get()!.body)) as Record<string, unknown>
        expect(body).toMatchObject({ version: 1, value: { review: { delivery: "ready", cancellation: "idle" } } })
        expect(body).not.toHaveProperty("phase")
        expect(body.context).not.toHaveProperty("phase")
        expect(raw.prepare("SELECT 1 FROM schema_migrations WHERE version=8").get()).toBeTruthy()
        expect(raw.prepare("SELECT 1 FROM schema_migrations WHERE version=9").get()).toBeTruthy()
        expect(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='jobs_executing'").get()).toBeTruthy()
        expect(raw.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='jobs_reservations'").get()).toBeUndefined()
      } finally { raw.close() }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("rolls back the whole conversion transaction when one legacy record is invalid", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-migration-fail-"))
    try {
      const filename = path.join(root, "v4.sqlite")
      seedStore(filename)
      const raw = new DatabaseSync(filename)
      const invalid = legacy("invalid", 99, { phase: "review" })
      raw.prepare("INSERT INTO jobs(id, project, issue, body) VALUES (?, 'p', ?, ?)")
        .run("invalid", String((invalid.issue as { key: string }).key), JSON.stringify(invalid))
      const before = new Map(raw.prepare("SELECT id, body FROM jobs").all().map((row) =>
        [String(row.id), String(row.body)]))
      raw.close()

      expect(() => new ProjectDatabase("p", 2, filename)).toThrow()

      const check = new DatabaseSync(filename)
      try {
        expect(check.prepare("SELECT 1 FROM schema_migrations WHERE version=8").get()).toBeUndefined()
        for (const row of check.prepare("SELECT id, body FROM jobs").all()) {
          expect(String(row.body)).toBe(before.get(String(row.id)))
        }
        check.prepare("DELETE FROM jobs WHERE id='invalid'").run()
      } finally { check.close() }

      const recovered = new ProjectDatabase("p", 2, filename)
      try {
        expect(recovered.get("review-manual")?.pendingDelivery).toMatchObject({ status: "ready" })
        expect(recovered.get("active")?.reserved).toBe(true)
      } finally { recovered.close(true) }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe("migration v9 execution ownership", () => {
  function v1Document(id: string, provenance: "proven" | "unproven") {
    const base = createJob({
      issue: { key: `fixture:issue#${id}`, repository: "fixture/repo", number: 1, title: "Legacy",
        url: "https://example.test/issues/1" },
      authorization: { id: `comment:${id}`, actor: "owner", at: 1 }, priority: 1,
    }, { id, project: "p", now: 1, selection: { type: "workflow", name: "development" }, publication: false })
    return change(base, 2, {
      phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: provenance === "proven" ? "tf:v1-proven:1:run" : "custom-request", prompt: "Implement", dispatched: true },
      ...(provenance === "proven" ? { handle: { runID: "run-v1", nativeID: "run-v1" } } : {}),
      health: { kind: "unknown", code: "execution_unconfirmed", message: "waiting" },
    })
  }

  it("stamps only rows with legacy provenance, preserves unproven active rows, and rolls back on invalid data", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-ownership-migration-"))
    try {
      const filename = path.join(root, "v4.sqlite")
      const setup = new ProjectDatabase("p", 2, filename)
      setup.close(true)
      const raw = new DatabaseSync(filename)
      const proven = v1Document("v1-proven", "proven")
      const unproven = v1Document("v1-unproven", "unproven")
      const invalid = v1Document("v1-invalid", "proven")
      const document = (job: ReturnType<typeof v1Document>) =>
        ({ version: 1 as const, value: job.value, context: job.context as Record<string, unknown> })
      const invalidDocument = document(invalid)
      invalidDocument.context.ownership = { harness: "", executionID: "", requestID: "", attempt: -1, at: 0 }
      raw.prepare("DELETE FROM schema_migrations WHERE version=9").run()
      raw.prepare("INSERT INTO jobs(id, project, issue, body) VALUES (?, 'p', ?, ?)")
        .run(proven.id, proven.issue.key, JSON.stringify(document(proven)))
      raw.prepare("INSERT INTO jobs(id, project, issue, body) VALUES (?, 'p', ?, ?)")
        .run(unproven.id, unproven.issue.key, JSON.stringify(document(unproven)))
      raw.prepare("INSERT INTO jobs(id, project, issue, body) VALUES (?, 'p', ?, ?)")
        .run(invalid.id, invalid.issue.key, JSON.stringify(invalidDocument))
      const before = new Map(raw.prepare("SELECT id, body FROM jobs").all().map((row) =>
        [String(row.id), String(row.body)]))
      raw.close()

      expect(() => new ProjectDatabase("p", 2, filename)).toThrow()
      const check = new DatabaseSync(filename)
      try {
        expect(check.prepare("SELECT 1 FROM schema_migrations WHERE version=9").get()).toBeUndefined()
        for (const row of check.prepare("SELECT id, body FROM jobs").all()) {
          expect(String(row.body)).toBe(before.get(String(row.id)))
        }
        check.prepare("DELETE FROM jobs WHERE id='v1-invalid'").run()
      } finally { check.close() }

      const migrated = new ProjectDatabase("p", 2, filename)
      try {
        expect(migrated.get("v1-proven")).toMatchObject({
          phase: "executing", reserved: true, attempt: 1, workspace,
          request: { id: "tf:v1-proven:1:run" }, handle: { runID: "run-v1", nativeID: "run-v1" },
          ownership: { harness: "opencode", adapter: "workflow", executionID: "exec_v1-proven_1",
            requestID: "tf:v1-proven:1:run", attempt: 1, at: 2 },
        })
        // An active row without provenance is preserved but never reinterpreted or routed.
        expect(migrated.get("v1-unproven")).toMatchObject({
          phase: "executing", reserved: true, request: { id: "custom-request" }, handle: undefined,
        })
        expect(migrated.get("v1-unproven")?.ownership).toBeUndefined()
      } finally { migrated.close(true) }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
