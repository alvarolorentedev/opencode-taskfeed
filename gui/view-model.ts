import type { JobStatus } from "./types.js"
import type { GlobalCapacity, ProjectCatalogEntry, ProjectJob, ProjectOverview, ProjectRef } from "./types.js"
import { TASKFEED_LANES, laneForStatus, type TaskfeedLaneID } from "./kanban.js"
import { repositoryDisplayName, repositoryIdentity, repositoryIdentityFor } from "./repository-identity.js"

export interface ProjectCounts {
  readonly queued: number | null
  readonly running: number | null
  readonly review: number | null
  readonly publishing: number | null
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

export type AttentionKind = "review" | "blocked" | "failed" | "scheduler" | "recovery"

export interface AttentionCondition {
  readonly id: string
  readonly kind: AttentionKind
  readonly project: ProjectRef
  readonly repositoryKey: string
  readonly repository: string
  readonly projectName: string
  readonly jobID: string | null
  readonly taskTitle: string | null
  readonly issueNumber: number | null
  readonly reason: string
  readonly sessionID: string | null
  readonly pullRequestURL: string | null
}

export interface CapacityOwner {
  readonly project: ProjectRef
  readonly projectName: string
  readonly leader: boolean
  readonly ready: boolean
  readonly limit: number
  readonly used: number
  readonly ambiguous: number
  readonly reason: string | null
}

export interface RepositorySummary {
  readonly key: string
  readonly name: string
  readonly repository: string
  readonly projects: readonly ProjectSummary[]
  readonly jobs: readonly AggregateJob[]
  readonly counts: ProjectCounts
  readonly attention: readonly AttentionCondition[]
  readonly capacity: readonly CapacityOwner[]
  readonly state: "attention" | "executing" | "idle" | "unavailable"
}

export interface TaskfeedDashboardModel {
  readonly repositories: readonly RepositorySummary[]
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
  readonly publishing: number | null
  readonly interventions: number | null
  readonly conditions: readonly AttentionCondition[]
}

const EMPTY_COUNTS: ProjectCounts = {
  queued: null,
  running: null,
  review: null,
  publishing: null,
  intervention: null,
  completed: null,
}

export function projectKey(project: ProjectRef): string {
  return project.canonical
}

/** A key safe for DOM option values, where a NUL separator is not valid. */
export function projectFilterValue(project: ProjectRef): string {
  return project.canonical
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
    publishing: overview.counts.publishing,
    intervention: overview.counts.blocked + overview.counts.failed,
    completed: overview.counts.completed,
  }
}

