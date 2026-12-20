import type {
  GlobalCapacity,
  JobView,
  MaintenanceReport,
  OrphanAssessmentView,
  ProjectInspection,
  ProjectOverview,
  ProjectRef,
  TaskfeedOperation,
  TaskfeedSnapshot,
} from "./types.js"

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === "string") return error.message
  return String(error)
}

const CONTROL = /[\u0000-\u001f\u007f]/u
const PARENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/u

export function isSafePath(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(value) &&
    !PARENT.test(value) &&
    !CONTROL.test(value)
}

export function parseProjectRef(value: unknown): ProjectRef | undefined {
  if (!isRecord(value)) return undefined
  const { id, canonical } = value
  if (typeof id !== "string" || id.length === 0 || id.length > 1024 || CONTROL.test(id)) return undefined
  if (!isSafePath(canonical)) return undefined
  return { id, canonical }
}

export interface LocationInfo {
  readonly directory: string
  readonly project: ProjectRef
}

export function parseLocation(value: unknown): LocationInfo | undefined {
  if (!isRecord(value)) return undefined
  const project = parseProjectRef(value.project)
  if (!project || !isSafePath(value.directory)) return undefined
  return { directory: value.directory, project }
}

export function sameProject(
  left?: Pick<ProjectRef, "canonical"> | null,
  right?: Pick<ProjectRef, "canonical"> | null,
): boolean {
  return Boolean(left && right && left.canonical === right.canonical)
}

export function matchesProjectLocation(
  location: { readonly directory: string; readonly project: Pick<ProjectRef, "id" | "canonical"> },
  project: Pick<ProjectRef, "id" | "canonical">,
  directory: string = project.canonical,
): boolean {
  return location.directory === directory && sameProject(location.project, project)
}

export function parseInspection(value: unknown): ProjectInspection {
  if (!isRecord(value)) throw new Error("Taskfeed returned an invalid project inspection")
  const project = parseProjectRef(value.project)
  if (!project) throw new Error("Taskfeed returned an invalid project reference")
  if (!["valid", "missing", "invalid", "unknown"].includes(value.config)) {
    throw new Error("Taskfeed returned an invalid project configuration state")
  }
  if (value.repository !== null && typeof value.repository !== "string") {
    throw new Error("Taskfeed returned an invalid project repository")
  }
  let automation: ProjectInspection["automation"] = null
  if (value.automation !== null) {
    if (!isRecord(value.automation) || typeof value.automation.enabled !== "boolean" || typeof value.automation.paused !== "boolean") {
      throw new Error("Taskfeed returned an invalid automation state")
    }
    automation = { enabled: value.automation.enabled, paused: value.automation.paused }
  }
  if (typeof value.shouldActivate !== "boolean") throw new Error("Taskfeed returned an invalid activation state")
  const issues = ["checkout_unavailable", "stale_project", "moved_project", "invalid_config", "state_unavailable"]
  if (value.issue !== null && !issues.includes(value.issue)) throw new Error("Taskfeed returned an invalid project issue")
  return {
    project,
    config: value.config,
    repository: value.repository,
    automation,
    shouldActivate: value.shouldActivate,
    issue: value.issue,
  }
}

export function parseSnapshot(value: unknown): TaskfeedSnapshot {
  if (!isRecord(value) || !isRecord(value.plugin) || !isRecord(value.project) || !isRecord(value.config) || !isRecord(value.scheduler) || !Array.isArray(value.jobs)) {
    throw new Error("Taskfeed returned an invalid snapshot")
  }
  const project = parseProjectRef(value.project)
  if (!project || !isSafePath(value.project.directory)) throw new Error("Taskfeed returned an invalid project snapshot")
  if (value.project.id !== project.id || value.project.canonical !== project.canonical) {
    throw new Error("Taskfeed returned an inconsistent project identity")
  }
  for (const job of value.jobs) {
    if (!isRecord(job) || typeof job.jobID !== "string" || !isRecord(job.task)) {
      throw new Error("Taskfeed returned an invalid job")
    }
  }
  return value as unknown as TaskfeedSnapshot
}

