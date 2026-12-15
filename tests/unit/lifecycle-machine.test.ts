import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  applyJobEvent, createJob, JobDocumentSchema, JobRecord, restoreJob, selectCancellation, selectDispatched,
  selectOutcome, selectPendingDeliveryStatus, selectPhase, type Artifact, type Intake, type Job,
  type JobEventInput, type JobStateValue,
} from "../../src/core/job.js"
import { fixtureChange } from "../helpers/job.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const sha = "a".repeat(40)
const nextSha = "c".repeat(40)
const mergedSha = "d".repeat(40)
const workspace = { directory: "/tmp/worktree", branch: "taskfeed/issue-1", baseBranch: "main",
  baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 }
const artifact: Artifact = { number: 7, sha, url: "https://example.test/pull/7", branch: "taskfeed/issue-1", base: "main" }
const intake: Intake = {
  issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Lifecycle",
    url: "https://example.test/issues/1" },
  authorization: { id: "comment:10", actor: "maintainer", at: 1, command: { actorID: "10", bodyHash: "hash" } },
  priority: 1,
}
const ownership = { harness: "fixture" } as const
const base = () => createJob(intake, { id: "job_1", project: "fixture", now: 1,
  selection: { type: "agent", name: "build" }, publication: true })

function apply(job: Job, event: JobEventInput, now = job.updated + 1): Job {
  const next = applyJobEvent(job, event, now)
  if (!next) throw new Error(`Event ${event.type} was ignored`)
  return next
}

function executing(): Job {
  let job: Job = base()
  job = apply(job, { type: "WORKSPACE_PREPARED", workspace }, 2)
  job = apply(job, { type: "RESERVE_EXECUTION", requestID: "tf:job_1:1:run", prompt: "Implement", ownership: ownership }, 3)
  job = apply(job, { type: "EXECUTION_DISPATCHED" }, 4)
  return job
}

function review(automatic = false): Job {
  let job: Job = executing()
  job = apply(job, { type: "HANDLE_RECORDED", handle: { runID: "run-1" } }, 5)
  job = apply(job, { type: "EXECUTION_SUCCEEDED", summary: "Done" }, 6)
  job = apply(job, { type: "PUBLICATION_CANDIDATE_RECORDED", candidate: sha }, 7)
  job = apply(job, { type: "PUBLICATION_COMPLETED", artifact, automatic,
    ...(automatic ? { publicationID: "publication-1" } : {}) }, 8)
  return job
}

