import { describe, expect, it } from "vitest"
import { JobViewSchema, type JobStatus, type JobView } from "../../src/core/types.js"
import {
  TASKFEED_LANES,
  formatDuration,
  groupJobsByLane,
  jobCardSummary,
  laneForJob,
  progressSummary,
  resolveKanbanSelection,
  terminalText,
} from "../../src/ui/kanban.js"

function job(status: JobStatus, jobID: string = status): JobView {
  return JobViewSchema.parse({
    jobID,
    task: {
      source: "github",
      repository: "owner/repo",
      issueNumber: 12,
      issueURL: "https://github.com/owner/repo/issues/12",
      title: `Issue ${jobID}`,
      bodyHash: "hash",
      enqueuedBy: "owner",
      enqueuedAt: 1,
      updatedAt: "2026-12-02T00:00:00.000Z",
    },
    status,
    revision: 1,
    attempts: 1,
    feedbackIterations: 0,
    execution: { type: "agent", name: "default" },
    branch: null,
    commitSHA: null,
    pullRequestURL: status === "awaiting_approval" ? "https://github.com/owner/repo/pull/42" : null,
    pullRequestNumber: status === "awaiting_approval" ? 42 : null,
    publication: null,
    sessionID: null,
    runID: null,
    workspaceDirectory: null,
    capacity: null,
    gate: null,
    pendingDecision: null,
    blocker: status === "blocked" ? { code: "session_missing", message: "Session unavailable", at: 1 } : null,
    cancellation: null,
    queueReason: null,
    labels: [],
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    completedAt: null,
    lastError: status === "failed" ? "Provider failed" : null,
  })
}

describe("Taskfeed Kanban", () => {
  it("groups each job status into one of the five lanes and preserves input order", () => {
    const jobs = [
      job("discovered"), job("queued"), job("starting"), job("running"),
      job("awaiting_approval"), job("paused"), job("blocked"), job("failed"),
      job("completed"), job("cancelled"),
    ]
    const lanes = groupJobsByLane(jobs)

    expect(TASKFEED_LANES.map((lane) => lane.id)).toEqual(["queued", "running", "review", "attention", "done"])
    expect(lanes.queued.map((item) => item.status)).toEqual(["discovered", "queued"])
    expect(lanes.running.map((item) => item.status)).toEqual(["starting", "running"])
    expect(lanes.review.map((item) => item.status)).toEqual(["awaiting_approval"])
    expect(lanes.attention.map((item) => item.status)).toEqual(["paused", "blocked", "failed"])
    expect(lanes.done.map((item) => item.status)).toEqual(["completed", "cancelled"])
  })

  it("follows a selected job when it moves lanes and replaces a removed card in the same lane", () => {
    const original = [job("queued", "moving"), job("queued", "next")]
    const moving = [job("running", "moving"), job("queued", "next")]

    expect(resolveKanbanSelection(original, "moving", "queued", true)).toEqual({ lane: "queued", jobID: "moving" })
    expect(resolveKanbanSelection(moving, "moving", "queued", true)).toEqual({ lane: "running", jobID: "moving" })
    expect(resolveKanbanSelection([job("running", "next")], "moving", "queued", true)).toEqual({ lane: "queued" })
  })

  it("chooses the first nonempty lane once and preserves a deliberately selected empty lane", () => {
    expect(resolveKanbanSelection([job("running")], undefined, "queued", false)).toEqual({ lane: "running", jobID: "running" })
    expect(resolveKanbanSelection([job("running")], undefined, "review", true)).toEqual({ lane: "review" })
  })

  it("shows terminal summaries and removes terminal control characters from issue text", () => {
    expect(jobCardSummary(job("awaiting_approval"))).toBe("PR #42")
    expect(jobCardSummary(job("blocked"))).toBe("Session unavailable")
    expect(jobCardSummary(job("failed"))).toBe("Provider failed")
    expect(jobCardSummary(job("cancelled"))).toBe("Cancelled")
    expect(terminalText("bad\u001b[31m title\u0007")).toBe("bad title")
    expect(laneForJob(groupJobsByLane([job("running")]), "running")).toBe("running")
  })

  it("formats bounded durations for stage diagnostics", () => {
    expect(formatDuration(9_000)).toBe("9s")
    expect(formatDuration(90_000)).toBe("1m")
    expect(formatDuration(3_600_000)).toBe("1h")
    expect(formatDuration(3_900_000)).toBe("1h 5m")
    expect(formatDuration(90_000_000)).toBe("1d 1h")
  })

  it("summarizes live and stalled progress without inventing missing values", () => {
    const now = 1_000_000
    const running = JobViewSchema.parse({
      ...job("running"),
      progress: {
        stage: "implementation", activity: "execution", attempt: 2, startedAt: 500_000, lastProgressAt: 940_000,
        lastObservedAt: 985_000, stalledAt: null, thresholdSeconds: 3_600,
      },
    })
    expect(progressSummary(running, now)).toBe(
      "implementation execution attempt 2 · last progress 1m ago · last successful observation 15s ago",
    )
    const stalled = JobViewSchema.parse({
      ...running,
      status: "blocked",
      blocker: { code: "stage_stalled", message: "No provider progress", at: 950_000 },
      progress: { ...running.progress, stalledAt: 950_000 },
    })
    expect(progressSummary(stalled, now)).toBe(
      "Suspected stall in implementation execution attempt 2 · no meaningful progress 1m · last successful observation 15s ago · threshold 1h · liveness indeterminate",
    )
    const finished = JobViewSchema.parse({
      ...running,
      status: "blocked",
      blocker: { code: "publication_disabled", message: "Publication is disabled", at: 950_000 },
      progress: { ...running.progress, stalledAt: 950_000 },
    })
    expect(progressSummary(finished, now)).toBe(
      "implementation execution attempt 2 · last progress 1m ago · last successful observation 15s ago",
    )
    const review = JobViewSchema.parse({ ...running, status: "awaiting_approval" })
    expect(progressSummary(review, now)).toBe("waiting for human review")
    const integrating = JobViewSchema.parse({
      ...review,
      integrationStatus: "running",
      progress: {
        stage: "review_publication", activity: "delivery", attempt: 2, startedAt: 500_000,
        lastProgressAt: 940_000, lastObservedAt: 985_000, stalledAt: null, thresholdSeconds: 900,
      },
    })
    expect(progressSummary(integrating, now)).toBe(
      "review/publication delivery attempt 2 · last progress 1m ago · last successful observation 15s ago",
    )
    const retrying = JobViewSchema.parse({
      ...review,
      status: "blocked",
      blocker: { code: "publication_failed", message: "GitHub unavailable", at: 950_000 },
      publication: { status: "failed", retryAt: now + 30_000 },
    })
    expect(progressSummary(retrying, now)).toBe("waiting for publication retry at 1970-01-01T00:17:10.000Z")
    const delivery = JobViewSchema.parse({
      ...running,
      progress: {
        stage: "review_publication", activity: "delivery", attempt: 1, startedAt: 500_000,
        lastProgressAt: 940_000, lastObservedAt: 985_000, stalledAt: null, thresholdSeconds: 900,
      },
    })
    expect(progressSummary(delivery, now)).toBe(
      "review/publication delivery attempt 1 · last progress 1m ago · last successful observation 15s ago",
    )
    expect(progressSummary(job("running"), now)).toBeUndefined()
  })
})
