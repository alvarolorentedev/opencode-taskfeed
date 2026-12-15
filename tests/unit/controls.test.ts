import { describe, expect, it } from "vitest"
import { createJob, type Artifact, type Intake, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { canDeleteJob, canRecoverOrphan, consumedReceiptIDs, ORPHAN_RECOVERY_CODE, retireOrphan } from "../../src/core/controls.js"

const sha = "a".repeat(40)
const workspace = { directory: "/tmp/worktree", branch: "taskfeed/issue-1", baseBranch: "main", baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 }
const artifact: Artifact = { number: 7, sha, url: "https://example.test/pull/7", branch: "taskfeed/issue-1", base: "main" }
const intake: Intake = {
  issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Test", url: "https://example.test/issues/1" },
  authorization: { id: "comment:10", actor: "maintainer", at: 1, command: { actorID: "10", bodyHash: "hash" } },
  priority: 1,
}

function executing(extra: Partial<Job> = {}): Job {
  const base = createJob(intake, { id: "job_1", project: "p", now: 1,
    selection: { type: "agent", name: "build" }, publication: true })
  return change(base, 2, {
    phase: "executing", attempt: 1, started: 2, workspace,
    request: { id: "msg_tf-request", prompt: "x", dispatched: true },
    handle: { sessionID: "ses_retired", promptMessageID: "msg_tf-request" },
    health: { kind: "unknown", code: "unknown", message: "waiting for provider" },
    ...extra,
  })
}

describe("operator recovery controls", () => {
  it("only considers ambiguous executing reservations recoverable and settled jobs deletable", () => {
    const running = executing({ health: undefined })
    expect(canRecoverOrphan(running)).toBe(false)
    expect(canRecoverOrphan(executing())).toBe(true)
    expect(canDeleteJob(executing())).toBe(false)

    const recovered = retireOrphan(executing(), { now: 10, mode: "confirmed", evidence: "session missing" })
    expect(canRecoverOrphan(recovered)).toBe(false)
    expect(canDeleteJob(recovered)).toBe(true)

    const review = change(executing(), 10, { phase: "review", artifact, health: undefined })
    expect(canDeleteJob(review)).toBe(false)
    const pending = change(review, 11, { pendingDelivery: { origin: "automatic", publicationID: "pub", sha, pullNumber: 7, status: "ready" } })
    expect(canDeleteJob(pending)).toBe(false)
    const merged = change(review, 12, { phase: "done", outcome: "merged", mergeCommit: sha })
    expect(canDeleteJob(merged)).toBe(true)
    const unknownDone = change(review, 12, { phase: "done", outcome: "merged", health: { kind: "unknown", code: "x", message: "x" } })
    expect(canDeleteJob(unknownDone)).toBe(false)
  })

  it("atomically retires an attempt without an artifact and records the reason and evidence", () => {
    const before = executing()
    const after = retireOrphan(before, { now: 50, mode: "attested", evidence: "0-run inventory; checked 0 sessions", reason: "operator stopped host" })
    expect(after).toMatchObject({
      phase: "done", outcome: "failed", reserved: false,
      request: undefined, handle: undefined, previous: undefined,
      workspace,
      authorization: before.authorization,
      attempt: 1,
      operationGeneration: before.operationGeneration + 1,
      operationStartedAt: 50,
      retryEligibleAt: 50,
      health: { kind: "blocked", code: ORPHAN_RECOVERY_CODE },
    })
    expect(after.health?.message).toContain("0-run inventory")
    expect(after.health?.message).toContain("operator stopped host")
    expect(after.health?.message).toContain("No new execution was started")
    expect(after.recoveries).toEqual([{
      attempt: 1, requestID: "msg_tf-request", handle: { sessionID: "ses_retired", promptMessageID: "msg_tf-request" },
      mode: "attested", evidence: "0-run inventory; checked 0 sessions", reason: "operator stopped host", at: 50,
    }])
  })

  it("preserves an existing PR, candidate and authorized rework for Retry", () => {
    const feedback = { id: "pr-comment:20", source: "comment" as const, actor: "reviewer", actorID: "20",
      at: 5, bodyHash: "hash", sha, text: "Fix the regression", instructions: "Fix it" }
    const before = executing({ artifact, candidate: sha, feedback,
      attempt: 2, request: { id: "tf:job_1:2:run", prompt: "rework", dispatched: true } })
    const after = retireOrphan(before, { now: 60, mode: "confirmed", evidence: "run entry missing" })
    expect(after).toMatchObject({
      phase: "review", artifact, candidate: sha, feedback,
      request: undefined, handle: undefined, previous: undefined, reserved: false,
      health: { kind: "blocked", code: ORPHAN_RECOVERY_CODE },
      retryEligibleAt: 60,
    })
    // Diagnostic always explains that existing work is preserved and Retry starts fresh work.
    expect(after.health?.message).toContain("preserved")
    expect(after.recoveries?.[0]).toMatchObject({ attempt: 2, requestID: "tf:job_1:2:run", mode: "confirmed" })
  })

  it("settles cancellation without auto-starting work and preserves a cancelled PR revision", () => {
    const cancelled = executing({ cancellation: true })
    expect(retireOrphan(cancelled, { now: 70, mode: "confirmed", evidence: "missing" }))
      .toMatchObject({ phase: "done", outcome: "cancelled", cancellation: undefined, reserved: false })
    const cancelledPR = executing({ cancellation: true, artifact, candidate: sha })
    expect(retireOrphan(cancelledPR, { now: 71, mode: "confirmed", evidence: "missing" }))
      .toMatchObject({ phase: "review", artifact, cancellation: undefined, reserved: false })
  })

  it("lists every consumed receipt identity for deletion fencing", () => {
    const job = change(executing({ artifact, feedback: { id: "pr-comment:20", actor: "reviewer", at: 5, sha, text: "rework" } }),
      20, { phase: "review" })
    const withReceipts = {
      ...job,
      commandReceipts: [{ id: "comment:10", action: "start" as const, actor: "owner", actorID: "10", at: 1, bodyHash: "h" }],
      completionReceipts: [{ id: "pr-comment:30", actor: "reviewer", at: 6, sha }],
      controls: ["comment:11"],
      reviews: ["pr-comment:21"],
      conflict: { deliveryID: "pr-comment:30", agent: "build", failed: false },
    }
    expect(consumedReceiptIDs(withReceipts).sort()).toEqual([
      "comment:10", "comment:11", "pr-comment:20", "pr-comment:21", "pr-comment:30",
    ])
  })
})
