import { afterEach, describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createJob, type Artifact, type CommandReceipt, type CompletionReceipt, type Intake, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { ORPHAN_RECOVERY_CODE, retireOrphan } from "../../src/core/controls.js"
import { Provider } from "../../src/executors/provider.js"
import { Scheduler, ActionError, type ExecutionStatus, type Observation, type SchedulePolicy } from "../../src/core/scheduler.js"
import { conflictPrompt } from "../../src/core/review.js"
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
  const admittedJobs: string[] = []
  let authorizeCount = 0
  let admissionError: Error | undefined
  let beforeAdmit: (() => void) | undefined
  let status: ExecutionStatus = { kind: "active" }
  let publishFails = 0
  let publishCount = 0
  let publishRetryable = false
  let noticeFailure = false
  let duringPublish: (() => void) | undefined
  let feedbackError: Error | undefined
  let feedbackCount = 0
  let beforeFeedback: (() => void) | undefined
  let conflictReplaceable = true
  let duringMerge: (() => void) | undefined
  let requirementsCount = 0
  let observeCount = 0
  let observeError: Error | undefined
  let wakeCount = 0
  let completion: CompletionReceipt | undefined
  let completionAuthorized = true
  let mergeResult: import("../../src/core/scheduler.js").MergeResult = { kind: "merged" }
  let mergeCount = 0
  const mergeSHAs: string[] = []
  const executionSelections: Job["selection"][] = []
  const admittedSelections: Job["selection"][] = []
  let candidateResult = { sha, unchanged: false, dirty: false }
  let candidateError: Error | undefined
  let candidateCount = 0
  let prepareError: Error | undefined
  let prepareFailures = 0
  const syncedRevisions: string[] = []
  let candidateCapacity: number | undefined
  let dependencyWait: string | undefined
  let issueState: "open" | "closed" = "open"
  let intakeCandidate: Intake = intake
  let forceIntake = false
  let startAuthorizationError: Error | undefined
  let observedPull: Observation["pulls"] extends ReadonlyMap<string, infer Pull> ? Pull : never = { kind: "open", sha }
  let authorized = true
  let commandControls: Observation["controls"] = []
  let controlAuthorization: boolean | Error = true
  let commandRejections: Observation["rejections"] = []
  const feedback: string[] = []
  const notices: Array<{ marker: string; outcome: string; windowID: string }> = []
  const policy: SchedulePolicy = { enabled: true, concurrency: 1, publication: true, deliveryMode: "manual",
    selection: { type: "fixture-engine", name: "work" }, conflictAgent: "build", attempts: 2, pollMs: 1 }
  const createScheduler = () => new Scheduler({
    store: db, project: "p", id: () => "job", clock: () => now, policy: () => policy, report: (error) => String(error),
    ownership: () => ({ harness: "fixture", instance: "test-runtime" }),
    wake: () => { wakeCount++ },
    source: {
      observe: async (jobs) => {
        observeCount++
        if (observeError) throw observeError
        return { ready: !jobs.length || forceIntake ? [intakeCandidate] : [], issues: new Map([
          [intake.issue.key, issueState], ...jobs.map((job) => [job.issue.key, issueState] as const),
        ]),
          pulls: new Map(jobs.filter((job) => job.artifact).map((job) => [job.id, observedPull])),
          waiting: new Map(dependencyWait ? [[intake.issue.key, dependencyWait]] : []), controls: commandControls, rejections: commandRejections }
      },
      authorize: async (candidate) => {
        if (startAuthorizationError) throw startAuthorizationError
        return { ...candidate, authorization: { ...candidate.authorization, actor: "authorized-maintainer" } }
      },
      authorizeStart: async () => true,
      authorizeControl: async () => {
        if (controlAuthorization instanceof Error) throw controlAuthorization
        return controlAuthorization
      },
      requirements: async () => { requirementsCount++; return "Implementation requirements" },
    },
    workspace: {
      prepare: async () => {
        if (prepareFailures > 0) {
          prepareFailures--
          throw prepareError
        }
        return { directory: "/isolated", branch: artifact.branch, baseBranch: artifact.base,
          baseSHA: "b".repeat(40), strategy: "test", createdAt: 0 }
      },
      syncRevision: async (job) => { if (job.artifact) syncedRevisions.push(job.artifact.sha) },
      prepareConflict: async (_job, saveTarget) => { saveTarget("d".repeat(40)) },
      validateConflict: async () => {},
      canReplaceConflict: async () => conflictReplaceable,
      candidate: async () => {
        candidateCount++
        candidateCapacity = db.capacity().used
        if (candidateError) throw candidateError
        return candidateResult
      },
    },
    execution: (selection) => {
      executionSelections.push(selection)
      return ({
      requestID: (job, attempt = job.attempt) => `start-${attempt}`,
      admit: async (job, verify, save) => {
        const hook = beforeAdmit
        beforeAdmit = undefined
        hook?.()
        await verify()
        admittedSelections.push(selection)
        admitCount++
        admittedJobs.push(job.id)
        if (admissionError) throw admissionError
        save({ runID: `run-${admitCount}` })
        return { runID: `run-${admitCount}` }
      },
      observe: async () => status, cancel: async () => {},
      })
    },
    delivery: {
      publish: async (job, verify) => {
        publishCount++
        const hook = duringPublish
        duringPublish = undefined
        hook?.()
        await verify()
        if (publishFails > 0) { publishFails--; throw new ActionError("GitHub PR creation failed", publishRetryable) }
        return { ...artifact, ...(job.artifact ? { number: job.artifact.number, url: job.artifact.url,
          branch: job.artifact.branch, base: job.artifact.base } : {}), sha: job.candidate ?? sha }
      },
      feedback: async (job) => {
        feedbackCount++
        const hook = beforeFeedback
        beforeFeedback = undefined
        hook?.()
        if (feedbackError) throw feedbackError
        const id = feedback.find((item) => !job.reviews.includes(item))
        return id ? { id, actor: "reviewer", at: now, sha: job.artifact!.sha, text: "Rework" } : undefined
      },
      authorizeFeedback: async (job) => { authorizeCount++; return authorized && Boolean(job.feedback) },
      completion: async (job) => completion && !job.completionReceipts?.some((item) => item.id === completion!.id) ? completion : undefined,
      authorizeCompletion: async (_job, receipt) => completionAuthorized && receipt.id === completion?.id,
      merge: async (_job, sha, verify) => {
        await verify()
        mergeCount++
        mergeSHAs.push(sha)
        const hook = duringMerge
        duringMerge = undefined
        hook?.()
        return mergeResult
      },
      openReviewWindow: async () => now,
      notifyReview: async (job, marker, outcome) => {
        if (noticeFailure) throw new Error("Comment API unavailable")
        notices.push({ marker, outcome, windowID: job.reviewWindow!.id })
        return notices.length
      },
      findReviewNotice: async (_job, marker) => notices.find((notice) => notice.marker === marker) ? 1 : undefined,
    },
  })
  let scheduler = createScheduler()
  return {
    db, policy, job: () => db.get("job")!,
    tick: async (advance = 10_000) => { now += advance; await scheduler.tick() },
    observeCount: () => observeCount,
    observeFails: (error?: Error) => { observeError = error },
    wakes: () => wakeCount,
    poll: async () => { scheduler.refresh(); return scheduler.poll(policy) },
    restart: () => { scheduler = createScheduler() },
    status: (value: ExecutionStatus) => { status = value },
    feedback: (id: string) => { feedback.push(id) },
    authorize: (value: boolean) => { authorized = value },
    failPublication: (times = 1, retryable = false) => { publishFails = times; publishRetryable = retryable },
    candidate: (value: typeof candidateResult) => { candidateResult = value; candidateError = undefined },
    candidateFails: (error: Error) => { candidateError = error },
    prepareFails: (error: Error, times = 1) => { prepareError = error; prepareFailures = times },
    publication: (value: boolean) => { policy.publication = value },
    deliveryMode: (value: "manual" | "automatic") => { policy.deliveryMode = value },
    noticeFailure: (value: boolean) => { noticeFailure = value },
    issue: (value: "open" | "closed") => { issueState = value },
    intakeCandidate: (value: Intake) => { intakeCandidate = value; forceIntake = true },
    startAuthorizationFails: (error?: Error) => { startAuthorizationError = error },
    pull: (value: typeof observedPull) => { observedPull = value },
    waitForDependency: (message: string) => { dependencyWait = message },
    admissionFails: (error: Error) => { admissionError = error },
    beforeAdmit: (hook: () => void) => { beforeAdmit = hook },
    admitted: () => admitCount,
    admittedJobs: () => admittedJobs,
    authorizedCount: () => authorizeCount,
    published: () => publishCount,
    candidateInspections: () => candidateCount,
    syncedRevisions: () => syncedRevisions,
    capacityAtCandidate: () => candidateCapacity,
    feedbackChecks: () => feedbackCount,
    feedbackFails: (error: Error) => { feedbackError = error },
    beforeFeedback: (hook: () => void) => { beforeFeedback = hook },
    conflictReplaceable: (value: boolean) => { conflictReplaceable = value },
    duringPublish: (hook: () => void) => { duringPublish = hook },
    duringMerge: (hook: () => void) => { duringMerge = hook },
    complete: (id = "pr-comment:complete-1", shaValue = sha) => { completion = { id, sha: shaValue, actor: "reviewer", at: now + 1 } },
    authorizeCompletion: (value: boolean) => { completionAuthorized = value },
    mergeResult: (value: import("../../src/core/scheduler.js").MergeResult) => { mergeResult = value },
    control: (value: Observation["controls"][number]) => { commandControls = [value] },
    authorizeControl: (value: boolean | Error) => { controlAuthorization = value },
    rejectComment: (message: string, receipt?: NonNullable<Job["commandReceipts"]>[number], renewReview = false) => {
      commandRejections = [{ jobID: "job", id: receipt?.id ?? "pr-comment:bad", message, ...(receipt ? { receipt } : {}), ...(renewReview ? { renewReview: true } : {}) }]
    },
    merges: () => mergeCount,
    mergeSHAs: () => mergeSHAs,
    notices: () => notices,
    executionSelections: () => executionSelections,
    admittedSelections: () => admittedSelections,
    requirementsCount: () => requirementsCount,
    seedQueued: (id: string, number: number) => db.insert(createJob({ ...intake,
      issue: { ...intake.issue, key: `external:issue-${number}`, number } },
    { id, project: "p", now, selection: policy.selection, publication: true })),
    seedPublishing: (id: string, number: number) => {
      const base = createJob({ ...intake, issue: { ...intake.issue, key: `external:issue-${number}`, number } },
        { id, project: "p", now, selection: policy.selection, publication: true })
      if (!db.insert(base)) throw new Error("Could not insert test publication job")
      const running = change(base, now + 1, { phase: "executing", attempt: 1, started: now + 1,
        workspace: { directory: `/isolated/${number}`, branch: `task/${number}`, baseBranch: "main",
          baseSHA: "b".repeat(40), strategy: "test", createdAt: now },
        request: { id: `request-${number}`, prompt: "preserve candidate", dispatched: true }, handle: { runID: `run-${number}` } })
      if (!db.save(base, running, policy.concurrency)) throw new Error("Could not reserve test execution job")
      const publishing = change(running, now + 2, { phase: "publishing", candidate: sha })
      if (!db.save(running, publishing)) throw new Error("Could not create test publication job")
      return publishing
    },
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

  it("recovers an automatic exact-SHA delivery intent after restart without re-executing", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    await f.tick()
    f.status({ kind: "success", summary: "Done" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha },
      pendingDelivery: { origin: "automatic", sha, pullNumber: 2, status: "ready" } })
    expect(f.job().reviewWindow).toBeUndefined()
    const publicationID = f.job().pendingDelivery?.publicationID
    f.restart()
    await f.tick()
    expect(f.job().pendingDelivery).toMatchObject({ origin: "automatic", publicationID, sha, status: "accepted" })
    expect(f.mergeSHAs()).toEqual([sha])
    expect(f.admitted()).toBe(1)
    expect(f.published()).toBe(1)
    expect(f.notices()).toHaveLength(0)
    f.pull({ kind: "merged", sha })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "merged", automaticConflicts: 0 })
  })

  it("does not retroactively auto-deliver an existing manual review", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    expect(f.job().pendingDelivery).toBeUndefined()
    f.deliveryMode("automatic")
    await f.tick()
    expect(f.merges()).toBe(0)
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, reviewWindow: { id: expect.any(String) } })
    expect(f.notices()).toHaveLength(1)
  })

  it("switches an unsent automatic intent to a fresh manual review without merging", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.deliveryMode("manual")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "delivery_mode_changed" } })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.merges()).toBe(0)
    expect(f.notices()).toHaveLength(1)
    f.complete("manual-after-mode-change", sha)
    await f.tick()
    expect(f.mergeSHAs()).toEqual([sha])
  })

  it("cancellation prevents an unsent automatic authorization from dispatching", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    expect(f.job().pendingDelivery?.origin).toBe("automatic")
    expect(f.scheduler().control(f.job(), "cancel")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, health: { code: "operation_cancelled" } })
    expect(f.job().cancellation).toBeUndefined()
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.merges()).toBe(0)
  })

  it("cancelling queued rework returns the existing PR to Review and preserves its workspace", async () => {
    const f = fixture()
    await f.tick()
    const workspace = f.job().workspace
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("queued-rework")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "queued-rework" }, artifact: { sha } })
    expect(f.scheduler().control(f.job(), "cancel")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, health: { code: "operation_cancelled" } })
    expect(f.job().workspace).toEqual(workspace)
    expect(f.job().feedback).toBeUndefined()
    expect(f.job().cancellation).toBeUndefined()
  })

  it("cancelling executing rework waits for provider inactivity and preserves its local changes", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const workspace = f.job().workspace
    f.feedback("executing-rework")
    await f.tick()
    f.status({ kind: "active" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "executing-rework" }, reserved: true })
    expect(f.scheduler().control(f.job(), "cancel")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", cancellation: true, reserved: true })
    expect(f.db.capacity().used).toBe(1)
    f.status({ kind: "cancelled" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, reserved: false,
      health: { code: "operation_cancelled" } })
    expect(f.job().workspace).toEqual(workspace)
    expect(f.job().cancellation).toBeUndefined()
  })

  it("rejects a cancellation created before a retried operation began", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "failure", message: "Initial attempt failed", retryable: false })
    await f.tick()
    const failed = f.job()
    expect(failed).toMatchObject({ phase: "done", outcome: "failed" })
    const oldCancel: CommandReceipt = { id: "comment:old-cancel", action: "cancel", actor: "maintainer",
      actorID: "1", at: failed.operationStartedAt! + 3_000, bodyHash: "old-body", generation: failed.operationGeneration }

    expect(f.scheduler().control(failed, "retry")).toBe(true)
    const retried = f.job()
    expect(retried.operationStartedAt).toBeGreaterThan(oldCancel.at)
    expect(f.scheduler().control(retried, "cancel", oldCancel.id, oldCancel)).toBe(false)
    expect(f.job().cancellation).toBeUndefined()
  })

  it("rejects stale cancellation and retry receipts after an operation is replaced", async () => {
    const f = fixture()
    await f.tick()
    const current = f.job()
    const replaced = change(current, f.now() + 1, { operationGeneration: current.operationGeneration + 1,
      operationStartedAt: f.now() })
    expect(f.db.save(current, replaced)).toBe(true)
    const stale: CommandReceipt = { id: "comment:stale-cancel", action: "cancel", actor: "maintainer",
      actorID: "1", at: f.now() + 2_000, bodyHash: "old-body", generation: current.operationGeneration }
    expect(f.scheduler().control(replaced, "cancel", stale.id, stale)).toBe(false)
    expect(f.job().cancellation).toBeUndefined()

    const retryFixture = fixture()
    await retryFixture.tick()
    retryFixture.status({ kind: "success" })
    await retryFixture.tick()
    const published = retryFixture.job()
    const now = retryFixture.now()
    const failed = change(published, now + 1, { operationGeneration: published.operationGeneration + 1,
      operationStartedAt: now, retryEligibleAt: now, health: { kind: "blocked", code: "execution_failed", message: "Failed" } })
    expect(retryFixture.db.save(published, failed)).toBe(true)
    const oldRetry: CommandReceipt = { id: "comment:old-retry", action: "retry", actor: "maintainer",
      actorID: "1", at: now + 3_000, bodyHash: "old-body", generation: published.operationGeneration }
    expect(retryFixture.scheduler().control(failed, "retry", oldRetry.id, oldRetry)).toBe(false)
    expect(retryFixture.job().phase).toBe("review")
    expect(retryFixture.job().health?.code).toBe("execution_failed")
  })

  it("adopts a publication that completed before cancellation without authorizing automatic delivery", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("rework-before-publication-cancel")
    await f.tick()
    await f.tick()
    f.status({ kind: "success" })
    f.candidate({ sha: nextSha, unchanged: false, dirty: false })
    f.failPublication(1, true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", candidate: nextSha, artifact: { sha } })
    const publicationAttempts = f.published()
    f.deliveryMode("automatic")
    f.pull({ kind: "open", sha })
    expect(f.scheduler().control(f.job(), "cancel")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, candidate: nextSha,
      health: { code: "operation_cancelled" } })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(publicationAttempts).toBe(2)
    expect(f.published()).toBe(publicationAttempts)
    f.pull({ kind: "open", sha: nextSha })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha }, candidate: nextSha,
      health: { code: "publication_recovered" } })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.merges()).toBe(0)
  })

  it("does not auto-deliver an old revision after a failed automatic-mode rework", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.mergeResult({ kind: "rejected", message: "Required checks are pending" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "automatic_delivery_rejected" } })
    f.feedback("failed-rework")
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Provider confirmed failure", retryable: false })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "execution_failed" }, artifact: { sha } })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.merges()).toBe(1)
    f.mergeResult({ kind: "merged" })
    f.complete("explicit-after-failed-rework", sha)
    await f.tick()
    expect(f.mergeSHAs()).toEqual([sha, sha])
  })

  it("invalidates an automatic intent when an external PR head is adopted", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.pull({ kind: "open", sha: nextSha })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha }, health: { code: "external_head_adopted" } })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.merges()).toBe(0)
    await f.tick()
    expect(f.notices().at(-1)?.outcome).toContain("changed outside Taskfeed")
  })

  it("keeps automatic delivery independent of reviewer notification failure", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    f.noticeFailure(true)
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.mergeResult({ kind: "merged" })
    await f.tick()
    expect(f.mergeSHAs()).toEqual([sha])
    expect(f.notices()).toHaveLength(0)
  })

  it("retries automatic conflict resolution with its dedicated agent and persisted limit", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    f.policy.attempts = 1
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const originalPublication = f.job().pendingDelivery?.publicationID
    f.mergeResult({ kind: "conflict", message: "GitHub confirmed a conflict" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", conflict: { automatic: true, counted: false, agent: "build" } })
    await f.tick()
    f.candidate({ sha: nextSha, unchanged: false, dirty: false })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", conflict: { counted: true }, automaticConflicts: 1 })
    expect(f.admittedSelections().at(-1)).toEqual({ type: "agent", name: "build" })
    expect(f.job().selection).toEqual({ type: "fixture-engine", name: "work" })
    f.status({ kind: "success", summary: "Resolved conflict" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha },
      pendingDelivery: { origin: "automatic", sha: nextSha, status: "ready" }, automaticConflicts: 1 })
    expect(f.job().pendingDelivery?.publicationID).not.toBe(originalPublication)
    f.pull({ kind: "open", sha: nextSha })
    f.restart()
    f.mergeResult({ kind: "conflict", message: "GitHub confirmed the next conflict" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "automatic_conflict_exhausted" }, automaticConflicts: 1 })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.job().conflict).toBeUndefined()
    expect(f.admittedSelections()).toEqual([
      { type: "fixture-engine", name: "work" }, { type: "agent", name: "build" },
    ])
    await f.tick()
    expect(f.notices().at(-1)?.outcome).toContain("exhausted 1 automatic conflict resolutions")
  })

  it("releases execution capacity before inspecting the publication candidate", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success", summary: "Done" })
    await f.tick()
    expect(f.capacityAtCandidate()).toBe(0)
    expect(f.job()).toMatchObject({ phase: "review", reserved: false })
  })

  it("retries candidate inspection without restarting completed execution", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.candidateFails(new Error("Git inspection failed"))
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", reserved: false, health: { code: "action_failed" } })
    expect(f.admitted()).toBe(1)
    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    f.candidate({ sha, unchanged: false, dirty: false })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha } })
    expect(f.admitted()).toBe(1)
  })

  it("backs off a transient workspace Git timeout instead of blocking before an agent starts", async () => {
    const f = fixture()
    f.prepareFails(new ActionError("git status --porcelain=v1 exited with 124: command timed out after 20000ms", true))
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", health: { kind: "backoff", code: "retry_scheduled" },
      retry: { failures: 1 } })
    expect(f.admitted()).toBe(0)

    await f.tick()
    expect(f.admitted()).toBe(1)
    expect(f.job()).toMatchObject({ phase: "executing" })
    expect(f.job().health).toBeUndefined()
  })

  it("exhausts a transient workspace Git timeout with an actionable diagnostic", async () => {
    const f = fixture()
    f.policy.attempts = 1
    const message = "git status --porcelain=v1 --untracked-files=all exited with 124: command timed out after 20000ms"
    f.prepareFails(new ActionError(message, true))
    await f.tick()
    expect(f.admitted()).toBe(0)
    expect(f.job()).toMatchObject({ phase: "queued", health: { kind: "blocked", code: "action_failed" } })
    expect(f.job().retry).toBeUndefined()
    expect(f.job().health?.message).toContain("git status --porcelain=v1")
    expect(f.job().health?.message).toContain("124")
  })

  it("completes publication-disabled work locally without inspecting Git", async () => {
    const f = fixture()
    f.publication(false)
    await f.tick()
    f.status({ kind: "success", summary: "Local implementation" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "local", reserved: false })
    expect(f.candidateInspections()).toBe(0)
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
    expect(f.job().summary).toContain("it was not included in the committed candidate")
    expect(f.admitted()).toBe(1)
  })

  it("reconciles an interrupted rework publication when the PR head is the recorded candidate", async () => {
    const f = fixture()
    const publishing = f.seedPublishing("remote-head-recovery", 2)
    const recovered = () => f.db.get("remote-head-recovery")!
    const previousArtifact = { ...artifact, branch: "task/2" }
    const interrupted = change(publishing, f.now() + 1, {
      artifact: previousArtifact, candidate: nextSha,
      completionReceipts: [{ id: "old-completion", sha, actor: "reviewer", at: 1 }],
    })
    expect(f.db.save(publishing, interrupted)).toBe(true)
    f.candidate({ sha: nextSha, unchanged: false, dirty: false })
    f.pull({ kind: "open", sha: nextSha })
    await f.tick()
    expect(recovered()).toMatchObject({ phase: "review", candidate: nextSha, artifact: { sha: nextSha, branch: "task/2" } })
    expect(f.published()).toBe(1)
    expect(f.admitted()).toBe(0)
    expect(f.merges()).toBe(0)
    f.complete("fresh-completion", nextSha)
    await f.tick()
    expect(recovered().completionReceipts?.map((receipt) => receipt.id)).toEqual(["old-completion", "fresh-completion"])
    expect(f.merges()).toBe(1)
  })

  it("adopts a Taskfeed candidate observed after the job already returned to Review for a fresh manual decision", async () => {
    const f = fixture()
    const publishing = f.seedPublishing("late-publication-observation", 2)
    const previousArtifact = { ...artifact, branch: "task/2" }
    const staleReview = change(publishing, f.now() + 1, {
      phase: "review", artifact: previousArtifact, candidate: nextSha,
      handle: { runID: "rework-run" }, request: { id: "rework-request", prompt: "rework", dispatched: true },
      reviews: ["pr-comment:rework"],
    })
    expect(f.db.save(publishing, staleReview)).toBe(true)
    f.pull({ kind: "open", sha: nextSha })
    await f.tick()
    const adopted = f.db.get("late-publication-observation")!
    expect(adopted).toMatchObject({ phase: "review", artifact: { sha: nextSha }, candidate: nextSha,
      health: { code: "publication_recovered" } })
    expect(adopted.handle).toBeUndefined()
    expect(adopted.request).toBeUndefined()
    expect(adopted.pendingDelivery).toBeUndefined()
    expect(adopted.workspace).toEqual(staleReview.workspace)
    expect(adopted.operationGeneration).toBe(staleReview.operationGeneration + 1)
    expect(f.admitted()).toBe(0)
    await f.tick()
    expect(f.notices()).toHaveLength(1)
    expect(f.notices()[0]?.outcome).toContain("rework")
  })

  it("does not automatically deliver a candidate merely because it appears while already in Review", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    const publishing = f.seedPublishing("late-automatic-publication", 2)
    const staleReview = change(publishing, f.now() + 1, {
      phase: "review", artifact: { ...artifact, branch: "task/2" }, candidate: nextSha,
      handle: { runID: "rework-run" }, request: { id: "rework-request", prompt: "rework", dispatched: true },
      pendingDelivery: { origin: "automatic", publicationID: "previous-publication", sha, pullNumber: artifact.number, status: "ready" },
    })
    expect(f.db.save(publishing, staleReview)).toBe(true)
    f.pull({ kind: "open", sha: nextSha })
    await f.tick()
    const adopted = f.db.get("late-automatic-publication")!
    expect(adopted).toMatchObject({ phase: "review", artifact: { sha: nextSha }, health: { code: "publication_recovered" } })
    expect(adopted.handle).toBeUndefined()
    expect(adopted.request).toBeUndefined()
    expect(adopted.pendingDelivery).toBeUndefined()
    expect(adopted.workspace).toEqual(staleReview.workspace)
    expect(f.merges()).toBe(0)
    f.restart()
    await f.tick()
    expect(f.mergeSHAs()).toEqual([])
    expect(f.admitted()).toBe(0)
  })

  it("authorizes automatic delivery only after successful Publishing-phase reconciliation", async () => {
    const f = fixture()
    f.deliveryMode("automatic")
    const publishing = f.seedPublishing("publishing-recovery-auto", 2)
    const recovered = () => f.db.get("publishing-recovery-auto")!
    const previousArtifact = { ...artifact, branch: "task/2" }
    const interrupted = change(publishing, f.now() + 1, { artifact: previousArtifact, candidate: nextSha })
    expect(f.db.save(publishing, interrupted)).toBe(true)
    f.pull({ kind: "open", sha: nextSha })
    f.candidate({ sha: nextSha, unchanged: false, dirty: false })
    await f.tick()
    expect(recovered()).toMatchObject({ phase: "review", artifact: { sha: nextSha },
      pendingDelivery: { origin: "automatic", sha: nextSha, status: "ready" } })
    expect(f.published()).toBe(1)
    expect(f.admitted()).toBe(0)
    await f.tick()
    expect(f.mergeSHAs()).toEqual([nextSha])
  })

  it("adopts an externally updated review revision and opens a fresh actionable window", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete("completion-a", sha)
    f.mergeResult({ kind: "uncertain", message: "Merge response was lost" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, pendingDelivery: { status: "uncertain" } })
    expect(f.job().completionReceipts?.map((receipt) => receipt.id)).toEqual(["completion-a"])

    f.pull({ kind: "open", sha: nextSha })
    f.complete("completion-b", nextSha)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha } })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.job().health).toMatchObject({ code: "external_head_adopted" })
    expect(f.job().completionReceipts?.map((receipt) => receipt.id)).toEqual(["completion-a"])
    expect(f.merges()).toBe(1)
    expect(f.admitted()).toBe(1)

    f.mergeResult({ kind: "merged" })
    await f.tick()
    expect(f.job().completionReceipts?.map((receipt) => receipt.id)).toEqual(["completion-a", "completion-b"])
    expect(f.merges()).toBe(2)
    expect(f.job()).toMatchObject({ pendingDelivery: { receiptID: "completion-b", status: "accepted" } })
  })

  it("recovers a Review job blocked by pull_head_changed through normal observation", async () => {
    const f = fixture()
    const publishing = f.seedPublishing("blocked-review", 2)
    const blocked = change(publishing, f.now() + 1, {
      phase: "review", artifact: { ...artifact, number: 2, branch: "task/2" },
      health: { kind: "blocked", code: "pull_head_changed", message: "Previously blocked" },
    })
    expect(f.db.save(publishing, blocked)).toBe(true)
    f.pull({ kind: "open", sha: nextSha })
    await f.tick()
    expect(f.db.get("blocked-review")).toMatchObject({ phase: "review", artifact: { sha: nextSha } })
    expect(f.db.get("blocked-review")?.health).toMatchObject({ code: "external_head_adopted" })
    expect(f.merges()).toBe(0)
    expect(f.admitted()).toBe(0)
  })

  it("starts authorized rework from the adopted PR revision", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.pull({ kind: "open", sha: nextSha })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha } })
    expect(f.admitted()).toBe(1)

    f.feedback("rework-b")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { sha: nextSha } })
    await f.tick()
    expect(f.syncedRevisions()).toEqual([nextSha])
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { sha: nextSha } })
    expect(f.admitted()).toBe(2)
  })

  it("adopts an unexpected PR head while preserving the unpublished candidate", async () => {
    const f = fixture()
    const publishing = f.seedPublishing("unexpected-remote-head", 2)
    const interrupted = change(publishing, f.now() + 1, {
      artifact: { ...artifact, branch: "task/2" }, candidate: nextSha,
    })
    expect(f.db.save(publishing, interrupted)).toBe(true)
    f.pull({ kind: "open", sha: "d".repeat(40) })
    await f.tick()
    expect(f.db.get("unexpected-remote-head")).toMatchObject({
      phase: "review", health: { kind: "waiting", code: "external_head_adopted" },
    })
    expect(f.db.get("unexpected-remote-head")?.candidate).toBeUndefined()
    expect(f.published()).toBe(0)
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

  it("returns clean unchanged rework directly to Review without republishing", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    expect(f.published()).toBe(1)
    f.feedback("review-1")
    await f.tick()
    await f.tick()
    expect(f.job().phase).toBe("executing")
    f.status({ kind: "success", summary: "No additional changes" })
    f.candidate({ sha: "b".repeat(40), unchanged: true, dirty: false })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact, summary: "No additional changes" })
    expect(f.published()).toBe(1)
    expect(f.admitted()).toBe(2)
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

  it("exhausts transient publication retries without another execution or duplicate notes", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success", summary: "Done" })
    f.candidate({ sha, unchanged: false, dirty: true })
    f.failPublication(2, true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", candidate: sha, health: { kind: "backoff" } })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "publishing", candidate: sha, health: { kind: "blocked", code: "action_failed" } })
    await f.tick()
    expect(f.published()).toBe(2)
    expect(f.admitted()).toBe(1)
    expect(f.job().summary?.split("Execution completed with uncommitted work")).toHaveLength(2)
    expect(f.job().candidate).toBe(sha)
  })

  it("migrates a blocked publication in place and resumes its existing commit without execution", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-migrate-"))
    open.push(() => rmSync(root, { force: true, recursive: true }))
    const filename = path.join(root, "jobs.sqlite")
    const setup = new ProjectDatabase("p", 1, filename)
    setup.close(true)
    const raw = new DatabaseSync(filename)
    const issue = (id: string, number: number) => ({ key: `external:${id}`, repository: "fixture", number,
      title: "Test", url: `https://example.test/issues/${number}` })
    const legacyBase = (id: string, number: number) => ({
      id, project: "p", issue: issue(id, number),
      authorization: { id: "local", actor: "maintainer", at: 1 }, priority: 1,
      revision: 1, created: 1, updated: 1, attempt: 0,
      selection: { type: "agent", name: "build" }, publication: true, reserved: false,
      reviews: [], controls: [],
    })
    const legacyRun = (id: string, number: number) => ({
      ...legacyBase(id, number), phase: "executing", reserved: true, attempt: 1, started: 2,
      workspace: { directory: `/legacy/${number}`, branch: `task/${number}`, baseBranch: "main",
        baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 },
      request: { id: `request-${number}`, prompt: "preserve", dispatched: true },
      handle: { sessionID: `session-${number}` },
    })
    const legacy = [
      { id: "legacy-feedback", phase: "review", code: "feedback_limit", number: 2 },
      { id: "legacy-merge", phase: "review", code: "merge_unconfirmed", number: 3 },
      { id: "legacy-candidate", phase: "review", code: "candidate_changed", number: 4 },
      { id: "legacy-queued", phase: "queued", code: "action_failed", number: 5 },
      { id: "cancelled-publishing", phase: "publishing", code: "action_failed", number: 6, cancellation: true },
    ]
    const rows: Array<{ id: string; issue: string; body: Record<string, unknown> }> = []
    const push = (id: string, number: number, body: Record<string, unknown>) =>
      rows.push({ id, issue: issue(id, number).key, body })
    push("job", 1, {
      ...legacyBase("job", 1), phase: "publishing", attempt: 1, started: 2, revision: 3, updated: 3,
      workspace: { directory: "/existing-worktree", branch: artifact.branch, baseBranch: "main",
        baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 },
      request: { id: "native-request", prompt: "already completed", dispatched: true },
      handle: { sessionID: "session" }, candidate: sha,
      health: { kind: "blocked", code: "action_failed", message: "Legacy scanner blocked this committed candidate" },
      retry: { failures: 2, due: 99_999 },
      iterations: 2, autonomous: false, reviewers: ["reviewer"], policy: { configHash: "legacy" },
      publicationIntent: 3, mergeIntent: 3,
    })
    for (const item of legacy) {
      const health = { kind: "blocked", code: item.code, message: "Legacy blocker" }
      const retry = { failures: 2, due: 99_999 }
      if (item.phase === "review") {
        push(item.id, item.number, { ...legacyBase(item.id, item.number), phase: "review",
          revision: 2, updated: 2, artifact: { ...artifact, number: item.number }, health, retry })
      } else if (item.phase === "queued") {
        push(item.id, item.number, { ...legacyBase(item.id, item.number), phase: "queued",
          revision: 2, updated: 2, health, retry })
      } else {
        push(item.id, item.number, { ...legacyRun(item.id, item.number), phase: "publishing",
          reserved: false, revision: 3, updated: 3, candidate: sha, cancellation: item.cancellation, health, retry })
      }
    }
    const receipt: CompletionReceipt = { id: "legacy-merge-command", sha, actor: "reviewer", at: 4 }
    push("legacy-pending", 7, { ...legacyBase("legacy-pending", 7), phase: "review",
      revision: 2, updated: 2, artifact: { ...artifact, number: 7 }, completionReceipts: [receipt],
      pendingDelivery: { receiptID: receipt.id, status: "ready" } })
    push("legacy-conflict", 8, { ...legacyBase("legacy-conflict", 8), phase: "review",
      revision: 2, updated: 2, artifact: { ...artifact, number: 8 }, completionReceipts: [receipt],
      conflict: { completionID: receipt.id, agent: "build" } })
    for (const row of rows) {
      raw.prepare("INSERT INTO jobs(id, project, issue, body) VALUES (?, 'p', ?, ?)")
        .run(row.id, row.issue, JSON.stringify(row.body))
    }
    raw.prepare("DELETE FROM schema_migrations WHERE version IN (6, 7, 8)").run()
    raw.close()

    const current = new ProjectDatabase("p", 1, filename)
    const migrated = current.get("job")!
    expect(migrated).toMatchObject({ phase: "publishing", attempt: 1, candidate: sha, workspace: { branch: artifact.branch },
      operationGeneration: 1, operationStartedAt: migrated.started })
    expect(migrated.health).toBeUndefined()
    expect(migrated.retry).toBeUndefined()
    expect(current.get("legacy-pending")).toMatchObject({ automaticConflicts: 0,
      pendingDelivery: { origin: "manual", receiptID: receipt.id, sha, status: "ready" } })
    expect(current.get("legacy-conflict")).toMatchObject({ automaticConflicts: 0,
      operationGeneration: 1, conflict: { deliveryID: receipt.id, automatic: false, counted: false, agent: "build", failed: false } })
    for (const item of legacy) {
      const record = current.get(item.id)!
      expect(record.id).toBe(item.id)
      expect(record.phase).toBe(item.phase)
      if (item.cancellation) {
        expect(record).toMatchObject({ cancellation: true, health: { code: "action_failed" }, retry: { failures: 2 } })
      } else {
        expect(record.health).toBeUndefined()
        expect(record.retry).toBeUndefined()
      }
      if (item.phase === "review") expect(record.artifact?.number).toBe(item.number)
      if (item.phase === "publishing") expect(record).toMatchObject({ candidate: sha, workspace: { branch: `task/${item.number}` },
        request: { id: `request-${item.number}` }, handle: { sessionID: `session-${item.number}` } })
    }
    const f = fixture(current)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", candidate: sha, artifact: { sha } })
    expect(f.admittedJobs()).not.toContain("job")
    expect(f.published()).toBe(1)
  })

  it("accepts a distinct authorized review after rework retries are exhausted", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("review-1")
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "first retry", retryable: true })
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "second retry", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { kind: "blocked", code: "execution_failed" } })
    f.feedback("review-2")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "review-2" } })
    expect(f.job().health).toBeUndefined()
    expect(f.job().retry).toBeUndefined()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "review-2" } })
    expect(f.admitted()).toBe(4)
  })

  it("allows fresh delivery authorization after failed rework is inactive", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("review-exhausted")
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "rework failed", retryable: true })
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "rework failed again", retryable: true })
    await f.tick()
    f.complete()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", feedback: { id: "review-exhausted" }, pendingDelivery: { status: "accepted" } })
    expect(f.merges()).toBe(1)
  })

  it("gives an outstanding rework request precedence over a completion command", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("review-competes")
    f.complete()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "review-competes" } })
    expect(f.job().completionReceipts).toBeUndefined()
    expect(f.merges()).toBe(0)
  })

  it("keeps a completion receipt pending while publication is disabled", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.policy.publication = false
    await f.tick()
    expect(f.merges()).toBe(0)
    expect(f.job()).toMatchObject({ pendingDelivery: { status: "ready" }, completionReceipts: [{ id: "pr-comment:complete-1" }] })
    f.policy.publication = true
    await f.tick()
    expect(f.merges()).toBe(1)
  })

  it("keeps completion authorization available while scheduling is disabled", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.policy.enabled = false
    await f.tick()
    expect(f.merges()).toBe(0)
    expect(f.job().pendingDelivery).toBeUndefined()
    f.policy.enabled = true
    await f.tick()
    expect(f.merges()).toBe(1)
  })

  it("allows explicit retry of a consumed feedback receipt after exhaustion", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("review-retry")
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "rework failed", retryable: true })
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "rework failed again", retryable: true })
    await f.tick()
    expect(f.job().reviews).toContain("review-retry")
    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "review-retry" } })
  })

  it("bounds automatic retries within an authorized cycle and resets them for the next one", async () => {
    const f = fixture()
    f.policy.attempts = 3
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()

    // One cycle spends two of its three attempts on confirmed failures and succeeds on the third.
    f.feedback("rework-cycle-a")
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "first failure", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 1 }, feedback: { id: "rework-cycle-a" } })
    await f.tick()
    f.status({ kind: "failure", message: "second failure", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 2 }, feedback: { id: "rework-cycle-a" } })
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review" })
    expect(f.job().retry).toBeUndefined()

    // A later authorized cycle starts from the full budget, not what the earlier cycle spent.
    f.feedback("rework-cycle-b")
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "rework-cycle-b" } })
    f.status({ kind: "failure", message: "cycle b failure one", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 1 }, feedback: { id: "rework-cycle-b" } })
    await f.tick()
    f.status({ kind: "failure", message: "cycle b failure two", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 2 }, feedback: { id: "rework-cycle-b" } })
    await f.tick()
    f.status({ kind: "failure", message: "cycle b failure three", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { kind: "blocked", code: "execution_failed" } })
    expect(f.job().retry).toBeUndefined()

    // A genuinely new authorized rework gets another fresh budget.
    f.feedback("rework-cycle-c")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "rework-cycle-c" } })
    expect(f.job().retry).toBeUndefined()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "rework-cycle-c" } })
  })

  it("preserves the spent retry budget when scheduling pauses before dispatch", async () => {
    const f = fixture()
    f.policy.attempts = 3
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("rework-pause")
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 2, feedback: { id: "rework-pause" } })
    f.status({ kind: "failure", message: "first failure", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 1 }, feedback: { id: "rework-pause" } })
    await f.tick()
    f.status({ kind: "failure", message: "second failure", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 2 }, feedback: { id: "rework-pause" } })
    expect(f.admitted()).toBe(3)

    // Pause after reservation but before dispatch; the reservation is released without resetting the cycle budget.
    f.beforeAdmit(() => { f.policy.enabled = false })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", attempt: 4, retry: { failures: 2 }, feedback: { id: "rework-pause" } })
    expect(f.job().request).toBeUndefined()
    expect(f.job().handle).toBeUndefined()
    expect(f.admitted()).toBe(3)

    f.policy.enabled = true
    f.restart()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 5, retry: { failures: 2 }, feedback: { id: "rework-pause" },
      request: { id: "start-5", dispatched: true } })
    expect(f.admitted()).toBe(4)
    expect(f.admittedSelections()).toHaveLength(4)

    f.status({ kind: "failure", message: "third failure", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { kind: "blocked", code: "execution_failed" } })
    expect(f.job().retry).toBeUndefined()
  })

  it("keeps duplicate commands, plain comments and adopted executions out of the execution sequence", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.feedback("rework-once")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "rework-once" } })
    f.feedback("rework-once")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 2 })
    const request = f.job().request!.id
    f.status({ kind: "active" })
    f.feedback("rework-once")
    await f.tick()
    f.restart()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 2, request: { id: request } })
    expect(f.admitted()).toBe(2)
    expect(f.job().retry).toBeUndefined()

    f.status({ kind: "success" })
    await f.tick()
    expect(f.job().phase).toBe("review")
    const reviewed = f.job().attempt
    f.restart()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", attempt: reviewed })
    expect(f.admitted()).toBe(2)
  })

  it("gives workflow execution identities unique request fencing across cycles", async () => {
    const f = fixture()
    f.policy.attempts = 3
    f.policy.selection = { type: "workflow", name: "development" }
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const requestIDs = new Set<string>()
    for (let cycle = 1; cycle <= 3; cycle++) {
      f.feedback(`workflow-rework-${cycle}`)
      await f.tick()
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: `workflow-rework-${cycle}` } })
      requestIDs.add(f.job().request!.id)
      f.status({ kind: "success" })
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "review" })
    }
    expect(f.admitted()).toBe(4)
    expect(f.admittedSelections()).toEqual(Array.from({ length: 4 }, () => ({ type: "workflow", name: "development" })))
    expect(requestIDs.size).toBe(3)
  })

  it("gives a manually retried conflict execution its own fresh cycle budget", async () => {
    const f = fixture()
    f.policy.attempts = 2
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "conflict", message: "Target branch conflicts" })
    await f.tick()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", conflict: { agent: "build" } })
    f.status({ kind: "failure", message: "Conflict resolution failed", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 1 } })
    await f.tick()
    f.status({ kind: "failure", message: "Conflict resolution failed again", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "conflict_failed" } })
    expect(f.job().automaticConflicts).toBe(0)
    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    const retried = f.job().attempt
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", conflict: { agent: "build" } })
    expect(f.job().retry).toBeUndefined()
    expect(f.job().attempt).toBe(retried + 1)
    f.status({ kind: "failure", message: "Fresh conflict attempt failed", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 1 }, conflict: { agent: "build" } })
  })

  it("clears a carried retry budget when a confirmed conflict starts its dedicated execution", async () => {
    const f = fixture()
    f.policy.attempts = 2
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const published = f.job()
    const receipt = { id: "pr-comment:conflict", sha, actor: "reviewer", at: f.now() }
    const conflicted = change(published, f.now(), {
      completionReceipts: [...(published.completionReceipts ?? []), receipt],
      conflict: { deliveryID: receipt.id, agent: "build", automatic: false, counted: false },
      retry: { failures: 2, due: f.now() },
    })
    expect(f.db.save(published, conflicted)).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", conflict: { agent: "build" } })
    expect(f.job().retry).toBeUndefined()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", conflict: { agent: "build" } })
    f.status({ kind: "failure", message: "Conflict resolution failed", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", retry: { failures: 1 } })
  })

  it("opens a new actionable review window after unchanged rework", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    await f.tick()
    await f.tick()
    const first = f.notices().at(-1)
    const firstWindow = f.job().reviewWindow?.id
    f.feedback("review-no-change")
    await f.tick()
    await f.tick()
    f.status({ kind: "success" })
    f.candidate({ sha, unchanged: true, dirty: false })
    await f.tick()
    await f.tick()
    await f.tick()
    const second = f.notices().at(-1)
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, health: { code: "rework_unchanged" } })
    expect(f.job().reviewWindow?.id).not.toBe(firstWindow)
    expect(second?.marker).not.toBe(first?.marker)
    expect(second?.marker).toBe(`<!-- taskfeed:review:v1:${f.job().id}:${f.job().reviewWindow?.id} -->`)
    expect(second?.outcome).toContain("without changing")
    expect(f.merges()).toBe(0)
    expect(f.job().completionReceipts).toBeUndefined()
  })

  it("notifies a fresh same-SHA review window after failed rework and still accepts delivery", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    await f.tick()
    await f.tick()
    const first = f.notices().at(-1)
    const firstWindow = f.job().reviewWindow?.id
    f.feedback("review-failed")
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Provider confirmed the rework failed", retryable: false })
    await f.tick()
    await f.tick()
    const second = f.notices().at(-1)
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha }, health: { code: "execution_failed" } })
    expect(f.job().reviewWindow?.id).not.toBe(firstWindow)
    expect(second?.marker).not.toBe(first?.marker)
    expect(second?.marker).toBe(`<!-- taskfeed:review:v1:${f.job().id}:${f.job().reviewWindow?.id} -->`)
    expect(second?.outcome).toContain("previously published PR revision remains available")
    f.complete("merge-after-failed-rework", sha)
    await f.tick()
    expect(f.merges()).toBe(1)
  })

  it("notifies manual orphan recovery accurately and keeps the published PR and rework for Retry", async () => {
    const f = fixture()
    f.policy.attempts = 1
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const published = f.job()
    const firstWindow = published.reviewWindow?.id
    f.feedback("rework-orphan-notice")
    await f.tick()
    await f.tick()
    const rework = f.job()
    const ambiguous = change(rework, f.now() + 1, { health: { kind: "unknown", code: "unknown", message: "run missing" } })
    expect(f.db.save(rework, ambiguous)).toBe(true)
    const retired = retireOrphan(ambiguous, { now: f.now() + 2, mode: "attested", evidence: "0-run inventory", reason: "operator verified host" })
    expect(f.db.save(ambiguous, retired)).toBe(true)

    await f.tick()
    const recovered = f.job()
    expect(recovered).toMatchObject({ phase: "review", artifact: { sha }, feedback: { id: "rework-orphan-notice" },
      health: { kind: "blocked", code: ORPHAN_RECOVERY_CODE } })
    expect(recovered.reviewWindow?.id).not.toBe(firstWindow)
    const notice = f.notices().at(-1)
    expect(notice?.outcome).toContain("retired by explicit operator orphan recovery")
    expect(notice?.outcome).not.toContain("Taskfeed published")
    expect(notice?.outcome).toContain("Retry")
    expect(f.merges()).toBe(0)

    expect(f.scheduler().control(recovered, "retry")).toBe(true)
    const retry = f.job()
    expect(retry).toMatchObject({ phase: "queued", artifact: { sha }, feedback: { id: "rework-orphan-notice" } })
    expect(retry.previous).toBeUndefined()
    expect(retry.request).toBeUndefined()
    expect(retry.handle).toBeUndefined()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 3, artifact: { sha },
      feedback: { id: "rework-orphan-notice" }, request: { id: "start-3" } })
  })

  it("continues the prior native session after failed rework retry and starts fresh after orphan recovery", async () => {
    const f = fixture()
    f.policy.attempts = 2
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const review = f.job()
    expect(review).toMatchObject({ phase: "review", artifact: { sha } })
    const failed = change(review, f.now(), {
      feedback: { id: "rework-failed", actor: "reviewer", at: f.now(), sha, text: "Fix" },
      previous: { sessionID: "ses-prior" }, retryEligibleAt: f.now(),
      health: { kind: "blocked", code: "execution_failed", message: "Rework failed" },
    })
    expect(f.db.save(review, failed)).toBe(true)
    expect(f.scheduler().control(failed, "retry")).toBe(true)
    const continued = f.job()
    expect(continued).toMatchObject({ phase: "queued", previous: { sessionID: "ses-prior" },
      feedback: { id: "rework-failed" } })
    const calls: string[] = []
    const native = {
      async continue(input: { sessionID?: string; requestID: string }) {
        calls.push(`continue:${input.sessionID}`)
        return { sessionID: input.sessionID, promptMessageID: input.requestID }
      },
      async start() { calls.push("start"); return { sessionID: "ses-fresh" } },
    }
    await new Provider({} as never, native as never).admit(
      { ...continued, request: { id: "start-2", prompt: "Fix", dispatched: false } }, async () => {}, () => {})
    expect(calls).toEqual(["continue:ses-prior"])

    const g = fixture()
    g.policy.attempts = 1
    await g.tick()
    g.status({ kind: "success" })
    await g.tick()
    g.feedback("rework-orphan")
    await g.tick()
    await g.tick()
    const rework = g.job()
    const orphan = change(rework, g.now() + 1, { health: { kind: "unknown", code: "unknown", message: "run missing" } })
    expect(g.db.save(rework, orphan)).toBe(true)
    const recovered = retireOrphan(orphan, { now: g.now() + 2, mode: "attested", evidence: "0-run inventory", reason: "host stopped" })
    expect(g.db.save(orphan, recovered)).toBe(true)
    const legacy = change(recovered, g.now() + 3, { previous: { sessionID: "ses-retired" } })
    expect(g.db.save(recovered, legacy)).toBe(true)
    expect(g.scheduler().control(legacy, "retry")).toBe(true)
    const fresh = g.job()
    expect(fresh).toMatchObject({ phase: "queued", artifact: { sha }, feedback: { id: "rework-orphan" } })
    expect(fresh.previous).toBeUndefined()
    const freshCalls: string[] = []
    const freshNative = {
      async continue() { freshCalls.push("continue"); return { sessionID: "ses-wrong" } },
      async start() { freshCalls.push("start"); return { sessionID: "ses-fresh" } },
    }
    await new Provider({} as never, freshNative as never).admit(
      { ...fresh, request: { id: "start-3", prompt: "Fix", dispatched: false } }, async () => {}, () => {})
    expect(freshCalls).toEqual(["start"])
  })

  it("preserves uncertain merge outcome when a later attempt is rate limited", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "uncertain", message: "Merge response was lost" })
    await f.tick()
    expect(f.job()).toMatchObject({ pendingDelivery: { status: "uncertain" }, health: { code: "merge_uncertain" } })
    f.restart()
    f.feedback("review-arrives-during-merge")
    f.mergeResult({ kind: "deferred", message: "GitHub rate limit" })
    await f.tick()
    expect(f.job()).toMatchObject({ pendingDelivery: { status: "uncertain" }, health: { code: "merge_uncertain" } })
    expect(f.job().completionReceipts).toHaveLength(1)
    expect(f.admitted()).toBe(1)
    expect(f.job().health?.message).toContain("use /taskfeed retry")
    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    f.mergeResult({ kind: "merged" })
    await f.tick()
    expect(f.merges()).toBe(3)
    expect(f.job()).toMatchObject({ pendingDelivery: { status: "accepted" } })
  })

  it("keeps the existing retry budget, backoff and GitHub cooldown for delivery failures", async () => {
    const f = fixture()
    f.policy.attempts = 3
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "deferred", message: "GitHub rate limit", retryAt: 90_000 })
    await f.tick()
    expect(f.job()).toMatchObject({ pendingDelivery: { status: "ready" }, retry: { failures: 1, due: 90_000 } })
    f.mergeResult({ kind: "merged" })
    await f.tick()
    expect(f.merges()).toBe(1)
    for (let attempt = 0; attempt < 5; attempt++) await f.tick()
    expect(f.merges()).toBe(2)
    expect(f.job()).toMatchObject({ pendingDelivery: { status: "accepted" } })
  })

  it("surfaces reviewer command rejections without clearing an existing blocker", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.rejectComment("The reviewed SHA is stale; post a fresh command.")
    await f.tick()
    expect(f.job()).toMatchObject({ health: { kind: "waiting", code: "command_rejected" } })
    const blocked = f.job()
    expect(f.db.save(blocked, change(blocked, f.now(), {
      health: { kind: "blocked", code: "execution_failed", message: "Required corrections failed." },
    }))).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ health: { kind: "blocked", code: "execution_failed" } })
    expect(f.job().health?.message).toContain("Rejected command: The reviewed SHA is stale")
    expect(f.merges()).toBe(0)
  })

  it("keeps rejected remote controls from changing blockers, retry budget, or automatic delivery", async () => {
    const cancelFixture = fixture()
    await cancelFixture.tick()
    cancelFixture.status({ kind: "success" })
    await cancelFixture.tick()
    let current = cancelFixture.job()
    const exhausted = change(current, cancelFixture.now(), { health: { kind: "blocked", code: "execution_failed", message: "Corrections failed." },
      retry: undefined, retryEligibleAt: cancelFixture.now() - 1_000 })
    expect(cancelFixture.db.save(current, exhausted)).toBe(true)
    const cancel = { id: "comment:unauthorized-cancel", action: "cancel" as const, actor: "other", actorID: "2",
      at: cancelFixture.now() + 2_000, bodyHash: "edited", generation: exhausted.operationGeneration }
    cancelFixture.authorizeControl(false)
    cancelFixture.control({ jobID: exhausted.id, action: "cancel", id: cancel.id, receipt: cancel })
    await cancelFixture.poll()
    expect(cancelFixture.job()).toMatchObject({ health: { kind: "blocked", code: "execution_failed" },
      retryEligibleAt: exhausted.retryEligibleAt, operationGeneration: exhausted.operationGeneration })
    expect(cancelFixture.job().cancellation).toBeUndefined()
    expect(cancelFixture.job().retry).toBeUndefined()

    const retryFixture = fixture()
    const publishing = retryFixture.seedPublishing("blocked-publication", 2)
    const failed = change(publishing, retryFixture.now(), { artifact, health: { kind: "blocked", code: "action_failed", message: "Push failed." },
      retry: { failures: 2, due: retryFixture.now() + 30_000 }, retryEligibleAt: Math.max(0, retryFixture.now() - 1_000) })
    expect(retryFixture.db.save(publishing, failed)).toBe(true)
    const retry = { id: "comment:stale-retry", action: "retry" as const, actor: "reviewer", actorID: "20",
      at: retryFixture.now() + 2_000, bodyHash: "body", generation: failed.operationGeneration - 1 }
    retryFixture.control({ jobID: failed.id, action: "retry", id: retry.id, receipt: retry })
    await retryFixture.poll()
    expect(retryFixture.db.get(failed.id)).toMatchObject({ phase: "publishing", health: { kind: "blocked", code: "action_failed" },
      retry: failed.retry, retryEligibleAt: failed.retryEligibleAt, operationGeneration: failed.operationGeneration })

    const automatic = fixture()
    automatic.deliveryMode("automatic")
    await automatic.tick()
    automatic.status({ kind: "success" })
    await automatic.tick()
    current = automatic.job()
    expect(current.pendingDelivery).toMatchObject({ origin: "automatic", status: "ready" })
    const rejected = change(current, automatic.now(), { health: { kind: "blocked", code: "automatic_delivery_rejected", message: "GitHub rejected delivery." } })
    expect(automatic.db.save(current, rejected)).toBe(true)
    const edited = { id: "comment:edited-retry", action: "retry" as const, actor: "reviewer", actorID: "20",
      at: automatic.now() + 2_000, bodyHash: "old", generation: rejected.operationGeneration }
    automatic.authorizeControl(false)
    automatic.control({ jobID: rejected.id, action: "retry", id: edited.id, receipt: edited })
    await automatic.poll()
    expect(automatic.job()).toMatchObject({ health: { kind: "blocked", code: "automatic_delivery_rejected" },
      pendingDelivery: { origin: "automatic", status: "ready" } })
    expect(automatic.job().retry).toBeUndefined()
    expect(automatic.merges()).toBe(0)
  })

  it("persists rejected command receipts and renews review windows without changing eligibility", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const current = f.job()
    const blocker = change(current, f.now(), { health: { kind: "blocked", code: "execution_failed", message: "Provider failed." },
      retry: undefined, retryEligibleAt: f.now() - 1_000,
      reviewWindow: { id: "old-window", openedAt: Math.max(0, f.now() - 30_000) },
      reviewContext: { sha, openedAt: Math.max(0, f.now() - 30_000) },
      reviewNotice: { marker: "<!-- old -->", windowID: "old-window", status: "sent", attempts: 1, misses: 0, outcome: "Review" } })
    expect(f.db.save(current, blocker)).toBe(true)
    const receipt: CommandReceipt = { id: "comment:renew", action: "merge", actor: "reviewer", actorID: "20",
      at: f.now() - 2_000, bodyHash: "same" }
    f.rejectComment("The command is ambiguous; repeat it in the new review window.", receipt, true)
    await f.poll()
    expect(f.job()).toMatchObject({ health: { kind: "blocked", code: "execution_failed" },
      retryEligibleAt: blocker.retryEligibleAt, commandReceipts: [receipt] })
    expect(f.job().reviewWindow).toBeUndefined()
    expect(f.job().reviewNotice).toBeUndefined()
    expect(f.job().reviewContext).toBeUndefined()
    f.restart()
    await f.poll()
    expect(f.job().commandReceipts?.filter((item) => item.id === receipt.id)).toHaveLength(1)
    expect(f.job().health?.message.match(/Rejected command:/gu)).toHaveLength(1)
    expect(f.job().health?.kind).toBe("blocked")
  })

  it("lets a valid authorized retry clear its blocker", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const current = f.job()
    const failed = change(current, f.now(), { health: { kind: "blocked", code: "action_failed", message: "Provider failed." },
      retry: undefined, retryEligibleAt: f.now() - 1_000 })
    expect(f.db.save(current, failed)).toBe(true)
    const retry: CommandReceipt = { id: "comment:valid-retry", action: "retry", actor: "reviewer", actorID: "20",
      at: f.now() + 2_000, bodyHash: "current", generation: failed.operationGeneration }
    f.control({ jobID: failed.id, action: "retry", id: retry.id, receipt: retry })
    await f.poll()
    expect(f.job().health).toBeUndefined()
    expect(f.job().retry).toBeUndefined()
    expect(f.job().retryEligibleAt).toBeUndefined()
    expect(f.job().commandReceipts).toEqual([retry])
    expect(f.job().controls).toEqual([retry.id])
  })

  it("durably rejects a changed start before advancing its command page and permits a new comment", async () => {
    const f = fixture()
    const start = (id: string, at: number, bodyHash: string): Intake => ({
      ...intake, issue: { ...intake.issue, key: "external:issue-5", number: 5 },
      authorization: { id, actor: "maintainer", at, command: { actorID: "10", bodyHash } },
    })
    const rejected = start("comment:edited", 10, "old-body")
    f.intakeCandidate(rejected)
    f.startAuthorizationFails(new ActionError("The start command was edited", false))
    await f.poll()
    expect(f.db.jobs()).toHaveLength(1)
    expect(f.db.jobs()[0]).toMatchObject({ phase: "queued", health: { kind: "blocked", code: "command_rejected" },
      commandReceipts: [{ id: "comment:edited", action: "start" }] })

    f.restart()
    f.startAuthorizationFails()
    await f.poll()
    expect(f.db.jobs()).toHaveLength(1)
    expect(f.db.jobs()[0]?.health?.kind).toBe("blocked")
    f.startAuthorizationFails(new ActionError("The replacement start was edited", false))
    f.intakeCandidate(start("comment:invalid-replacement", 15, "edited-body"))
    await f.poll()
    expect(f.db.jobs()[0]?.commandReceipts?.map((receipt) => receipt.id)).toEqual(["comment:edited", "comment:invalid-replacement"])
    expect(f.db.jobs()[0]?.health?.kind).toBe("blocked")
    f.startAuthorizationFails()
    f.intakeCandidate(start("comment:fresh", 20, "new-body"))
    await f.poll()
    expect(f.db.jobs()).toHaveLength(1)
    expect(f.db.jobs()[0]).toMatchObject({ phase: "queued", operationGeneration: 2,
      authorization: { id: "comment:fresh" }, commandReceipts: [{ id: "comment:edited" }, { id: "comment:invalid-replacement" }, { id: "comment:fresh" }] })
    expect(f.db.jobs()[0]?.health).toBeUndefined()
  })

  it("does not send another merge request after cancellation while the prior outcome is uncertain", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "uncertain", message: "Merge response was lost" })
    await f.tick()
    expect(f.merges()).toBe(1)
    expect(f.scheduler().control(f.job(), "cancel")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", cancellation: true, pendingDelivery: { status: "uncertain" } })
    expect(f.merges()).toBe(1)
  })

  it("observes an external merge even while a local merge request is uncertain", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "uncertain", message: "Merge response was lost" })
    await f.tick()
    f.policy.enabled = false
    f.policy.publication = false
    f.pull({ kind: "merged", sha: nextSha })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "merged", mergeCommit: nextSha })
    expect(f.job().pendingDelivery).toBeUndefined()
    expect(f.job().completionReceipts).toHaveLength(1)
  })

  it("requires fresh authorization after conflict resolution publication", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "conflict", message: "Target branch conflicts" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", conflict: { agent: "build" } })
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", conflict: { agent: "build", targetSHA: "d".repeat(40) } })
    expect(f.admittedSelections().at(-1)).toEqual({ type: "agent", name: "build" })
    expect(f.job().selection).toEqual({ type: "fixture-engine", name: "work" })
    expect(f.requirementsCount()).toBe(1)
    f.status({ kind: "success", summary: "Resolved conflict", handle: { sessionID: "conflict-session" } })
    f.candidate({ sha: nextSha, unchanged: false, dirty: false })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha } })
    expect(f.job().handle).toMatchObject({ sessionID: "conflict-session", operation: "conflict" })
    expect(f.job().conflict).toBeUndefined()
    const before = f.merges()
    await f.tick()
    expect(f.merges()).toBe(before)
  })

  it("cancels obsolete conflict execution before adopting an external PR head", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const workspace = f.job().workspace
    f.complete("conflict-delivery")
    f.mergeResult({ kind: "conflict", message: "Target branch conflicts" })
    await f.tick()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", conflict: { agent: "build" }, reserved: true })
    const before = f.admitted()

    f.pull({ kind: "open", sha: nextSha })
    f.status({ kind: "active" })
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", cancellation: true, conflict: { agent: "build" }, reserved: true })
    expect(f.db.capacity().used).toBe(1)
    f.status({ kind: "cancelled" })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha }, reserved: false,
      health: { code: "external_head_adopted" } })
    expect(f.job().conflict).toBeUndefined()
    expect(f.job().cancellation).toBeUndefined()
    expect(f.job().workspace).toEqual(workspace)
    expect(f.admitted()).toBe(before)
  })

  it("tells the conflict agent to merge the pinned target and preserve the assigned work", () => {
    const f = fixture()
    const publishing = f.seedPublishing("conflict-prompt", 1)
    const completion: CompletionReceipt = { id: "completion", sha, actor: "reviewer", at: 1 }
    const promptJob = change(publishing, f.now() + 1, {
      artifact: { ...artifact, number: 1, url: "https://example.test/review/1" },
      completionReceipts: [completion],
      conflict: { deliveryID: completion.id, agent: "build", automatic: false, targetSHA: nextSha },
    })
    const prompt = conflictPrompt(promptJob)
    expect(prompt).toContain("assigned worktree on the implementation branch")
    expect(prompt).toContain(`normal Git merge: git merge ${nextSha}`)
    expect(prompt).toContain("Resume a matching unfinished merge")
    expect(prompt).toContain("If a resolution was already committed")
    expect(prompt).toContain("Preserve the existing implementation and relevant incoming changes")
    expect(prompt).toContain("Run relevant validation")
    expect(prompt).toContain("Commit the merge resolution")
    expect(prompt).toContain("Do not rebase, reset, discard unrelated work, force-push, push")
    expect(prompt).toContain("directly merge the GitHub pull request")
    expect(prompt).toContain("Do not make unrelated functional changes or refactor")
  })

  it("allows ordinary rework after exhausted conflict work only when the worktree is safe", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "conflict", message: "Target branch conflicts" })
    await f.tick()
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Conflict resolution failed", retryable: true })
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Conflict resolution failed again", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "conflict_failed" }, conflict: { agent: "build" } })
    f.feedback("ordinary-after-conflict")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "ordinary-after-conflict" } })
    expect(f.job().conflict).toBeUndefined()
  })

  it("allows an explicit merge after settled conflict failure without inspecting local workspace state", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete("first-conflict-request")
    f.mergeResult({ kind: "conflict", message: "Target branch conflicts" })
    await f.tick()
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Conflict resolution failed", retryable: true })
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Conflict resolution failed again", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "conflict_failed" }, conflict: { failed: true } })
    const candidatesBeforeMerge = f.candidateInspections()
    f.mergeResult({ kind: "merged" })
    f.complete("accept-published-revision", sha)
    await f.tick()
    expect(f.merges()).toBe(2)
    expect(f.mergeSHAs()).toEqual([sha, sha])
    expect(f.candidateInspections()).toBe(candidatesBeforeMerge)
    expect(f.job()).toMatchObject({ phase: "review", pendingDelivery: { origin: "manual", status: "accepted" } })
  })

  it("retries the existing conflict intent through the general review retry path", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.complete()
    f.mergeResult({ kind: "conflict", message: "Target branch conflicts" })
    await f.tick()
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Conflict resolution failed", retryable: true })
    await f.tick()
    await f.tick()
    f.status({ kind: "failure", message: "Conflict resolution failed again", retryable: true })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "review", health: { code: "conflict_failed" }, conflict: { agent: "build" } })
    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    expect(f.job()).toMatchObject({ phase: "review", conflict: { agent: "build" } })
    expect(f.job().health).toBeUndefined()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", conflict: { agent: "build", targetSHA: "d".repeat(40) } })
  })

  it("allows authorized rework when the original issue is closed and its PR is open", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    f.issue("closed")
    f.feedback("review-closed-issue")
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: "review-closed-issue" } })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: "review-closed-issue" } })
    expect(f.admitted()).toBe(2)
  })

  it("handles review retrieval failure and still schedules unrelated jobs", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const review = f.job()
    expect(review.phase).toBe("review")
    expect(f.db.save(review, change(review, f.now(), {
      health: { kind: "blocked", code: "execution_failed", message: "Previous rework exhausted retries" },
    }))).toBe(true)
    expect(f.seedQueued("unrelated", 2)).toBe(true)
    f.feedbackFails(new Error("GitHub review retrieval failed"))
    await expect(f.tick()).resolves.toBeUndefined()
    expect(f.feedbackChecks()).toBe(1)
    expect(f.job()).toMatchObject({ phase: "review", health: { kind: "blocked", code: "action_failed" } })
    expect(f.db.get("unrelated")).toMatchObject({ phase: "executing", reserved: true })
    expect(f.admitted()).toBe(2)
  })

  it("stops publication after the original issue closes and preserves the candidate worktree", async () => {
    const f = fixture()
    f.issue("closed")
    const job = f.seedPublishing("closed-publication", 2)
    await f.tick()
    const closed = f.db.get(job.id)!
    expect(closed).toMatchObject({ phase: "done", outcome: "closed", candidate: sha,
      workspace: { directory: "/isolated/2" } })
    expect(closed.artifact).toBeUndefined()
    expect(f.candidateInspections()).toBe(0)
    expect(f.published()).toBe(0)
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
    f.policy.attempts = 3
    f.policy.selection = { type: "agent", name: "build" }
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    await f.tick()
    await f.tick()
    const requestIDs = new Set<string>()
    for (let index = 1; index <= 10; index++) {
      const currentSHA = index === 1 ? sha : nextSha
      f.feedback(`review-${index}`)
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "queued", feedback: { id: `review-${index}` } })
      expect(f.job().retry).toBeUndefined()
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "executing", feedback: { id: `review-${index}` } })
      requestIDs.add(f.job().request!.id)
      f.status({ kind: "success" })
      f.candidate({ sha: currentSHA, unchanged: false, dirty: false })
      await f.tick()
      expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: currentSHA } })
      await f.tick()
    }
    expect(f.authorizedCount()).toBe(10)
    expect(f.admitted()).toBe(11)
    expect(f.job().attempt).toBe(11)
    expect(requestIDs.size).toBe(10)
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