export function parseOperation(value: unknown): TaskfeedOperation {
  if (!isRecord(value) || !["pending", "succeeded", "refused", "failed"].includes(value.outcome) || !("message" in value)) {
    throw new Error("Taskfeed returned an invalid operation result")
  }
  if (value.message !== null && typeof value.message !== "string") {
    throw new Error("Taskfeed returned an invalid operation message")
  }
  return { outcome: value.outcome, message: value.message, snapshot: parseSnapshot(value.snapshot) }
}

export function parseOverview(value: unknown): ProjectOverview {
  if (!isRecord(value) || !isRecord(value.config) || !isRecord(value.scheduler) || !isRecord(value.counts) || !Array.isArray(value.jobs)) {
    throw new Error("Taskfeed returned an invalid project overview")
  }
  const project = parseProjectRef(value.project)
  if (!project) throw new Error("Taskfeed returned an invalid project overview identity")
  return { ...(value as any), project } as ProjectOverview
}

export function parseGlobalCapacity(value: unknown): GlobalCapacity {
  if (
    !isRecord(value) ||
    !Number.isInteger(value.limit) || value.limit < 1 ||
    !Number.isInteger(value.used) || value.used < 0 ||
    !Number.isInteger(value.ambiguous) || value.ambiguous < 0
  ) {
    throw new Error("Taskfeed returned an invalid global capacity")
  }
  return { limit: value.limit, used: value.used, ambiguous: value.ambiguous }
}

export function parseOrphanAssessment(value: unknown): OrphanAssessmentView {
  if (!isRecord(value) || typeof value.jobID !== "string" || !Number.isInteger(value.revision) || typeof value.message !== "string") {
    throw new Error("Taskfeed returned an invalid orphan assessment")
  }
  const outcomes = ["inactive", "attestation_required", "refused_active", "refused_unavailable", "ineligible"]
  if (!outcomes.includes(value.outcome)) throw new Error("Taskfeed returned an invalid orphan assessment outcome")
  return value as unknown as OrphanAssessmentView
}

export function parseMaintenance(value: unknown): MaintenanceReport {
  if (!isRecord(value) || !Array.isArray(value.findings)) throw new Error("Taskfeed returned an invalid maintenance report")
  const findings = value.findings.map((item: unknown) => {
    if (!isRecord(item) || typeof item.title !== "string" || typeof item.detail !== "string") {
      throw new Error("Taskfeed returned an invalid maintenance finding")
    }
    return { title: item.title, detail: item.detail }
  })
  return { findings }
}

export interface PluginInfoView {
  readonly id?: string
  readonly state?: { readonly status?: string }
}

export function parsePluginList(value: unknown): readonly PluginInfoView[] | undefined {
  const candidate = isRecord(value) && Array.isArray(value.data) ? value.data : Array.isArray(value) ? value : undefined
  if (!candidate) return undefined
  return candidate.filter(isRecord) as unknown as readonly PluginInfoView[]
}

export function parseSessionInfo(value: unknown): { id: string; projectID: string; location: { directory: string } } | undefined {
  const candidate = isRecord(value) && isRecord(value.data) ? value.data : value
  if (!isRecord(candidate) || typeof candidate.id !== "string" || typeof candidate.projectID !== "string" || !isRecord(candidate.location) || typeof candidate.location.directory !== "string") {
    return undefined
  }
  return candidate as unknown as { id: string; projectID: string; location: { directory: string } }
}

export function jobPhase(job: Pick<JobView, "status">): "queued" | "executing" | "publishing" | "review" | "done" {
  if (job.status === "discovered" || job.status === "queued") return "queued"
  if (job.status === "starting" || job.status === "running") return "executing"
  if (job.status === "publishing") return "publishing"
  if (job.status === "awaiting_approval") return "review"
  return "done"
}
