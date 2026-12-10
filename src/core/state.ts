import type { AdmissionAuthorization, IssueTask } from "./types.js"
import { JobSchema, type ExecutionMode, type Job, type JobStatus, type JobView, type StatusLabels } from "./types.js"
import { parsePriority } from "./priority.js"

const ALLOWED: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  discovered: ["queued", "blocked", "cancelled"],
  queued: ["starting", "blocked", "cancelled"],
  starting: ["queued", "completed", "running", "awaiting_approval", "blocked", "failed", "cancelled"],
  running: ["awaiting_approval", "blocked", "failed", "completed", "cancelled"],
  awaiting_approval: ["running", "integrating", "blocked", "failed", "completed", "cancelled"],
  integrating: ["awaiting_approval", "blocked", "failed", "completed", "cancelled"],
  blocked: ["starting", "queued", "running", "awaiting_approval", "integrating", "failed", "cancelled", "completed"],
  completed: [],
  failed: ["awaiting_approval", "integrating", "completed", "starting", "queued", "blocked", "cancelled"],
  cancelled: ["queued"],
}

export class InvalidTransition extends Error {
  constructor(
    readonly from: JobStatus,
    readonly to: JobStatus,
  ) {
    super(`invalid Taskfeed job transition: ${from} -> ${to}`)
    this.name = "InvalidTransition"
  }
}

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED[from].includes(to)
}

export function transition(
  job: Job,
  to: JobStatus,
  message: string,
  at: number,
  patch: Partial<Job> = {},
): Job {
  // Repeated scheduler observations of an existing blocked state are idempotent:
  // refresh the blocker without bumping the revision or appending duplicate events.
  if (job.status === "blocked" && to === "blocked") {
    return JobSchema.parse({ ...job, ...patch, status: to, updatedAt: at })
  }
  if (!canTransition(job.status, to)) throw new InvalidTransition(job.status, to)
  const event = { at, status: to, message: message.slice(0, 500) }
  return JobSchema.parse({
    ...job,
    ...patch,
    status: to,
    revision: job.revision + 1,
    updatedAt: at,
    ...(to === "completed" || to === "cancelled" ? { completedAt: at } : {}),
    events: [...job.events, event].slice(-50),
  })
}

export function isTerminal(status: JobStatus): boolean {
  return status === "completed" || status === "cancelled"
}

export function taskKeyFor(repository: string, issueNumber: number): string {
  return `github:${repository.toLowerCase()}#${issueNumber}`
}

export function createJob(input: {
  projectKey: string
  issue: IssueTask
  execution: ExecutionMode
  idempotencyKey: string
  admission?: AdmissionAuthorization
  statusLabels: StatusLabels
  now: number
  jobID: string
}): Job {
  const taskKey = taskKeyFor(input.issue.repository, input.issue.number)
  return JobSchema.parse({
    schemaVersion: 2,
    jobID: input.jobID,
    projectKey: input.projectKey,
    taskKey,
    task: {
      source: "github",
      repository: input.issue.repository,
      issueNumber: input.issue.number,
      issueURL: input.issue.url,
      title: input.issue.title,
      bodyHash: input.issue.bodyHash,
      enqueuedBy: input.issue.enqueuedBy,
      enqueuedAt: input.issue.enqueuedAt,
      updatedAt: input.issue.updatedAt,
    },
    originalRequirements: { bodyHash: input.issue.bodyHash, body: input.issue.body.slice(0, 8_000) },
    status: "queued",
    priority: parsePriority(input.issue.labels).priority,
    revision: 1,
    attempts: 0,
    feedbackIterations: 0,
    idempotencyKey: input.idempotencyKey,
    execution: input.execution,
    ...(input.admission === undefined ? {} : { admission: input.admission }),
    workspace: null,
    executionRef: null,
    gate: null,
    pendingDecision: null,
    publication: null,
    capacity: null,
    blocker: null,
    labels: { ready: [...input.issue.labels], applied: [] },
    createdAt: input.now,
    updatedAt: input.now,
    events: [{ at: input.now, status: "queued", message: "Issue discovered and queued" }],
  })
}