describe("orphaned admitted execution recovery", () => {
  it("retires an attempt only on affirmative provider absence and retries without a duplicate launch", async () => {
    const f = fixture()
    await f.tick()
    const first = f.job()
    expect(first).toMatchObject({ phase: "executing", attempt: 1 })
    f.status({ kind: "not_admitted", message: "The provider confirmed request start-1 was never admitted." })
    f.restart()
    await f.tick()
    const retired = f.job()
    expect(retired).toMatchObject({ phase: "queued", retry: { failures: 1 }, health: { kind: "backoff", code: "retry_scheduled" } })
    expect(retired.request).toBeUndefined()
    expect(retired.handle).toBeUndefined()
    expect(retired.operationGeneration).toBe(first.operationGeneration + 1)
    expect(retired.workspace).toEqual(first.workspace)
    expect(f.db.capacity().used).toBe(0)
    expect(f.admitted()).toBe(1)

    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 2, workspace: first.workspace })
    expect(f.admitted()).toBe(2)
  })

  it("preserves the published PR and authorized rework when the rework attempt is affirmatively absent", async () => {
    const f = fixture()
    f.policy.attempts = 1
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const published = f.job()
    expect(published).toMatchObject({ phase: "review", artifact: { sha } })
    f.feedback("rework-after-restart")
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 2, feedback: { id: "rework-after-restart" } })
    const rework = f.job()
    f.status({ kind: "not_admitted", message: "The provider confirmed request start-2 was never admitted." })
    f.restart()
    await f.tick()
    const retired = f.job()
    expect(retired).toMatchObject({ phase: "review", artifact: { sha }, feedback: { id: "rework-after-restart" },
      health: { kind: "blocked", code: "execution_failed" } })
    expect(retired.health?.message).toContain("never admitted")
    expect(retired.request).toBeUndefined()
    expect(retired.handle).toBeUndefined()
    expect(retired.workspace).toEqual(published.workspace)
    expect(retired.operationGeneration).toBe(rework.operationGeneration + 1)
    expect(retired.retryEligibleAt).toBeDefined()
    expect(f.db.capacity().used).toBe(0)
    expect(f.admitted()).toBe(2)

    expect(f.scheduler().control(retired, "retry")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 3, artifact: { sha }, workspace: published.workspace })
    expect(f.admitted()).toBe(3)
  })

  it("keeps the published PR and authorized rework reserved while the rework execution is unconfirmed", async () => {
    const f = fixture()
    f.policy.attempts = 1
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const published = f.job()
    f.feedback("rework-after-restart")
    await f.tick()
    await f.tick()
    const rework = f.job()
    expect(rework).toMatchObject({ phase: "executing", attempt: 2, artifact: { sha }, feedback: { id: "rework-after-restart" } })
    const message = "Flowgraph returned a 0-run inventory without a run for request start-2."
    f.status({ kind: "unknown", message })
    f.restart()
    await f.tick()
    const pending = f.job()
    expect(pending).toMatchObject({ phase: "executing", reserved: true, attempt: 2, artifact: { sha },
      feedback: { id: "rework-after-restart" }, health: { kind: "unknown", code: "unknown", message } })
    expect(pending.request).toBeDefined()
    expect(pending.handle).toBeDefined()
    expect(pending.workspace).toEqual(published.workspace)
    expect(pending.operationGeneration).toBe(rework.operationGeneration)
    expect(pending.retryEligibleAt).toBeUndefined()
    expect(f.db.capacity()).toMatchObject({ used: 1, ambiguous: 1 })
    expect(f.scheduler().control(pending, "retry")).toBe(false)
    expect(f.admitted()).toBe(2)

    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", artifact: { sha } })
    expect(f.db.capacity().used).toBe(1)
    expect(f.admitted()).toBe(2)
  })

  it("retries an operator-retired review attempt with fresh execution while preserving PR and rework", async () => {
    const f = fixture()
    f.policy.attempts = 1
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const published = f.job()
    expect(published).toMatchObject({ phase: "review", artifact: { sha } })
    f.feedback("rework-orphan")
    await f.tick()
    await f.tick()
    const rework = f.job()
    expect(rework).toMatchObject({ phase: "executing", attempt: 2, artifact: { sha }, feedback: { id: "rework-orphan" } })
    const ambiguous = change(rework, f.now() + 1, { health: { kind: "unknown", code: "unknown", message: "run missing" } })
    expect(f.db.save(rework, ambiguous)).toBe(true)
    const retired = retireOrphan(ambiguous, { now: f.now() + 2, mode: "attested", evidence: "0-run inventory", reason: "operator verified host" })
    expect(f.db.save(ambiguous, retired)).toBe(true)
    expect(f.db.capacity().used).toBe(0)
    expect(retired.health?.code).toBe(ORPHAN_RECOVERY_CODE)
    expect(retired.previous).toBeUndefined()

    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    expect(f.job()).toMatchObject({ phase: "queued", artifact: { sha }, feedback: { id: "rework-orphan" } })
    expect(f.job().request).toBeUndefined()
    expect(f.job().handle).toBeUndefined()
    expect(f.job().health).toBeUndefined()
    f.status({ kind: "active" })
    await f.tick()
    const fresh = f.job()
    expect(fresh).toMatchObject({ phase: "executing", attempt: 3, artifact: { sha }, feedback: { id: "rework-orphan" },
      request: { id: "start-3" }, handle: { runID: "run-3" }, workspace: published.workspace })
    expect(f.admitted()).toBe(3)
  })

  it("retains capacity and explains a retry refusal while execution is unconfirmed", async () => {
    const f = fixture()
    f.policy.attempts = 1
    await f.tick()
    const message = "Flowgraph returned a full 200-run page without a run for request start-1, so its inventory is truncated and absence is unproven."
    f.status({ kind: "unknown", message })
    f.restart()
    await f.tick()
    const executing = f.job()
    expect(executing).toMatchObject({ phase: "executing", reserved: true, health: { kind: "unknown", code: "unknown", message } })
    expect(f.db.capacity()).toMatchObject({ used: 1, ambiguous: 1 })
    expect(f.scheduler().control(executing, "retry")).toBe(false)

    const refusal: CommandReceipt = { id: "comment:retry-orphan", action: "retry", actor: "reviewer", actorID: "20",
      at: executing.operationStartedAt! + 5_000, bodyHash: "body", generation: executing.operationGeneration }
    f.control({ jobID: executing.id, action: "retry", id: refusal.id, receipt: refusal })
    await f.poll()
    expect(f.job().health?.message).toContain("reserved and re-observes until the provider confirms it inactive")
    expect(f.job()).toMatchObject({ phase: "executing", request: { id: "start-1" } })
    expect(f.job().commandReceipts).toContainEqual(refusal)
    expect(f.admitted()).toBe(1)

    await f.tick()
    await f.tick()
    expect(f.admitted()).toBe(1)
    expect(f.db.capacity().used).toBe(1)

    f.status({ kind: "not_admitted", message: "The provider confirmed request start-1 is inactive." })
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "done", outcome: "failed", health: { code: "execution_failed" } })
    expect(f.job().retryEligibleAt).toBeDefined()
    expect(f.db.capacity().used).toBe(0)
    expect(f.scheduler().control(f.job(), "retry")).toBe(true)
    await f.tick()
    expect(f.job()).toMatchObject({ phase: "executing", attempt: 2 })
    expect(f.admitted()).toBe(2)
  })
})

