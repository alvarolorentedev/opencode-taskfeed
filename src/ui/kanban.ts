import type { JobView, JobStatus } from "../core/types.js"
import { stallStageLabel } from "../core/types.js"

export const TASKFEED_LANES = [
  { id: "queued", label: "Queued", statuses: ["discovered", "queued"] },
  { id: "running", label: "Running", statuses: ["starting", "running"] },
  { id: "review", label: "Review", statuses: ["awaiting_approval"] },
  { id: "attention", label: "Needs attention", statuses: ["paused", "blocked", "failed"] },
  { id: "done", label: "Done", statuses: ["completed", "cancelled"] },
] as const satisfies readonly {
  id: string
  label: string
  statuses: readonly JobStatus[]
}[]

export type TaskfeedLaneID = (typeof TASKFEED_LANES)[number]["id"]
export type TaskfeedKanban = Record<TaskfeedLaneID, JobView[]>
export interface KanbanSelection {
  readonly lane: TaskfeedLaneID
  readonly jobID?: string
}

export function groupJobsByLane(jobs: readonly JobView[]): TaskfeedKanban {
  const lanes: TaskfeedKanban = {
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

export function laneForJob(lanes: TaskfeedKanban, jobID: string): TaskfeedLaneID | undefined {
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
  if (job.status === "completed") return "Completed"
  if (job.status === "awaiting_approval") {
    return job.pullRequestNumber ? `PR #${job.pullRequestNumber}` : "Awaiting approval"
  }
  if (job.blocker) return job.blocker.message
  if (job.status === "failed") return job.lastError ?? "Failed"
  if (job.pendingDecision) return "Decision waiting for capacity"
  if (job.queueReason) return job.queueReason
  if (job.status === "starting" || job.status === "running") {
    return `Attempt ${job.attempts}`
  }
  return job.status === "paused" ? "Paused" : job.status
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`
}

/** Live stage/inactivity/contact ages for status surfaces. */
export function progressSummary(job: JobView, now = Date.now()): string | undefined {
  if (job.status === "awaiting_approval" && job.integrationStatus === undefined) return "waiting for human review"
  const progress = job.progress
  if (!progress) return undefined
  const retryAt = job.publication?.retryAt ?? job.gate?.noticeFailure?.retryAt
  if (job.status === "blocked" && retryAt !== undefined && retryAt > now) {
    return `waiting for ${job.publication?.retryAt === retryAt ? "publication" : "review notice"} retry at ${new Date(retryAt).toISOString()}`
  }
  const stage = stallStageLabel(progress.stage)
  const observation = progress.lastObservedAt === null
    ? "last successful observation unknown"
    : `last successful observation ${formatDuration(now - progress.lastObservedAt)} ago`
  // A stall marker is only meaningful while the stage-stall blocker owns the
  // job; a stale record from a finished episode must not colour the status.
  if (job.status === "blocked" && job.blocker?.code === "stage_stalled" && progress.stalledAt !== null) {
    const threshold = progress.thresholdSeconds === null
      ? "configured threshold"
      : `threshold ${formatDuration(progress.thresholdSeconds * 1_000)}`
    return `Suspected stall in ${stage} ${progress.activity} attempt ${progress.attempt} · no meaningful progress ${formatDuration(now - progress.lastProgressAt)} · ${observation} · ${threshold} · liveness indeterminate`
  }
  return `${stage} ${progress.activity} attempt ${progress.attempt} · last progress ${formatDuration(now - progress.lastProgressAt)} ago · ${observation}`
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