export function desiredStatusLabel(status: JobStatus, labels: StatusLabels): string | undefined {
  switch (status) {
    case "discovered":
    case "queued":
    case "cancelled":
      return undefined
    case "starting":
    case "running":
    case "integrating":
      return labels.running
    case "awaiting_approval":
      return labels.review
    case "blocked":
    case "failed":
      return labels.blocked
    case "completed":
      return labels.completed
  }
}

export interface LabelPlan {
  readonly add: readonly string[]
  readonly remove: readonly string[]
}

export function labelPlan(input: {
  status: JobStatus
  ready: readonly string[]
  applied: readonly string[]
  labels: StatusLabels
  triggerLabels: readonly string[]
  pullApplied?: readonly string[]
}): LabelPlan & { pull?: LabelPlan } {
  const statuses = Object.values(input.labels)
  const desired = desiredStatusLabel(input.status, input.labels)
  const issueLabel = input.pullApplied === undefined || input.status === "completed" ? desired : undefined
  const add = issueLabel && !input.applied.includes(issueLabel) ? [issueLabel] : []
  const remove = new Set<string>()
  for (const label of input.applied) if (label !== issueLabel && statuses.includes(label)) remove.add(label)
  const triggers = input.ready.filter((label) => input.triggerLabels.includes(label))
  if (input.status !== "discovered" && input.status !== "queued") {
    for (const label of triggers) remove.add(label)
  }
  for (const label of add) remove.delete(label)
  const pullLabel = input.status === "completed" ? undefined : desired
  const pull = input.pullApplied === undefined ? undefined : {
    add: pullLabel && !input.pullApplied.includes(pullLabel) ? [pullLabel] : [],
    remove: input.pullApplied.filter((label) => label !== pullLabel && statuses.includes(label)),
  }
  return { add, remove: [...remove], ...(pull === undefined ? {} : { pull }) }
}

export function toJobView(job: Job, queueReason: string | null = null): JobView {
  return {
    jobID: job.jobID,
    task: job.task,
    status: job.status,
    priority: job.priority,
    revision: job.revision,
    attempts: job.attempts,
    feedbackIterations: job.feedbackIterations,
    execution: job.execution,
    branch: job.workspace?.branch ?? null,
    commitSHA: job.completion?.headSHA ?? job.gate?.remoteHeadSHA ?? job.gate?.commitSHA ?? null,
    pullRequestURL: job.gate?.pullRequestURL ?? job.publication?.pullRequestURL ?? null,
    pullRequestNumber: job.gate?.pullRequestNumber ?? job.publication?.pullRequestNumber ?? null,
    publication: job.publication,
    sessionID: job.executionRef?.sessionID ?? job.executionRef?.rootSessionID ?? job.integration?.executionRef.sessionID ?? null,
    runID: job.executionRef?.runID ?? job.integration?.executionRef.runID ?? null,
    workspaceDirectory: job.workspace?.directory ?? null,
    capacity: job.capacity,
    gate: job.gate,
    pendingDecision: job.pendingDecision,
    ...(job.integration ? { integrationStatus: job.integration.status } : {}),
    ...(job.executionOutcome === undefined ? {} : { executionOutcome: job.executionOutcome }),
    waiting: job.waiting ?? null,
    blocker: job.blocker,
    cancellation: job.cancellation,
    queueReason,
    labels: [job.task.repository, ...job.labels.applied, ...(job.labels.pullApplied ?? [])],
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt ?? null,
    completedAt: job.completedAt ?? null,
    lastError: job.lastError ?? null,
    ...(job.externalOutcome === undefined ? {} : { externalOutcome: job.externalOutcome }),
  }
}

export function parseJob(value: unknown): Job {
  return JobSchema.parse(value)
}