describe("event-driven scheduler wakeups", () => {
  it("prompts one early observation and automatic delivery after local completion", async () => {
    const f = fixture()
    f.policy.pollMs = 60_000
    f.deliveryMode("automatic")
    await f.tick(0)
    expect(f.observeCount()).toBe(1)
    expect(f.job()).toMatchObject({ phase: "executing" })
    const wakes = f.wakes()

    f.status({ kind: "success", summary: "Done" })
    await f.tick(1_000)
    expect(f.observeCount()).toBe(1)
    expect(f.published()).toBe(1)
    expect(f.merges()).toBe(0)
    expect(f.job()).toMatchObject({ phase: "review", pendingDelivery: { origin: "automatic", status: "ready" } })
    expect(f.wakes()).toBeGreaterThan(wakes)

    await f.tick(1_000)
    expect(f.observeCount()).toBe(2)
    expect(f.mergeSHAs()).toEqual([sha])
    expect(f.job().pendingDelivery?.status).toBe("accepted")
    await f.tick(1_000)
    expect(f.observeCount()).toBe(2)
    expect(f.merges()).toBe(1)
  })

  it("starts queued work promptly when confirmed completion releases capacity", async () => {
    const f = fixture()
    f.policy.pollMs = 60_000
    f.deliveryMode("automatic")
    await f.tick(0)
    expect(f.job()).toMatchObject({ phase: "executing" })
    const queued = createJob({
      issue: { ...intake.issue, key: "external:issue-2", number: 2 },
      authorization: { ...intake.authorization, id: "evt-2" }, priority: 1,
    }, { id: "next", project: "p", now: f.now(), selection: f.policy.selection, publication: true })
    expect(f.db.insert(queued)).toBe(true)
    const review = change(queued, f.now() + 1, { phase: "review", artifact: { ...artifact, number: 2 } })
    expect(f.db.save(queued, review)).toBe(true)
    const waiting = change(review, f.now() + 2, { phase: "queued" })
    expect(f.db.save(review, waiting)).toBe(true)

    f.status({ kind: "success" })
    await f.tick(1_000)
    expect(f.job()).toMatchObject({ phase: "review" })
    expect(f.db.get("next")).toMatchObject({ phase: "executing", reserved: true })
    expect(f.admitted()).toBe(2)
    expect(f.db.capacity()).toMatchObject({ used: 1, limit: 1 })
    expect(f.observeCount()).toBe(1)
  })

  it("keeps the review gate and poll timing without a local transition", async () => {
    const f = fixture()
    f.policy.pollMs = 60_000
    await f.tick(0)
    f.status({ kind: "success" })
    await f.tick(1_000)
    await f.tick(1_000)
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha } })
    expect(f.observeCount()).toBe(2)
    expect(f.notices()).toHaveLength(1)

    const wakes = f.wakes()
    await f.tick(1_000)
    expect(f.observeCount()).toBe(2)
    expect(f.wakes()).toBe(wakes)

    f.complete()
    await f.tick(1_000)
    expect(f.observeCount()).toBe(2)
    expect(f.merges()).toBe(0)
    expect(f.job().pendingDelivery).toBeUndefined()

    await f.tick(58_000)
    expect(f.observeCount()).toBe(3)
    expect(f.mergeSHAs()).toEqual([sha])
    await f.tick(1_000)
    expect(f.observeCount()).toBe(3)
    expect(f.merges()).toBe(1)
  })

  it("preserves observe backoff and rate-limit timing across local transitions and wakes", async () => {
    const f = fixture()
    f.policy.pollMs = 60_000
    f.deliveryMode("automatic")
    await f.tick(0)
    f.status({ kind: "success" })
    f.observeFails(new ActionError("GitHub rate limited", true, 150_000))
    await f.tick(60_000)
    expect(f.observeCount()).toBe(2)
    expect(f.scheduler().error).toContain("GitHub rate limited")
    expect(f.job()).toMatchObject({ phase: "review", pendingDelivery: { origin: "automatic", status: "ready" } })
    expect(f.merges()).toBe(0)

    await f.tick(30_000)
    await f.tick(30_000)
    expect(f.observeCount()).toBe(2)
    expect(f.merges()).toBe(0)

    f.observeFails()
    await f.tick(30_000)
    expect(f.observeCount()).toBe(3)
    expect(f.mergeSHAs()).toEqual([sha])
    expect(f.scheduler().error).toBeNull()
  })

  it("observes a local review change promptly after an explicit early poll", async () => {
    const f = fixture()
    f.policy.pollMs = 60_000
    await f.tick(0)
    f.status({ kind: "success" })
    await f.tick(1_000)
    await f.tick(1_000)
    expect(f.observeCount()).toBe(2)

    f.pull({ kind: "open", sha: nextSha })
    f.scheduler().requestEarlyPoll()
    await f.tick(1_000)
    expect(f.observeCount()).toBe(3)
    expect(f.job()).toMatchObject({ phase: "review", artifact: { sha: nextSha } })
    await f.tick(1_000)
    expect(f.observeCount()).toBe(3)
  })

  it("does not auto-restart failed conflict resolution after a transient health wait or bypass canReplaceConflict", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const current = f.job()
    const failed = change(current, f.now(), {
      conflict: { deliveryID: "pr-comment:30", agent: "build", automatic: true, failed: true },
      health: { kind: "blocked", code: "conflict_failed", message: "Conflict resolution failed" },
      retryEligibleAt: f.now(),
    })
    expect(f.db.save(current, failed)).toBe(true)
    const waited = change(failed, f.now() + 1, {
      health: { kind: "waiting", code: "review_window_unavailable", message: "Temporary review window outage" },
    })
    expect(f.db.save(failed, waited)).toBe(true)
    expect(f.job().conflict?.failed).toBe(true)

    f.conflictReplaceable(false)
    f.feedback("conflict-rework-not-safe")
    const admitted = f.admitted()
    await f.tick()
    await f.tick()
    expect(f.job()).toMatchObject({
      phase: "review", conflict: { failed: true },
      health: { kind: "blocked", code: "conflict_unresolved" },
    })
    expect(f.admitted()).toBe(admitted)
  })

  it("ignores a stale review feedback claim instead of recording action_failed", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    const review = f.job()
    expect(review.phase).toBe("review")
    f.feedback("stale-review-feedback")
    f.beforeFeedback(() => {
      const current = f.db.get("job")!
      const concurrent = change(current, f.now(), {
        health: { kind: "waiting", code: "concurrent_review_update", message: "newer review state" },
      })
      expect(f.db.save(current, concurrent)).toBe(true)
    })
    await f.tick()
    expect(f.job()).toMatchObject({
      phase: "review", health: { kind: "waiting", code: "concurrent_review_update" },
    })
    expect(f.job().feedback).toBeUndefined()
    expect(f.admitted()).toBe(1)
  })

  it("ignores a stale publication claim instead of recording action_failed on concurrent state", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    f.duringPublish(() => {
      const current = f.db.get("job")!
      expect(current.phase).toBe("publishing")
      const concurrent = change(current, f.now(), {
        health: { kind: "waiting", code: "concurrent_publication_claim", message: "newer publishing state" },
      })
      expect(f.db.save(current, concurrent)).toBe(true)
    })
    await f.tick()
    expect(f.job()).toMatchObject({
      phase: "publishing", health: { kind: "waiting", code: "concurrent_publication_claim" },
    })
    expect(f.job().health?.code).not.toBe("action_failed")
    expect(f.published()).toBe(1)
  })

  it("ignores a stale merge result claim instead of overwriting the concurrent job state", async () => {
    const f = fixture()
    await f.tick()
    f.status({ kind: "success" })
    await f.tick()
    expect(f.job().phase).toBe("review")
    f.complete("stale-merge-completion", sha)
    f.mergeResult({ kind: "merged" })
    f.duringMerge(() => {
      const current = f.db.get("job")!
      expect(current.pendingDelivery?.status).toBe("uncertain")
      const concurrent = change(current, f.now(), {
        health: { kind: "waiting", code: "concurrent_merge_observation", message: "newer merge state" },
      })
      expect(f.db.save(current, concurrent)).toBe(true)
    })
    await f.tick()
    expect(f.job()).toMatchObject({
      phase: "review", health: { kind: "waiting", code: "concurrent_merge_observation" },
      pendingDelivery: { status: "uncertain" },
    })
    expect(f.merges()).toBe(1)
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
