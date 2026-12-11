import type { JobStatus } from "../core/types.js"
import type { GlobalCapacity, ProjectCatalogEntry, ProjectJob, ProjectOverview, ProjectRef } from "../project-contract.js"
import { TASKFEED_LANES, laneForStatus, type TaskfeedLaneID } from "./kanban.js"

export interface ProjectCounts {
  readonly queued: number | null
  readonly running: number | null
  readonly review: number | null
  readonly integrating: number | null
  readonly intervention: number | null
  readonly completed: number | null
}

export interface ProjectSummary {
  readonly entry: ProjectCatalogEntry
  readonly overview: ProjectOverview | null
  readonly error: string | null
  readonly counts: ProjectCounts
}

/** One ongoing job with the project identity that makes its ID unambiguous. */
export interface AggregateJob {
  readonly key: string
  readonly jobID: string
  readonly status: JobStatus
  readonly projectName: string
  readonly summary: string
  readonly job: ProjectJob
}

export interface AggregateFilter {
  readonly project?: string | null
  readonly lane?: TaskfeedLaneID | null
}

export interface TaskfeedDashboardModel {
  readonly projects: readonly ProjectSummary[]
  readonly jobs: readonly AggregateJob[]
  /** `current` on hosts without a project registry; the single readable project is not an all-projects total. */
  readonly scope: "all" | "current"
  readonly capacity: GlobalCapacity | null
  readonly capacityError: string | null
  readonly capacityInconsistent: boolean
  readonly configuredProjects: number
  readonly availableProjects: number
  readonly queued: number | null
  readonly running: number | null
  readonly reviews: number | null
  readonly integrating: number | null
  readonly interventions: number | null
}

const EMPTY_COUNTS: ProjectCounts = {
  queued: null,
  running: null,
  review: null,
  integrating: null,
  intervention: null,
  completed: null,
}

export function projectKey(project: ProjectRef): string {
  return `${project.id}\u0000${project.canonical}`
}

/** A key safe for DOM option values, where a NUL separator is not valid. */
export function projectFilterValue(project: ProjectRef): string {
  return JSON.stringify([project.id, project.canonical])
}

export function aggregateJobKey(job: ProjectJob): string {
  return `${projectKey(job.project)}\u0000${job.jobID}`
}

function countsFor(overview: ProjectOverview | null): ProjectCounts {
  if (!overview) return EMPTY_COUNTS
  return {
    queued: overview.counts.discovered + overview.counts.queued,
    running: overview.counts.starting + overview.counts.running,
    review: overview.counts.awaiting_approval,
    integrating: overview.counts.integrating,
    intervention: overview.counts.blocked + overview.counts.failed,
    completed: overview.counts.completed,
  }
}

export function aggregateJobSummary(job: ProjectJob): string {
  if (job.status === "awaiting_approval") {
    return job.pullRequestNumber ? `PR #${job.pullRequestNumber}` : "Awaiting approval"
  }
  if (job.status === "integrating") {
    return job.pullRequestNumber ? `Integrating PR #${job.pullRequestNumber}` : "Integrating"
  }
  if (job.status === "blocked") return job.blocker ?? "Blocked"
  if (job.status === "failed") return job.lastError ?? job.executionOutcome ?? "Failed"
  if (job.status === "starting" || job.status === "running") return `Attempt ${job.attempts}`
  if (job.queueReason) return job.queueReason
  if (job.status === "discovered" || job.status === "queued") return "Waiting for slot"
  return job.status
}

function aggregateRank(status: JobStatus): number {
  return TASKFEED_LANES.findIndex((lane) => (lane.statuses as readonly JobStatus[]).includes(status))
}

export function filterAggregateJobs(
  jobs: readonly AggregateJob[],
  filter: AggregateFilter = {},
): readonly AggregateJob[] {
  return jobs.filter(
    (item) =>
      (!filter.project || projectFilterValue(item.job.project) === filter.project) &&
      (!filter.lane || laneForStatus(item.status) === filter.lane),
  )
}

export function dashboardModel(input: {
  entries: readonly ProjectCatalogEntry[]
  overviews: ReadonlyMap<string, ProjectOverview>
  errors?: ReadonlyMap<string, string>
  capacity?: GlobalCapacity | null
  capacityError?: string | null
  scope?: "all" | "current"
  /** True while registry discovery is loading or failed: totals are unknown, not zero. */
  unknownCounts?: boolean
}): TaskfeedDashboardModel {
  const projects = input.entries.map((entry) => {
    const overview = input.overviews.get(projectKey(entry.project)) ?? null
    return {
      entry,
      overview,
      error: input.errors?.get(projectKey(entry.project)) ?? entry.issue,
      counts: countsFor(overview),
    }
  })
  const sum = (pick: (project: ProjectSummary) => number | null): number | null => {
    let total = 0
    let unknown = false
    for (const project of projects) {
      const count = pick(project)
      if (count === null) {
        if (
          project.entry.availability === "unavailable" ||
          project.entry.inspection?.config === "valid" ||
          project.entry.inspection?.config === "invalid" ||
          project.entry.inspection?.shouldActivate === true
        ) {
          unknown = true
        }
        continue
      }
      total += count
    }
    return unknown ? null : total
  }
  // A failed single-project read is unknown, not a zero total.
  const unknownCurrent = input.scope === "current" && projects.length === 0
  const unknownTotals = input.unknownCounts === true || unknownCurrent
  const limits = new Set(
    projects
      .map((project) => project.overview?.scheduler.globalLimit)
      .filter((limit): limit is number => limit !== undefined),
  )
  const jobs: AggregateJob[] = []
  const seen = new Set<string>()
  for (const project of projects) {
    for (const job of project.overview?.jobs ?? []) {
      const key = aggregateJobKey(job)
      if (seen.has(key)) continue
      seen.add(key)
      jobs.push({
        key,
        jobID: job.jobID,
        status: job.status,
        projectName: project.entry.name,
        summary: aggregateJobSummary(job),
        job,
      })
    }
  }
  jobs.sort(
    (left, right) =>
      aggregateRank(left.status) - aggregateRank(right.status) ||
      left.projectName.localeCompare(right.projectName) ||
      left.job.project.id.localeCompare(right.job.project.id) ||
      right.job.updatedAt - left.job.updatedAt ||
      left.key.localeCompare(right.key),
  )
  return {
    projects,
    jobs,
    scope: input.scope ?? "all",
    capacity: input.capacity ?? null,
    capacityError: input.capacityError ?? null,
    capacityInconsistent: limits.size > 1 || (input.capacity !== undefined && input.capacity !== null &&
      [...limits].some((limit) => limit !== input.capacity?.limit)),
    configuredProjects: projects.filter(
      (project) => project.entry.inspection?.config === "valid" || project.entry.inspection?.config === "invalid",
    ).length,
    availableProjects: projects.filter(
      (project) => !project.entry.archived && project.entry.availability === "available",
    ).length,
    queued: unknownTotals ? null : sum((project) => project.counts.queued),
    running: unknownTotals ? null : sum((project) => project.counts.running),
    reviews: unknownTotals ? null : sum((project) => project.counts.review),
    integrating: unknownTotals ? null : sum((project) => project.counts.integrating),
    interventions: unknownTotals ? null : sum((project) => project.counts.intervention),
  }
}
