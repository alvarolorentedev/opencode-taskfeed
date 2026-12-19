import { describe, expect, it } from "vitest"
import { JobViewSchema, type JobStatus, type JobView } from "../../src/ui/contracts.js"
import {
  LANE_HUES,
  TASKFEED_LANES,
  groupJobsByLane,
  jobCardSummary,
  laneColor,
  laneForJob,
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
    },
    status,
    revision: 1,
    attempts: 1,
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
    blocker: status === "blocked" ? { code: "session_missing", message: "Session unavailable", at: 1 } : null,
    queueReason: null,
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
      job("awaiting_approval"), job("publishing"), job("blocked"), job("failed"),
      job("completed"), job("cancelled"),
    ]
    const lanes = groupJobsByLane(jobs)

    expect(TASKFEED_LANES.map((lane) => lane.id)).toEqual(["queued", "running", "review", "attention", "done"])
    expect(lanes.queued.map((item) => item.status)).toEqual(["discovered", "queued"])
    expect(lanes.running.map((item) => item.status)).toEqual(["starting", "running"])
    expect(lanes.review.map((item) => item.status)).toEqual(["awaiting_approval", "publishing"])
    expect(lanes.attention.map((item) => item.status)).toEqual(["blocked", "failed"])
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

  it("defines a light and dark hue for every lane and returns it from laneColor", () => {
    for (const lane of TASKFEED_LANES) {
      expect(LANE_HUES[lane.id]).toBeDefined()
      expect(LANE_HUES[lane.id].light).toMatch(/^#[0-9a-f]{6}$/i)
      expect(LANE_HUES[lane.id].dark).toMatch(/^#[0-9a-f]{6}$/i)
      expect(laneColor(lane.id, false)).toBe(LANE_HUES[lane.id].light)
      expect(laneColor(lane.id, true)).toBe(LANE_HUES[lane.id].dark)
    }
  })
})
