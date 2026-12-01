import type { ProjectCatalogEntry, ProjectOverview, AttentionJob, GlobalCapacity } from "../project-contract.js"

export interface ProjectCounts {
  readonly queued: number | null
  readonly running: number | null
  readonly review: number | null
  readonly intervention: number | null
  readonly completed: number | null
}

export interface ProjectSummary {
  readonly entry: ProjectCatalogEntry
  readonly overview: ProjectOverview | null
  readonly error: string | null
  readonly counts: ProjectCounts
}

export interface TaskfeedDashboardModel {
  readonly projects: readonly ProjectSummary[]
  readonly capacity: GlobalCapacity | null
  readonly capacityError: string | null
  readonly capacityInconsistent: boolean
  readonly configuredProjects: number
  readonly availableProjects: number
  readonly queued: number | null
  readonly running: number | null
  readonly reviews: number | null
  readonly interventions: number | null
  readonly attention: readonly AttentionJob[]
}

const EMPTY_COUNTS: ProjectCounts = {
  queued: null,
  running: null,
  review: null,
  intervention: null,
  completed: null,
}

function countsFor(overview: ProjectOverview | null): ProjectCounts {
  if (!overview) return EMPTY_COUNTS
  return {
    queued: overview.counts.discovered + overview.counts.queued,
    running: overview.counts.starting + overview.counts.running,
    review: overview.counts.awaiting_approval,
    intervention: overview.counts.blocked + overview.counts.paused,
    completed: overview.counts.completed,
  }
}

function attentionRank(status: AttentionJob["status"]): number {
  if (status === "blocked") return 0
  if (status === "paused") return 1
  if (status === "awaiting_approval") return 2
  return 3
}

export function compareAttention(left: AttentionJob, right: AttentionJob): number {
  return (
    attentionRank(left.status) - attentionRank(right.status) ||
    right.updatedAt - left.updatedAt ||
    left.project.id.localeCompare(right.project.id) ||
    left.jobID.localeCompare(right.jobID)
  )
}

export function dashboardModel(input: {
  entries: readonly ProjectCatalogEntry[]
  overviews: ReadonlyMap<string, ProjectOverview>
  errors?: ReadonlyMap<string, string>
  capacity?: GlobalCapacity | null
  capacityError?: string | null
}): TaskfeedDashboardModel {
  const projects = input.entries.map((entry) => {
    const key = entry.project.id + "\u0000" + entry.project.canonical
    const overview = input.overviews.get(key) ?? null
    return {
      entry,
      overview,
      error: input.errors?.get(key) ?? entry.issue,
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
  const limits = new Set(
    projects
      .map((project) => project.overview?.scheduler.globalLimit)
      .filter((limit): limit is number => limit !== undefined),
  )
  const attention = projects.flatMap((project) => project.overview?.attention ?? []).sort(compareAttention)
  return {
    projects,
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
    queued: sum((project) => project.counts.queued),
    running: sum((project) => project.counts.running),
    reviews: sum((project) => project.counts.review),
    interventions: sum((project) => project.counts.intervention),
    attention,
  }
}