export function aggregateJobSummary(job: ProjectJob): string {
  if (job.status === "awaiting_approval") {
    return job.pullRequestNumber ? `PR #${job.pullRequestNumber}` : "Awaiting approval"
  }
  if (job.status === "publishing") {
    return job.pullRequestNumber ? `Publishing PR #${job.pullRequestNumber}` : "Publishing"
  }
  if (job.status === "blocked") return job.blocker ?? "Blocked"
  if (job.status === "failed") return job.lastError ?? "Failed"
  if (job.status === "starting" || job.status === "running") return `Execution ${job.attempts}`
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

function projectConditions(project: ProjectSummary, repositoryKey: string, repository: string): AttentionCondition[] {
  const entry = project.entry
  const base = {
    project: entry.project,
    repositoryKey,
    repository,
    projectName: entry.name,
    sessionID: null,
    pullRequestURL: null,
    taskTitle: null,
    issueNumber: null,
    jobID: null,
  }
  const conditions: AttentionCondition[] = []
  if (entry.availability === "unavailable") {
    conditions.push({ ...base, id: `scheduler:${entry.project.canonical}`, kind: "scheduler", reason: project.error ?? "Taskfeed cannot reach this project" })
  } else if (entry.inspection?.config === "invalid") {
    conditions.push({ ...base, id: `scheduler:${entry.project.canonical}`, kind: "scheduler", reason: "Taskfeed configuration is invalid" })
  } else if (project.overview?.scheduler.enabled && project.overview.scheduler.leader && !project.overview.scheduler.ready) {
    conditions.push({ ...base, id: `scheduler:${entry.project.canonical}`, kind: "scheduler", reason: project.overview.scheduler.lastError ?? "The Taskfeed scheduler is not ready" })
  }
  for (const job of project.overview?.jobs ?? []) {
    const target = { ...base, jobID: job.jobID, sessionID: job.sessionID, pullRequestURL: job.pullRequestURL, taskTitle: job.task.title, issueNumber: job.task.issueNumber }
    if (job.canRecoverOrphan) {
      conditions.push({ ...target, id: `recovery:${entry.project.canonical}:${job.jobID}`, kind: "recovery", reason: "An interrupted execution needs a recovery decision" })
    } else if (job.status === "failed") {
      conditions.push({ ...target, id: `failed:${entry.project.canonical}:${job.jobID}`, kind: "failed", reason: job.lastError ?? "Execution failed and needs intervention" })
    } else if (job.status === "blocked") {
      conditions.push({ ...target, id: `blocked:${entry.project.canonical}:${job.jobID}`, kind: "blocked", reason: job.blocker ?? "Task is blocked and needs intervention" })
    } else if (job.status === "awaiting_approval" && job.pullRequestURL) {
      conditions.push({ ...target, id: `review:${entry.project.canonical}:${job.jobID}`, kind: "review", reason: `Pull request #${job.pullRequestNumber ?? ""} is ready for human review` })
    }
  }
  return conditions
}

function sumCounts(projects: readonly ProjectSummary[]): ProjectCounts {
  const output: Record<keyof ProjectCounts, number | null> = { ...EMPTY_COUNTS }
  for (const key of Object.keys(EMPTY_COUNTS) as (keyof ProjectCounts)[]) {
    let total = 0
    let unknown = false
    for (const project of projects) {
      const value = project.counts[key]
      if (value === null) unknown = true
      else total += value
    }
    output[key] = unknown ? null : total
  }
  return output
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
  const projectRepositories = projects.map((project) => {
    const repository = project.overview?.config.repository ??
      project.entry.inspection?.repository ??
      project.overview?.jobs.find((job) => repositoryIdentity(job.task.repository) !== null)?.task.repository ??
      null
    const key = repositoryIdentityFor(repository, project.entry.project.canonical)
    return {
      project,
      key,
      name: repositoryDisplayName(repository, project.entry.name),
      repository: repository ?? project.entry.name,
      conditions: projectConditions(project, key, repository ?? project.entry.name),
    }
  })
  const sortedProjects = [...projectRepositories].sort(
    (left, right) =>
      Number(right.conditions.length > 0) - Number(left.conditions.length > 0) ||
      Number(right.project.entry.availability === "unavailable") - Number(left.project.entry.availability === "unavailable") ||
      left.name.localeCompare(right.name),
  )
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
      left.job.project.canonical.localeCompare(right.job.project.canonical) ||
      right.job.updatedAt - left.job.updatedAt ||
      left.key.localeCompare(right.key),
  )
  const groups = new Map<string, typeof projectRepositories>()
  for (const item of sortedProjects) {
    const members = groups.get(item.key) ?? []
    members.push(item)
    groups.set(item.key, members)
  }
  const conditions = sortedProjects.flatMap((item) => item.conditions)
  const groupedProjects = [...groups.values()].flatMap((members) => members.map((item) => item.project))
  const repositories: RepositorySummary[] = [...groups].map(([key, members]) => {
    const membersByProject = new Set(members.map((item) => item.project.entry.project.canonical))
    const groupJobs = jobs.filter((item) => membersByProject.has(item.job.project.canonical))
    const attention = members.flatMap((item) => item.conditions)
    const unavailable = members.every((item) => item.project.entry.availability === "unavailable")
    const executing = groupJobs.some((item) => item.status === "starting" || item.status === "running" || item.status === "publishing")
    return {
      key,
      name: members[0]!.name,
      repository: members[0]!.repository,
      projects: members.map((item) => item.project),
      jobs: groupJobs,
      counts: sumCounts(members.map((item) => item.project)),
      attention,
      capacity: members.flatMap((item): CapacityOwner[] => {
        const scheduler = item.project.overview?.scheduler
        return scheduler ? [{
          project: item.project.entry.project,
          projectName: item.project.entry.name,
          leader: scheduler.leader,
          ready: scheduler.ready,
          limit: scheduler.globalLimit,
          used: scheduler.globalUsed,
          ambiguous: scheduler.globalAmbiguous,
          reason: scheduler.lastError,
        }] : []
      }),
      state: attention.length > 0 ? "attention" : unavailable ? "unavailable" : executing ? "executing" : "idle",
    }
  })
  return {
    repositories,
    projects: groupedProjects,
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
    publishing: unknownTotals ? null : sum((project) => project.counts.publishing),
    interventions: unknownTotals ? null : sum((project) => project.counts.intervention),
    conditions,
  }
}