describe("authoritative durable job machine", () => {
  it("rejects events that do not apply to the current state instead of patching around them", () => {
    const queued = base()
    expect(applyJobEvent(queued, { type: "EXECUTION_DISPATCHED" }, 2)).toBeUndefined()
    expect(applyJobEvent(queued, { type: "DELIVERY_ATTEMPTED" }, 2)).toBeUndefined()
    expect(applyJobEvent(queued, { type: "PULL_MERGED" }, 2)).toBeUndefined()
    expect(applyJobEvent(queued, { type: "RETRY_REENQUEUED", operationStartedAt: 2 }, 2)).toBeUndefined()
    expect(applyJobEvent(queued, { type: "JOB_ARCHIVED" }, 2)).toBeUndefined()
    expect(applyJobEvent(queued, { type: "WORKSPACE_CLEANED" }, 2)).toBeUndefined()
    expect(applyJobEvent(queued, { type: "CANDIDATE_ADOPTED", candidate: sha }, 2)).toBeUndefined()

    const blocked = apply(queued, { type: "WAIT", health: { kind: "blocked", code: "dependency", message: "waiting" } }, 2)
    expect(applyJobEvent(blocked, { type: "RESERVE_EXECUTION", requestID: "request", prompt: "p", ownership: ownership }, 3)).toBeUndefined()

    const run = executing()
    expect(applyJobEvent(run, { type: "WORKSPACE_PLANNED", plan: { baseBranch: "main" } as never }, 5)).toBeUndefined()
    expect(applyJobEvent(run, { type: "PUBLICATION_NO_CHANGE" }, 5)).toBeUndefined()
    const merged = review(true)
    expect(applyJobEvent(merged, { type: "RETRY_REENQUEUED", operationStartedAt: 20 }, 20)).toBeUndefined()
    expect(applyJobEvent(apply(merged, { type: "DELIVERY_ATTEMPTED" }, 9), { type: "DELIVERY_ATTEMPTED" }, 10)?.pendingDelivery?.status)
      .toBe("uncertain")
    expect(applyJobEvent(apply(merged, { type: "REVIEW_FEEDBACK_ACCEPTED", feedback: {
      id: "pr-comment:20", actor: "reviewer", at: 20, sha, text: "fix" } }, 9),
    { type: "RETRY_CLEARED", operationStartedAt: 21 }, 21)?.phase).toBe("queued")
  })

  it("derives phase, outcome, capacity, delivery, notice and command state from the snapshot", () => {
    let job = review(true)
    expect(job.phase).toBe("review")
    expect(job.reserved).toBe(false)
    expect(job.pendingDelivery).toMatchObject({ origin: "automatic", publicationID: "publication-1", status: "ready" })
    expect(job.request).toMatchObject({ id: "tf:job_1:1:run", dispatched: true })

    job = apply(job, { type: "CANCEL_REQUESTED" }, 9)
    expect(job.phase).toBe("review")
    expect(job.cancellation).toBe(true)
    expect(job.pendingDelivery?.status).toBe("ready")

    job = apply(job, { type: "DELIVERY_ATTEMPTED" }, 10)
    expect(job.pendingDelivery?.status).toBe("uncertain")
    expect(apply(job, { type: "CANCEL_REQUESTED" }, 11).pendingDelivery?.status).toBe("uncertain")

    const accepted = apply(job, { type: "DELIVERY_ACCEPTED",
      health: { kind: "waiting", code: "merge_accepted_observing", message: "observing" } }, 12)
    expect(accepted.pendingDelivery?.status).toBe("accepted")
    const done = apply(accepted, { type: "PULL_MERGED", mergeCommit: mergedSha }, 13)
    expect(done.phase).toBe("done")
    expect(done.outcome).toBe("merged")
    expect(done.pendingDelivery).toBeUndefined()
    expect(done.conflict).toBeUndefined()
    expect(done.cancellation).toBeUndefined()
    expect(applyJobEvent(done, { type: "WAIT", health: { kind: "unknown", code: "x", message: "x" } }, 14)?.phase).toBe("done")
  })

  it("encodes admission, cancellation, delivery and outcome as states without storing legacy mirrors", () => {
    let job = executing()
    expect(job.value).toEqual({ executing: { admission: "dispatched", cancellation: "idle" } })
    expect(job.reserved).toBe(true)
    expect(job.request?.dispatched).toBe(true)
    job = apply(job, { type: "CANCEL_REQUESTED" }, 5)
    expect(job.value).toEqual({ executing: { admission: "dispatched", cancellation: "requested" } })
    expect(job.cancellation).toBe(true)

    const document = JSON.parse(JSON.stringify(review(true))) as Record<string, unknown>
    expect(document).toMatchObject({ version: 1, value: { review: { delivery: "ready", cancellation: "idle" } } })
    expect(document).not.toHaveProperty("phase")
    expect(document).not.toHaveProperty("reserved")
    expect(document).not.toHaveProperty("outcome")
    expect(document).not.toHaveProperty("cancellation")
    const context = document.context as Record<string, unknown>
    expect(context).not.toHaveProperty("phase")
    expect(context).not.toHaveProperty("reserved")
    expect(context).not.toHaveProperty("outcome")
    expect(context).not.toHaveProperty("cancellation")
    expect(context.request).not.toHaveProperty("dispatched")
    expect(context.pendingDelivery).not.toHaveProperty("status")
  })

  it("derives review notice status from its factual fields and requires observation before another merge", () => {
    let job = review()
    job = apply(job, { type: "REVIEW_WINDOW_OPENED",
      reviewWindow: { id: "window", openedAt: 9 }, reviewContext: { sha, openedAt: 9 } }, 9)
    job = apply(job, { type: "REVIEW_NOTICE_UPDATED",
      notice: { marker: "<!-- marker -->", windowID: "window", attempts: 0, misses: 0, outcome: "Ready" } }, 10)
    expect(job.reviewNotice?.status).toBe("pending")
    job = apply(job, { type: "REVIEW_NOTICE_UPDATED",
      notice: { marker: "<!-- marker -->", windowID: "window", attempts: 1, misses: 0, outcome: "Ready" } }, 11)
    expect(job.reviewNotice?.status).toBe("uncertain")
    job = apply(job, { type: "REVIEW_NOTICE_UPDATED",
      notice: { marker: "<!-- marker -->", windowID: "window", attempts: 1, misses: 0, outcome: "Ready", commentID: 42 } }, 12)
    expect(job.reviewNotice?.status).toBe("sent")
    expect(JSON.parse(JSON.stringify(job)).context.reviewNotice).not.toHaveProperty("status")
  })

  it("projects phase, outcome, delivery, dispatch and cancellation from every persisted state", () => {
    const cases: Array<{ value: JobStateValue; phase: string; outcome?: string; delivery?: string;
      dispatched: boolean; cancellation: boolean }> = [
      { value: { queued: "ready" }, phase: "queued", dispatched: true, cancellation: false },
      { value: { queued: "cancelling" }, phase: "queued", dispatched: true, cancellation: true },
      { value: { executing: { admission: "pending", cancellation: "idle" } }, phase: "executing", dispatched: false, cancellation: false },
      { value: { executing: { admission: "dispatched", cancellation: "requested" } }, phase: "executing", dispatched: true, cancellation: true },
      { value: { publishing: "active" }, phase: "publishing", dispatched: true, cancellation: false },
      { value: { publishing: "cancelling" }, phase: "publishing", dispatched: true, cancellation: true },
      { value: { review: { delivery: "awaiting", cancellation: "idle" } }, phase: "review", dispatched: true, cancellation: false },
      { value: { review: { delivery: "ready", cancellation: "requested" } }, phase: "review", delivery: "ready", dispatched: true, cancellation: true },
      { value: { review: { delivery: "uncertain", cancellation: "idle" } }, phase: "review", delivery: "uncertain", dispatched: true, cancellation: false },
      { value: { review: { delivery: "accepted", cancellation: "idle" } }, phase: "review", delivery: "accepted", dispatched: true, cancellation: false },
      { value: { done: "merged" }, phase: "done", outcome: "merged", dispatched: true, cancellation: false },
      { value: { done: "local" }, phase: "done", outcome: "local", dispatched: true, cancellation: false },
      { value: { done: "noChange" }, phase: "done", outcome: "no_change", dispatched: true, cancellation: false },
      { value: { done: "failed" }, phase: "done", outcome: "failed", dispatched: true, cancellation: false },
      { value: { done: "cancelled" }, phase: "done", outcome: "cancelled", dispatched: true, cancellation: false },
      { value: { done: "closed" }, phase: "done", outcome: "closed", dispatched: true, cancellation: false },
      { value: { done: "externalChange" }, phase: "done", outcome: "external_change", dispatched: true, cancellation: false },
    ]
    for (const row of cases) {
      expect(selectPhase(row.value)).toBe(row.phase)
      expect(selectOutcome(row.value)).toBe(row.outcome)
      expect(selectPendingDeliveryStatus(row.value)).toBe(row.delivery)
      expect(selectDispatched(row.value)).toBe(row.dispatched)
      expect(selectCancellation(row.value)).toBe(row.cancellation)
    }
  })

  it("table-drives valid and invalid domain event transitions across lifecycle states", () => {
    const queued = base()
    const blocked = apply(queued, { type: "WAIT", health: { kind: "blocked", code: "dependency", message: "waiting" } }, 2)
    const pendingRun = apply(apply(queued, { type: "WORKSPACE_PREPARED", workspace }, 2),
      { type: "RESERVE_EXECUTION", requestID: "pending-1", prompt: "Implement", ownership: ownership }, 3)
    const run = executing()
    const publishing = apply(run, { type: "HANDLE_RECORDED", handle: { runID: "run-1" } }, 5)
    const publishingJob = apply(publishing, { type: "EXECUTION_SUCCEEDED", summary: "Done" }, 6)
    const manualReview = review(false)
    const automaticReview = review(true)
    const localBase = createJob(intake, { id: "job_local", project: "fixture", now: 1,
      selection: { type: "agent", name: "build" }, publication: false })
    const localRun = apply(apply(localBase, { type: "WORKSPACE_PREPARED", workspace }, 2),
      { type: "RESERVE_EXECUTION", requestID: "local-1", prompt: "Implement", ownership: ownership }, 3)
    const failedDone = apply(run, { type: "EXECUTION_FAILED_EXHAUSTED", retryEligibleAt: 7,
      health: { kind: "blocked", code: "execution_failed", message: "failed" } }, 7)
    const mergedDone = apply(automaticReview, { type: "DELIVERY_ATTEMPTED" }, 9)
    const mergedFinal = apply(mergedDone, { type: "PULL_MERGED", mergeCommit: mergedSha }, 10)
    const conflictReview = fixtureChange(manualReview, 9, {
      conflict: { deliveryID: "publication-1", agent: "build", automatic: true },
    })
    const failedConflictReview = fixtureChange(manualReview, 9, {
      conflict: { deliveryID: "publication-1", agent: "build", automatic: true, failed: true },
      health: { kind: "blocked", code: "conflict_failed", message: "failed" },
    })
    const conflictPublishing = fixtureChange(manualReview, 9, {
      phase: "publishing", candidate: sha,
      conflict: { deliveryID: "publication-1", agent: "build", automatic: true, counted: true },
    })
    const artifactRun = fixtureChange(run, 4, { artifact, candidate: sha })
    const cases: Array<{ name: string; job: Job; event: JobEventInput; expect: (next: Job | undefined) => void }> = [
      { name: "reserve ready execution", job: queued,
        event: { type: "RESERVE_EXECUTION", requestID: "r", prompt: "p", ownership: ownership },
        expect: (next) => expect(next?.value).toEqual({ executing: { admission: "pending", cancellation: "idle" } }) },
      { name: "blocked job cannot reserve capacity", job: blocked,
        event: { type: "RESERVE_EXECUTION", requestID: "r", prompt: "p", ownership: ownership },
        expect: (next) => expect(next).toBeUndefined() },
      { name: "dispatch admitted execution", job: pendingRun,
        event: { type: "EXECUTION_DISPATCHED" },
        expect: (next) => expect(next?.value).toEqual({ executing: { admission: "dispatched", cancellation: "idle" } }) },
      { name: "duplicate dispatch ignored", job: run,
        event: { type: "EXECUTION_DISPATCHED" },
        expect: (next) => expect(next).toBeUndefined() },
      { name: "successful publication-enabled execution", job: run,
        event: { type: "EXECUTION_SUCCEEDED" },
        expect: (next) => expect(next?.phase).toBe("publishing") },
      { name: "successful local-only execution", job: localRun,
        event: { type: "EXECUTION_SUCCEEDED" },
        expect: (next) => expect(next?.outcome).toBe("local") },
      { name: "exhausted execution fails without artifact", job: run,
        event: { type: "EXECUTION_FAILED_EXHAUSTED", retryEligibleAt: 8,
          health: { kind: "blocked", code: "execution_failed", message: "failed" } },
        expect: (next) => expect(next?.outcome).toBe("failed") },
      { name: "exhausted rework returns to review", job: artifactRun,
        event: { type: "EXECUTION_FAILED_EXHAUSTED", retryEligibleAt: 8,
          health: { kind: "blocked", code: "execution_failed", message: "failed" } },
        expect: (next) => expect(next).toMatchObject({ phase: "review", outcome: undefined }) },
      { name: "no-change publication", job: publishingJob,
        event: { type: "PUBLICATION_NO_CHANGE" },
        expect: (next) => expect(next?.outcome).toBe("no_change") },
      { name: "publication conflict validation failure latches failed", job: conflictPublishing,
        event: { type: "PUBLICATION_CONFLICT_FAILED", health: { kind: "blocked", code: "conflict_failed", message: "bad" } },
        expect: (next) => expect(next?.conflict?.failed).toBe(true) },
      { name: "delivery attempt from awaiting review is invalid", job: manualReview,
        event: { type: "DELIVERY_ATTEMPTED" },
        expect: (next) => expect(next).toBeUndefined() },
      { name: "delivery attempt from ready review", job: automaticReview,
        event: { type: "DELIVERY_ATTEMPTED" },
        expect: (next) => expect(selectPendingDeliveryStatus(next!.value)).toBe("uncertain") },
      { name: "delivery accepted", job: apply(automaticReview, { type: "DELIVERY_ATTEMPTED" }, 9),
        event: { type: "DELIVERY_ACCEPTED", health: { kind: "waiting", code: "merge_accepted_observing", message: "observing" } },
        expect: (next) => expect(selectPendingDeliveryStatus(next!.value)).toBe("accepted") },
      { name: "review completion authorization", job: manualReview,
        event: { type: "REVIEW_COMPLETION_AUTHORIZED",
          completion: { id: "pr-comment:30", actor: "reviewer", at: 9, sha } },
        expect: (next) => expect(selectPendingDeliveryStatus(next!.value)).toBe("ready") },
      { name: "review feedback accepted", job: manualReview,
        event: { type: "REVIEW_FEEDBACK_ACCEPTED",
          feedback: { id: "pr-comment:31", actor: "reviewer", at: 9, sha, text: "fix" } },
        expect: (next) => expect(next?.phase).toBe("queued") },
      { name: "confirmed conflict schedules dedicated execution", job: conflictReview,
        event: { type: "REVIEW_CONFLICT_SCHEDULED" },
        expect: (next) => expect(next?.phase).toBe("queued") },
      { name: "failed conflict cannot auto-schedule", job: failedConflictReview,
        event: { type: "REVIEW_CONFLICT_SCHEDULED" },
        expect: (next) => expect(next).toBeUndefined() },
      { name: "merged PR closes review", job: automaticReview,
        event: { type: "PULL_MERGED", mergeCommit: mergedSha },
        expect: (next) => expect(next?.outcome).toBe("merged") },
      { name: "PULL_MERGED without artifact is invalid", job: publishingJob,
        event: { type: "PULL_MERGED" },
        expect: (next) => expect(next).toBeUndefined() },
      { name: "eligible failed done job re-enqueues", job: failedDone,
        event: { type: "RETRY_REENQUEUED", operationStartedAt: 20 },
        expect: (next) => expect(next?.phase).toBe("queued") },
      { name: "merged done job with artifact cannot re-enqueue", job: mergedFinal,
        event: { type: "RETRY_REENQUEUED", operationStartedAt: 20 },
        expect: (next) => expect(next).toBeUndefined() },
      { name: "workspace cleanup is only valid in done", job: run,
        event: { type: "WORKSPACE_CLEANED" },
        expect: (next) => expect(next).toBeUndefined() },
      { name: "done job can be archived", job: failedDone,
        event: { type: "JOB_ARCHIVED" },
        expect: (next) => expect(next?.archived).toBe(true) },
    ]
    for (const row of cases) {
      const next = applyJobEvent(row.job, row.event, 30)
      try { row.expect(next) } catch (error) {
        throw new Error(`Case "${row.name}" failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  })

  it("keeps JobRecord compatibility parsing for both the durable snapshot and the flat projection", () => {
    const job = base()
    const flat = Object.fromEntries(Object.entries(job).filter(([key]) => key !== "version"))
    const parsed = JobRecord.parse(flat) as Record<string, unknown>
    expect(parsed).toMatchObject({ id: "job_1", phase: "queued", reserved: false, outcome: undefined })
    expect(parsed).not.toHaveProperty("value")
    expect(JobRecord.parse(job.document())).toMatchObject({
      version: 1, value: { queued: "ready" }, context: { id: "job_1" },
    })
    expect(() => JobRecord.parse({ ...flat, reserved: true })).toThrow()
  })

  it("keeps conflict failure latched through transient health waits until an explicit retry", () => {
    let job = fixtureChange(review(false), 9, {
      conflict: { deliveryID: "publication-1", agent: "build", automatic: true, failed: true },
      health: { kind: "blocked", code: "conflict_failed", message: "Conflict failed" },
      retryEligibleAt: 9,
    })
    expect(job.conflict?.failed).toBe(true)
    const waited = apply(job, { type: "WAIT", health: { kind: "waiting", code: "review_window_unavailable", message: "retry" } }, 10)
    expect(waited.conflict?.failed).toBe(true)
    expect(applyJobEvent(waited, { type: "REVIEW_CONFLICT_SCHEDULED" }, 11)).toBeUndefined()
    const retried = apply(waited, { type: "RETRY_CLEARED", operationStartedAt: 12 }, 12)
    expect(retried.conflict?.failed).toBe(false)
    expect(apply(retried, { type: "REVIEW_CONFLICT_SCHEDULED" }, 13).phase).toBe("queued")
  })

  it("retries due work only after its persisted due time and reopens eligible failed or cancelled done jobs", () => {
    let job = executing()
    job = apply(job, { type: "EXECUTION_FAILED_RETRY",
      health: { kind: "backoff", code: "retry_scheduled", message: "failed" },
      retry: { failures: 1, due: 1_000 }, retryEligibleAt: 100 }, 100)
    expect(job.phase).toBe("queued")
    expect(applyJobEvent(job, { type: "RESERVE_EXECUTION", requestID: "r2", prompt: "p", ownership: ownership }, 999)).toBeUndefined()
    const retried = apply(job, { type: "RESERVE_EXECUTION", requestID: "r2", prompt: "p", ownership: ownership }, 1_000)
    expect(retried.phase).toBe("executing")
    expect(retried.attempt).toBe(2)
    expect(retried.retry).toEqual({ failures: 1, due: 1_000 })

    const failed = apply(apply(executing(), { type: "EXECUTION_FAILED_EXHAUSTED", retryEligibleAt: 20,
      health: { kind: "blocked", code: "execution_failed", message: "failed" } }, 20), { type: "JOB_ARCHIVED" }, 21)
    expect(failed).toMatchObject({ phase: "done", outcome: "failed", archived: true })
    const requeued = apply(failed, { type: "RETRY_REENQUEUED", operationStartedAt: 22, control: "retry-1" }, 22)
    expect(requeued).toMatchObject({ phase: "queued", archived: false })
    expect(requeued.outcome).toBeUndefined()
    expect(requeued.controls).toContain("retry-1")

    const cancelled = apply(base(), { type: "CANCEL_COMPLETE" }, 2)
    expect(cancelled.outcome).toBe("cancelled")
    expect(apply(cancelled, { type: "RETRY_REENQUEUED", operationStartedAt: 3 }, 3).phase).toBe("queued")
  })

  it("round-trips the versioned snapshot through SQLite restart and rejects unsupported shapes", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-machine-"))
    try {
      const filename = path.join(root, "state.sqlite")
      const database = new ProjectDatabase("fixture", 1, filename)
      database.lease()
      const job = apply(review(true), { type: "DELIVERY_ATTEMPTED" }, 9)
      expect(database.insert(job)).toBe(true)
      database.close(true)

      const reopened = new ProjectDatabase("fixture", 1, filename)
      try {
        reopened.lease()
        const loaded = reopened.get("job_1")!
        expect(loaded).toMatchObject({ phase: "review", pendingDelivery: { origin: "automatic", status: "uncertain" } })
        expect(loaded.value).toEqual(job.value)
        expect(loaded.context).toEqual(job.context)
        expect(reopened.capacity()).toMatchObject({ used: 0, ambiguous: 0 })

        const restored = restoreJob(loaded.value, loaded.context)
        expect(restored.context).toEqual(job.context)
        expect(restored.phase).toBe("review")
        expect(() => restoreJob({ review: { delivery: "awaiting", cancellation: "idle" } },
          { ...loaded.context, extra: true })).toThrow()
        expect(() => JobDocumentSchema.parse({ version: 2, value: loaded.value, context: loaded.context })).toThrow()
      } finally { reopened.close(true) }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("keeps capacity on the authoritative executing state across projects and releases only on terminal transition", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-capacity-"))
    try {
      const filename = path.join(root, "state.sqlite")
      const first = new ProjectDatabase("first", 1, filename)
      const second = new ProjectDatabase("second", 1, filename)
      first.lease(); second.lease()
      const jobA = createJob({ ...intake, issue: { ...intake.issue, key: "fixture:issue#a" } },
        { id: "a", project: "first", now: 1, selection: { type: "agent", name: "build" }, publication: true })
      const jobB = createJob({ ...intake, issue: { ...intake.issue, key: "fixture:issue#b" } },
        { id: "b", project: "second", now: 1, selection: { type: "agent", name: "build" }, publication: true })
      expect(first.insert(jobA)).toBe(true)
      expect(second.insert(jobB)).toBe(true)
      const runA = apply(jobA, { type: "RESERVE_EXECUTION", requestID: "a1", prompt: "x", ownership: ownership }, 2)
      const runB = apply(jobB, { type: "RESERVE_EXECUTION", requestID: "b1", prompt: "x", ownership: ownership }, 2)
      expect(first.save(jobA, runA, 1)).toBe(true)
      expect(second.save(jobB, runB, 1)).toBe(false)
      expect(first.capacity()).toMatchObject({ used: 1, projects: 1, ambiguous: 0 })
      const cancelled = apply(runA, { type: "CANCEL_REQUESTED" }, 4)
      expect(first.save(runA, cancelled)).toBe(true)
      expect(first.capacity().used).toBe(1)
      const finished = apply(cancelled, { type: "CANCEL_COMPLETE" }, 5)
      expect(first.save(cancelled, finished)).toBe(true)
      expect(first.capacity().used).toBe(0)
      expect(second.capacity().used).toBe(0)
      first.close(true); second.close(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
