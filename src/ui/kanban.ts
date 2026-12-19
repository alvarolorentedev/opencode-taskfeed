import type { JobView, JobStatus } from "./contracts.js"

export const TASKFEED_LANES = [
  { id: "queued", label: "Queued", statuses: ["discovered", "queued"] },
  { id: "running", label: "Running", statuses: ["starting", "running"] },
  { id: "review", label: "Review", statuses: ["awaiting_approval", "publishing"] },
  { id: "attention", label: "Needs attention", statuses: ["blocked", "failed"] },
  { id: "done", label: "Done", statuses: ["completed", "cancelled"] },
] as const satisfies readonly {
  id: string
  label: string
  statuses: readonly JobStatus[]
}[]

export type TaskfeedLaneID = (typeof TASKFEED_LANES)[number]["id"]

/** Fixed lane hues shared by the GUI (CSS vars) and TUI (tones); theme tokens lack a purple. */
export const LANE_HUES: Record<TaskfeedLaneID, { light: string; dark: string }> = {
  queued: { light: "#64748b", dark: "#94a3b8" },
  running: { light: "#2563eb", dark: "#60a5fa" },
  review: { light: "#7c3aed", dark: "#a78bfa" },
  attention: { light: "#d97706", dark: "#fbbf24" },
  done: { light: "#16a34a", dark: "#4ade80" },
}

export function laneColor(laneId: TaskfeedLaneID, dark: boolean): string {
  return dark ? LANE_HUES[laneId].dark : LANE_HUES[laneId].light
}
export type TaskfeedKanban = Record<TaskfeedLaneID, JobView[]>
export interface KanbanSelection {
  readonly lane: TaskfeedLaneID
  readonly jobID?: string
}

export function groupJobsByLane<T extends { status: JobStatus }>(
  jobs: readonly T[],
): Record<TaskfeedLaneID, T[]> {
  const lanes: Record<TaskfeedLaneID, T[]> = {
    queued: [],
    running: [],
    review: [],
    attention: [],
    done: [],
  }
  for (const job of jobs) {
    const lane = TASKFEED_LANES.find((item) => (item.statuses as readonly JobStatus[]).includes(job.status))
    if (lane) lanes[lane.id].push(job)
  }
  return lanes
}

export function laneForStatus(status: JobStatus): TaskfeedLaneID {
  return TASKFEED_LANES.find((item) => (item.statuses as readonly JobStatus[]).includes(status))!.id
}

export function laneForJob<T extends { jobID: string }>(
  lanes: Record<TaskfeedLaneID, T[]>,
  jobID: string,
): TaskfeedLaneID | undefined {
  return TASKFEED_LANES.find((lane) => lanes[lane.id].some((job) => job.jobID === jobID))?.id
}

export function resolveKanbanSelection(
  jobs: readonly JobView[],
  jobID: string | undefined,
  lane: TaskfeedLaneID,
  laneChosen: boolean,
): KanbanSelection {
  const grouped = groupJobsByLane(jobs)
  if (jobID) {
    const selected = jobs.find((job) => job.jobID === jobID)
    if (selected) return { lane: laneForJob(grouped, selected.jobID) ?? lane, jobID: selected.jobID }
    return { lane, jobID: grouped[lane][0]?.jobID }
  }
  if (laneChosen) return { lane }
  const firstLane = TASKFEED_LANES.find((item) => grouped[item.id].length > 0)
  return firstLane ? { lane: firstLane.id, jobID: grouped[firstLane.id][0]?.jobID } : { lane }
}

export function jobCardSummary(job: JobView): string {
  if (job.status === "cancelled") return "Cancelled"
  if (job.status === "completed") {
    return job.outcome === "merged" ? "Merged" : job.outcome === "no_change" ? "No changes" : "Completed"
  }
  if (job.status === "awaiting_approval") {
    return job.pullRequestNumber ? `PR #${job.pullRequestNumber}` : "Awaiting approval"
  }
  if (job.blocker) return job.blocker.message
  if (job.status === "failed") return job.lastError ?? "Failed"
  if (job.waiting) return job.waiting.message
  if (job.queueReason) return job.queueReason
  if (job.status === "starting" || job.status === "running") {
    return `Execution ${job.attempts}`
  }
  return job.status
}

/** GitHub issue text is untrusted and must not inject terminal controls. */
export function terminalText(value: string): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, " ")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/gu, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
}
