import { describe, expect, it } from "vitest"
import { blockerDetails, blockerComment } from "../../src/core/comments.js"
import type { Job } from "../../src/core/types.js"
import { createJob } from "../../src/core/state.js"

function stalled(): Job {
  const job = createJob({
    projectKey: "project",
    issue: {
      repository: "owner/repo", number: 12, title: "Fix timeout", url: "https://github.com/owner/repo/issues/12",
      body: "", bodyHash: "hash", labels: ["agent-ready"], updatedAt: new Date(1).toISOString(),
      comments: [], linkedPullRequests: [], enqueuedBy: "alice", enqueuedAt: 1,
    },
    execution: { type: "agent", name: "build" },
    idempotencyKey: "github:owner/repo#12",
    statusLabels: { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
    now: 1,
    jobID: "job_1",
  })
  return {
    ...job,
    status: "blocked",
    attempts: 1,
    blocker: {
      code: "stage_stalled",
      message: "Suspected stall in the implementation execution stage (attempt 1): no meaningful progress for 3600s (threshold 3600s). Last meaningful progress: 2026-01-01T00:00:00.000Z. Last successful observation: 2026-01-01T01:00:00.000Z. Liveness is indeterminate.",
      at: 3_600_000,
      action: "Taskfeed cannot prove liveness.",
    },
    capacity: { token: "token", generation: 1, state: "active" },
    stageProgress: {
      stage: "implementation", attempt: 1, startedAt: 1_000, at: 0,
      fingerprint: "1:1:1", stalledAt: 3_600_000, thresholdSeconds: 3_600,
    },
  }
}

describe("stage stall diagnostics", () => {
  it("adds stable absolute stage, activity, progress, stall and threshold evidence", () => {
    const details = blockerDetails(stalled(), true)
    expect(details).toEqual(expect.arrayContaining([
      "Stage: implementation (attempt 1)",
      "Activity: execution",
      "Last meaningful progress: 1970-01-01T00:00:00.000Z",
      "Stalled since: 1970-01-01T01:00:00.000Z",
      "Stall threshold: 3600s",
      "Waiting reason: none; this execution stage is active rather than waiting for review, permission, dependency, capacity or retry backoff.",
      "Liveness: indeterminate; Taskfeed has not proven the operation stopped.",
    ]))
    expect(details.join(" ")).not.toMatch(/\bago\b/u)
  })

  it("distinguishes a stalled review/publication delivery checkpoint", () => {
    const job = {
      ...stalled(),
      stageProgress: {
        ...stalled().stageProgress!,
        stage: "review_publication" as const,
        fingerprint: "delivery:abc",
      },
    }
    expect(blockerDetails(job, true)).toEqual(expect.arrayContaining([
      "Stage: review/publication (attempt 1)",
      "Activity: delivery",
      "Liveness: indeterminate; Taskfeed has not proven the operation stopped.",
    ]))
  })

  it("does not add stage evidence to unrelated blockers and keeps the comment stable", () => {
    const job = stalled()
    const other = { ...job, blocker: { ...job.blocker!, code: "publication_failed" } }
    expect(blockerDetails(other, true).some((line) => line.startsWith("Stage:"))).toBe(false)
    expect(blockerComment(job)).toBe(blockerComment(job))
    expect(blockerComment(job)).toContain("[stage_stalled]")
    expect(blockerComment(job)).toContain("Suspected stall")
  })
})
