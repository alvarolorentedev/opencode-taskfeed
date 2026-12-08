import type { AdmissionAuthorization, IssueTask } from "./types.js"
import { JobSchema, stallActivity, type ExecutionMode, type Job, type JobStatus, type JobView, type StatusLabels } from "./types.js"
import { parsePriority } from "./priority.js"

const ALLOWED: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  discovered: ["queued", "blocked", "cancelled"],
  queued: ["starting", "blocked", "cancelled"],
  starting: ["queued", "completed", "running", "awaiting_approval", "paused", "blocked", "failed", "cancelled"],
  running: ["awaiting_approval", "paused", "blocked", "failed", "completed", "cancelled"],
  awaiting_approval: ["paused", "running", "blocked", "failed", "completed", "cancelled"],
  paused: ["running", "queued", "awaiting_approval", "blocked", "failed", "completed", "cancelled"],
  blocked: ["starting", "queued", "running", "awaiting_approval", "paused", "failed", "cancelled", "completed"],
  completed: [],
  failed: ["awaiting_approval", "completed", "starting", "queued", "blocked", "cancelled"],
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
  // Progress evidence belongs to an active attempt only; a queued retry or a
  // terminal state must not inherit it.
  const progress = to === "queued" || to === "completed" || to === "cancelled" || to === "failed"
    ? { stageProgress: undefined }
    : {}
  return JobSchema.parse({
    ...job,
    ...patch,
    ...progress,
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
    schemaVersion: 1,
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
    case "paused":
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
}): LabelPlan {
  const statuses = Object.values(input.labels)
  const desired = desiredStatusLabel(input.status, input.labels)
  const add = desired && !input.applied.includes(desired) ? [desired] : []
  const remove = new Set<string>()
  for (const label of input.applied) if (label !== desired && statuses.includes(label)) remove.add(label)
  const triggers = input.ready.filter((label) => input.triggerLabels.includes(label))
  if (input.status !== "discovered" && input.status !== "queued") {
    for (const label of triggers) remove.add(label)
  }
  if (input.status === "cancelled") {
    for (const label of statuses) if (input.applied.includes(label)) remove.add(label)
    for (const label of triggers) remove.add(label)
  }
  for (const label of add) remove.delete(label)
  return { add, remove: [...remove].filter((label) => !add.includes(label)) }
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
    sessionID: job.executionRef?.sessionID ?? job.executionRef?.rootSessionID ?? null,
    runID: job.executionRef?.runID ?? null,
    workspaceDirectory: job.workspace?.directory ?? null,
    capacity: job.capacity,
    gate: job.gate,
    pendingDecision: job.pendingDecision,
    ...(job.integrationReview ? { integrationStatus: job.integrationReview.status } : {}),
    blocker: job.blocker,
    cancellation: job.cancellation,
    progress: job.stageProgress
      ? {
          stage: job.stageProgress.stage,
          activity: stallActivity(job.stageProgress),
          attempt: job.stageProgress.attempt,
          startedAt: job.stageProgress.startedAt,
          lastProgressAt: job.stageProgress.at,
          lastObservedAt: job.stageProgress.observedAt ?? job.executionRef?.lastObservedAt ?? null,
          stalledAt: job.stageProgress.stalledAt ?? null,
          thresholdSeconds: job.stageProgress.thresholdSeconds ?? null,
        }
      : null,
    queueReason,
    labels: [job.task.repository, ...job.labels.applied],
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
