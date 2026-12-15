import { and, assign, createMachine, initialTransition, stateIn, transition, type ActionFunction, type ProvidedActor, type StateValue } from "xstate"
import { z } from "zod"
import { WorkspacePlanSchema, WorkspaceSchema } from "./types.js"
import { ExecutionAudit, ExecutionOwnership, ExecutionScope, Handle, executionIDFor } from "./ownership.js"
export { ExecutionAudit, ExecutionOwnership, ExecutionScope, Handle } from "./ownership.js"

export const Sha = z.string().regex(/^[0-9a-f]{40}$/u)
export const JobId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u)
const Time = z.number().int().nonnegative()
const Identity = z.object({
  key: z.string().min(1), repository: z.string().min(1), number: z.number().int().positive(),
  title: z.string(), url: z.string().url(),
})
const Receipt = z.object({ id: z.string().min(1), actor: z.string().min(1), at: Time })
export const IntakeSchema = z.object({
  issue: Identity, authorization: Receipt.extend({
    events: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), actor: z.string(), at: Time })).optional(),
    command: z.object({ actorID: z.string().min(1), bodyHash: z.string().min(1) }).optional(),
  }), priority: z.number().int().min(0).max(2),
})
export type Intake = z.infer<typeof IntakeSchema>
export const ProviderSelection = z.object({ type: z.string().min(1), name: z.string().min(1) })
export const Artifact = z.object({
  number: z.number().int().positive(), url: z.string().url(), sha: Sha,
  branch: z.string().min(1), base: z.string().min(1),
})
export type Artifact = z.infer<typeof Artifact>
export const Feedback = Receipt.extend({ source: z.literal("comment").optional(), sha: Sha, text: z.string(),
  instructions: z.string().optional(), actorID: z.string().optional(), bodyHash: z.string().optional(),
  windowID: z.string().optional(), windowOpenedAt: Time.optional(), contributors: z.array(z.string()).optional() })
export type Feedback = z.infer<typeof Feedback>
export const CompletionReceipt = Receipt.extend({ sha: Sha, actorID: z.string().optional(), bodyHash: z.string().optional(), windowID: z.string().optional() })
export type CompletionReceipt = z.infer<typeof CompletionReceipt>
export const CommandReceipt = Receipt.extend({
  action: z.enum(["start", "rework", "merge", "retry", "cancel"]),
  actorID: z.string().min(1), bodyHash: z.string().min(1), windowID: z.string().optional(),
  generation: Time.optional(),
  context: z.object({ kind: z.enum(["issue", "pr"]), number: z.number().int().positive() }).optional(),
})
export type CommandReceipt = z.infer<typeof CommandReceipt>
export const Phase = z.enum(["queued", "executing", "publishing", "review", "done"])
export type Phase = z.infer<typeof Phase>
export const Outcome = z.enum(["merged", "local", "no_change", "failed", "cancelled", "closed", "external_change"])
export type Outcome = z.infer<typeof Outcome>
export const Health = z.object({
  kind: z.enum(["waiting", "blocked", "backoff", "unknown"]), code: z.string(), message: z.string(),
})
export type Health = z.infer<typeof Health>
export const OrphanRecovery = z.object({
  attempt: Time, requestID: z.string().min(1).max(512), handle: Handle.optional(),
  ownership: ExecutionOwnership.optional(),
  mode: z.enum(["confirmed", "attested"]), evidence: z.string().min(1).max(4000),
  reason: z.string().min(1).max(1000).optional(), at: Time,
})
export type OrphanRecovery = z.infer<typeof OrphanRecovery>
const Request = z.object({ id: z.string(), prompt: z.string() })
const PendingDelivery = z.object({
  origin: z.enum(["manual", "automatic"]).optional(), receiptID: z.string().min(1).optional(),
  publicationID: z.string().min(1).optional(), sha: Sha.optional(), pullNumber: z.number().int().positive().optional(),
})
export type PendingDeliveryFacts = z.infer<typeof PendingDelivery>
export type DeliveryStatus = "ready" | "uncertain" | "accepted"
const ReviewWindow = z.object({ id: z.string().min(1), openedAt: Time })
const ReviewContext = z.object({ sha: Sha, openedAt: Time })
const ReviewNotice = z.object({
  marker: z.string().min(1), windowID: z.string().min(1),
  attempts: z.number().int().min(0).max(3), misses: z.number().int().min(0).max(2),
  outcome: z.string().min(1), commentID: z.number().int().positive().optional(),
})
export type ReviewNoticeFacts = z.infer<typeof ReviewNotice>
const Conflict = z.object({
  deliveryID: z.string().min(1), agent: z.string().min(1), automatic: z.boolean().optional(),
  counted: z.boolean().optional(), failed: z.boolean().optional(), targetSHA: Sha.optional(),
})
export type ConflictFacts = z.infer<typeof Conflict>

export const JobContextSchema = IntakeSchema.extend({
  id: JobId, project: z.string().min(1), revision: Time,
  created: Time, updated: Time,
  // Monotonic execution identity and capacity generation, never the retry budget.
  attempt: Time, operationGeneration: Time.default(0),
  operationStartedAt: Time.optional(), retryEligibleAt: Time.optional(),
  selection: ProviderSelection, publication: z.boolean(),
  started: Time.optional(), plan: WorkspacePlanSchema.optional(), workspace: WorkspaceSchema.optional(),
  request: Request.optional(), handle: Handle.optional(), previous: Handle.optional(),
  ownership: ExecutionOwnership.optional(), executions: z.array(ExecutionAudit).max(20).optional(),
  recoveries: z.array(OrphanRecovery).max(10).optional(), feedback: Feedback.optional(),
  reviews: z.array(z.string()), controls: z.array(z.string()),
  commandReceipts: z.array(CommandReceipt).optional(), completionReceipts: z.array(CompletionReceipt).optional(),
  pendingDelivery: PendingDelivery.optional(),
  reviewWindow: ReviewWindow.optional(), reviewContext: ReviewContext.optional(),
  reviewNotice: ReviewNotice.optional(), conflict: Conflict.optional(),
  automaticConflicts: z.number().int().min(0).optional(), candidate: Sha.optional(), artifact: Artifact.optional(),
  summary: z.string().optional(), mergeCommit: Sha.optional(),
  health: Health.optional(), retry: z.object({ failures: Time, due: Time }).optional(), archived: z.boolean().optional(),
}).strict()
export type JobContext = z.infer<typeof JobContextSchema>

const QueuedState = z.enum(["ready", "cancelling"])
const ExecutingState = z.object({
  admission: z.enum(["pending", "dispatched"]), cancellation: z.enum(["idle", "requested"]),
}).strict()
const PublishingState = z.enum(["active", "cancelling"])
const ReviewState = z.object({
  delivery: z.enum(["awaiting", "ready", "uncertain", "accepted"]),
  cancellation: z.enum(["idle", "requested"]),
}).strict()
const DoneState = z.enum(["merged", "local", "noChange", "failed", "cancelled", "closed", "externalChange"])
export const JobStateSchema = z.union([
  z.object({ queued: QueuedState }).strict(),
  z.object({ executing: ExecutingState }).strict(),
  z.object({ publishing: PublishingState }).strict(),
  z.object({ review: ReviewState }).strict(),
  z.object({ done: DoneState }).strict(),
])
export type JobStateValue = z.infer<typeof JobStateSchema>

export const JobDocumentSchema = z.object({
  version: z.literal(1), value: JobStateSchema, context: JobContextSchema,
}).strict().superRefine((doc, ctx) => {
  const phase = phaseOf(doc.value)
  const job = doc.context
  const delivery = deliveryStatusOf(doc.value)
  const invalid = (phase === "review" && !job.artifact) ||
    (job.pendingDelivery !== undefined && (phase !== "review" || delivery === undefined)) ||
    (delivery !== undefined && !job.pendingDelivery) ||
    (job.pendingDelivery && (job.pendingDelivery.origin === "automatic"
      ? !job.pendingDelivery.publicationID || !job.pendingDelivery.sha || !job.pendingDelivery.pullNumber ||
        job.pendingDelivery.sha !== job.artifact?.sha || job.pendingDelivery.pullNumber !== job.artifact?.number
      : !job.pendingDelivery.receiptID || !job.completionReceipts?.some((receipt) => receipt.id === job.pendingDelivery!.receiptID))) ||
    (job.conflict && (!job.artifact || (job.conflict.automatic !== true &&
      !job.completionReceipts?.some((receipt) => receipt.id === job.conflict!.deliveryID)))) ||
    (job.completionReceipts && new Set(job.completionReceipts.map((receipt) => receipt.id)).size !== job.completionReceipts.length)
  if (invalid) ctx.addIssue({ code: "custom", message: "Invalid job state, delivery, conflict or receipt" })
})

export type JobDocument = z.infer<typeof JobDocumentSchema>

/** Legacy flat record shape kept only for the storage v6-v8 migration boundary and public compatibility parsing. */
export const LegacyJobRecordSchema = IntakeSchema.extend({
  id: JobId, project: z.string().min(1), phase: Phase, revision: Time,
  created: Time, updated: Time, attempt: Time, operationGeneration: Time.default(0),
  operationStartedAt: Time.optional(), retryEligibleAt: Time.optional(),
  selection: ProviderSelection, publication: z.boolean(), reserved: z.boolean(), started: Time.optional(),
  cancellation: z.boolean().optional(), plan: WorkspacePlanSchema.optional(), workspace: WorkspaceSchema.optional(),
  request: z.object({ id: z.string(), prompt: z.string(), dispatched: z.boolean() }).optional(),
  handle: Handle.optional(), previous: Handle.optional(),
  ownership: ExecutionOwnership.optional(), executions: z.array(ExecutionAudit).max(20).optional(),
  recoveries: z.array(OrphanRecovery).max(10).optional(),
  feedback: Feedback.optional(), reviews: z.array(z.string()), controls: z.array(z.string()),
  commandReceipts: z.array(CommandReceipt).optional(), completionReceipts: z.array(CompletionReceipt).optional(),
  pendingDelivery: z.object({ origin: z.enum(["manual", "automatic"]).optional(), receiptID: z.string().min(1).optional(),
    publicationID: z.string().min(1).optional(), sha: Sha.optional(), pullNumber: z.number().int().positive().optional(),
    status: z.enum(["ready", "uncertain", "accepted"]) }).optional(),
  reviewWindow: z.object({ id: z.string().min(1), openedAt: Time }).optional(),
  reviewContext: z.object({ sha: Sha, openedAt: Time }).optional(),
  reviewNotice: z.object({ marker: z.string().min(1), windowID: z.string().min(1),
    status: z.enum(["pending", "uncertain", "sent"]), attempts: z.number().int().min(0).max(3),
    misses: z.number().int().min(0).max(2), outcome: z.string().min(1), commentID: z.number().int().positive().optional() }).optional(),
  conflict: z.object({ deliveryID: z.string().min(1), agent: z.string().min(1), automatic: z.boolean().optional(),
    counted: z.boolean().optional(), failed: z.boolean().optional(), targetSHA: Sha.optional() }).optional(),
  automaticConflicts: z.number().int().min(0).optional(), candidate: Sha.optional(), artifact: Artifact.optional(),
  summary: z.string().optional(), mergeCommit: Sha.optional(), health: Health.optional(),
  retry: z.object({ failures: Time, due: Time }).optional(), outcome: Outcome.optional(), archived: z.boolean().optional(),
}).strict().superRefine((job, ctx) => {
  if (job.reserved !== (job.phase === "executing") || (job.phase === "done") !== Boolean(job.outcome) ||
      (job.phase === "review" && !job.artifact) ||
      (job.pendingDelivery && (job.phase !== "review" || (job.pendingDelivery.origin === "automatic"
        ? !job.pendingDelivery.publicationID || !job.pendingDelivery.sha || !job.pendingDelivery.pullNumber ||
          job.pendingDelivery.sha !== job.artifact?.sha || job.pendingDelivery.pullNumber !== job.artifact?.number
        : !job.pendingDelivery.receiptID || !job.completionReceipts?.some((receipt) => receipt.id === job.pendingDelivery!.receiptID)))) ||
      (job.conflict && (!job.artifact || (job.conflict.automatic !== true &&
        !job.completionReceipts?.some((receipt) => receipt.id === job.conflict!.deliveryID)))) ||
      (job.completionReceipts && new Set(job.completionReceipts.map((receipt) => receipt.id)).size !== job.completionReceipts.length)) {
    ctx.addIssue({ code: "custom", message: "Invalid phase, outcome, artifact or reservation" })
  }
})

/**
 * Public core record schema: accepts the versioned durable snapshot and the flat compatibility
 * projection exposed by `StoredJob`, and returns the parsed value unchanged.
 */
export const JobRecord = z.union([JobDocumentSchema, LegacyJobRecordSchema])

export type JobEventInput =
  | { type: "START_ACCEPTED"; authorization: Intake["authorization"]; receipt: CommandReceipt }
  | { type: "COMMAND_REJECTED"; message: string; receipt?: CommandReceipt; renewReview?: boolean }
  | { type: "CANCEL_REQUESTED"; control?: string; command?: CommandReceipt }
  | { type: "EXECUTION_DEADLINE"; health: Health }
  | { type: "RESERVE_EXECUTION"; requestID: string; prompt: string; ownership: ExecutionScope }
  | { type: "WORKSPACE_PLANNED"; plan: NonNullable<JobContext["plan"]> }
  | { type: "WORKSPACE_PREPARED"; workspace: NonNullable<JobContext["workspace"]> }
  | { type: "CONFLICT_TARGET_RECORDED"; targetSHA: string }
  | { type: "EXECUTION_DISPATCHED" }
  | { type: "HANDLE_RECORDED"; handle: Handle }
  | { type: "PROVIDER_OBSERVED_ACTIVE" }
  | { type: "EXECUTION_CANCEL_BACKOFF"; retry: NonNullable<JobContext["retry"]> }
  | { type: "ADMISSION_REVIEW_CHANGED"; commandRejected: boolean; health?: Health }
  | { type: "START_COMMAND_REJECTED"; health: Health }
  | { type: "EXECUTION_FAILED_RETRY"; health: Health; retry: NonNullable<JobContext["retry"]>; retryEligibleAt: number; fence?: boolean }
  | { type: "EXECUTION_FAILED_EXHAUSTED"; health: Health; retryEligibleAt: number; fence?: boolean }
  | { type: "EXECUTION_SUCCEEDED"; summary?: string; handle?: Handle }
  | { type: "WAIT"; health: Health; retryEligible?: boolean }
  | { type: "FAILURE_RECORDED"; health: Health; retry?: JobContext["retry"]; retryEligibleAt: number }
  | { type: "PULL_MERGED"; mergeCommit?: string }
  | { type: "PULL_CLOSED" }
  | { type: "EXTERNAL_CHANGE" }
  | { type: "CANCEL_TO_REVIEW"; health: Health; artifact?: Artifact }
  | { type: "CANCEL_COMPLETE" }
  | { type: "PAUSED_CANCEL_COMPLETE" }
  | { type: "PAUSED_RETURN_QUEUED" }
  | { type: "PUBLICATION_RECOVERED"; sha: string }
  | { type: "EXTERNAL_HEAD_ADOPTED"; sha: string }
  | { type: "SUMMARY_UPDATED"; summary: string }
  | { type: "PUBLICATION_CANDIDATE_RECORDED"; candidate?: string; summary?: string; health?: Health }
  | { type: "PUBLICATION_CONFLICT_FAILED"; health: Health }
  | { type: "PUBLICATION_NO_CHANGE" }
  | { type: "PUBLICATION_REWORK_UNCHANGED"; health?: Health }
  | { type: "PUBLICATION_COMPLETED"; artifact: Artifact; automatic: boolean; publicationID?: string; health?: Health }
  | { type: "PUBLISHING_SKIPPED_LOCAL" }
  | { type: "REVIEW_WINDOW_OPENED"; reviewWindow: NonNullable<JobContext["reviewWindow"]>; reviewContext: NonNullable<JobContext["reviewContext"]> }
  | { type: "REVIEW_NOTICE_UPDATED"; notice: ReviewNoticeFacts }
  | { type: "REVIEW_NOTICE_PENDING"; health: Health }
  | { type: "REVIEW_FEEDBACK_ACCEPTED"; feedback: Feedback }
  | { type: "REVIEW_CONFLICT_SCHEDULED" }
  | { type: "REVIEW_COMPLETION_AUTHORIZED"; completion: CompletionReceipt }
  | { type: "DELIVERY_UNAUTHORIZED"; health: Health; clearReview?: boolean }
  | { type: "DELIVERY_ATTEMPTED" }
  | { type: "DELIVERY_ACCEPTED"; health: Health }
  | { type: "DELIVERY_FAILED"; health: Health; retry?: JobContext["retry"]; retryEligibleAt: number; status: "ready" | "uncertain"; clearReview?: boolean }
  | { type: "DELIVERY_CONFLICT"; conflict: ConflictFacts; health: Health }
  | { type: "DELIVERY_CLEARED"; health: Health }
  | { type: "CONTROL_RECORDED"; control?: string; command?: CommandReceipt }
  | { type: "RETRY_CLEARED"; operationStartedAt: number; control?: string; command?: CommandReceipt }
  | { type: "RETRY_REENQUEUED"; operationStartedAt: number; control?: string; command?: CommandReceipt }
  | { type: "RETRY_REWORK_QUEUED"; operationStartedAt: number; clearPrevious?: boolean; control?: string; command?: CommandReceipt }
  | { type: "ORPHAN_RETIRED"; mode: "confirmed" | "attested"; evidence: string; reason?: string }
  | { type: "CANDIDATE_ADOPTED"; candidate: string }
  | { type: "JOB_ARCHIVED" }
  | { type: "WORKSPACE_CLEANED" }
export type JobEvent = JobEventInput & { at: number }

function phaseOf(value: JobStateValue): Phase {
  if ("queued" in value) return "queued"
  if ("executing" in value) return "executing"
  if ("publishing" in value) return "publishing"
  if ("review" in value) return "review"
  return "done"
}
export function selectPhase(value: JobStateValue): Phase { return phaseOf(value) }
function outcomeOf(value: JobStateValue): Outcome | undefined {
  if (!("done" in value)) return undefined
  return ({ merged: "merged", local: "local", noChange: "no_change", failed: "failed",
    cancelled: "cancelled", closed: "closed", externalChange: "external_change" } as const)[value.done]
}
export function selectOutcome(value: JobStateValue): Outcome | undefined { return outcomeOf(value) }
function deliveryStatusOf(value: JobStateValue): DeliveryStatus | undefined {
  if (!("review" in value)) return undefined
  const delivery = value.review.delivery
  return delivery === "ready" || delivery === "uncertain" || delivery === "accepted" ? delivery : undefined
}
export function selectPendingDeliveryStatus(value: JobStateValue): DeliveryStatus | undefined { return deliveryStatusOf(value) }
function dispatchedOf(value: JobStateValue): boolean {
  if (!("executing" in value)) return true
  return value.executing.admission === "dispatched"
}
export function selectDispatched(value: JobStateValue): boolean { return dispatchedOf(value) }
function cancelledOf(value: JobStateValue): boolean {
  if ("queued" in value) return value.queued === "cancelling"
  if ("executing" in value) return value.executing.cancellation === "requested"
  if ("publishing" in value) return value.publishing === "cancelling"
  if ("review" in value) return value.review.cancellation === "requested"
  return false
}
export function selectCancellation(value: JobStateValue): boolean { return cancelledOf(value) }
export function reviewNoticeStatus(notice: ReviewNoticeFacts): "pending" | "uncertain" | "sent" {
  if (notice.commentID !== undefined) return "sent"
  return notice.attempts > 0 ? "uncertain" : "pending"
}

/** Compatibility projection over the durable XState snapshot. Nothing here is stored separately. */
export class StoredJob {
  declare readonly version: 1
  declare readonly value: JobStateValue
  declare readonly context: JobContext
  declare readonly id: string
  declare readonly project: string
  declare readonly issue: JobContext["issue"]
  declare readonly authorization: JobContext["authorization"]
  declare readonly priority: number
  declare readonly revision: number
  declare readonly created: number
  declare readonly updated: number
  declare readonly attempt: number
  declare readonly operationGeneration: number
  declare readonly operationStartedAt: number | undefined
  declare readonly retryEligibleAt: number | undefined
  declare readonly selection: JobContext["selection"]
  declare readonly publication: boolean
  declare readonly started: number | undefined
  declare readonly plan: JobContext["plan"]
  declare readonly workspace: JobContext["workspace"]
  declare readonly handle: JobContext["handle"]
  declare readonly previous: JobContext["previous"]
  declare readonly ownership: JobContext["ownership"]
  declare readonly executions: JobContext["executions"]
  declare readonly recoveries: JobContext["recoveries"]
  declare readonly feedback: JobContext["feedback"]
  declare readonly reviews: string[]
  declare readonly controls: string[]
  declare readonly commandReceipts: JobContext["commandReceipts"]
  declare readonly completionReceipts: JobContext["completionReceipts"]
  declare readonly reviewWindow: JobContext["reviewWindow"]
  declare readonly reviewContext: JobContext["reviewContext"]
  declare readonly automaticConflicts: number | undefined
  declare readonly candidate: string | undefined
  declare readonly artifact: JobContext["artifact"]
  declare readonly summary: string | undefined
  declare readonly mergeCommit: string | undefined
  declare readonly health: JobContext["health"]
  declare readonly retry: JobContext["retry"]
  declare readonly archived: boolean | undefined
  declare readonly phase: Phase
  declare readonly outcome: Outcome | undefined
  declare readonly reserved: boolean
  declare readonly cancellation: boolean | undefined
  declare readonly request: { id: string; prompt: string; dispatched: boolean } | undefined
  declare readonly pendingDelivery: (PendingDeliveryFacts & { status: DeliveryStatus }) | undefined
  declare readonly reviewNotice: (ReviewNoticeFacts & { status: "pending" | "uncertain" | "sent" }) | undefined
  declare readonly conflict: (ConflictFacts & { failed: boolean }) | undefined

  constructor(value: JobStateValue, context: JobContext) {
    Object.defineProperties(this, {
      version: { value: 1 as const, enumerable: true },
      value: { value, enumerable: false },
      context: { value: context, enumerable: false },
    })
    const request = context.request
    const pending = context.pendingDelivery
    const status = deliveryStatusOf(value)
    const notice = context.reviewNotice
    const conflict = context.conflict
    Object.assign(this, {
      id: context.id, project: context.project, issue: context.issue, authorization: context.authorization,
      priority: context.priority, revision: context.revision, created: context.created, updated: context.updated,
      attempt: context.attempt, operationGeneration: context.operationGeneration,
      operationStartedAt: context.operationStartedAt, retryEligibleAt: context.retryEligibleAt,
      selection: context.selection, publication: context.publication, started: context.started,
      plan: context.plan, workspace: context.workspace, handle: context.handle, previous: context.previous,
      ownership: context.ownership, executions: context.executions,
      recoveries: context.recoveries, feedback: context.feedback, reviews: context.reviews, controls: context.controls,
      commandReceipts: context.commandReceipts, completionReceipts: context.completionReceipts,
      reviewWindow: context.reviewWindow, reviewContext: context.reviewContext,
      automaticConflicts: context.automaticConflicts, candidate: context.candidate, artifact: context.artifact,
      summary: context.summary, mergeCommit: context.mergeCommit, health: context.health, retry: context.retry,
      archived: context.archived, phase: phaseOf(value), outcome: outcomeOf(value),
      reserved: "executing" in value, cancellation: cancelledOf(value) ? true : undefined,
      request: request && { ...request, dispatched: dispatchedOf(value) },
      pendingDelivery: pending && status ? { ...pending, status } : undefined,
      reviewNotice: notice && { ...notice, status: reviewNoticeStatus(notice) },
      conflict: conflict && { ...conflict, failed: conflict.failed === true },
    })
  }
  document(): JobDocument { return { version: 1, value: this.value, context: this.context } }
  toJSON(): JobDocument { return this.document() }
}

export type Job = Omit<StoredJob, "document" | "toJSON">

export function executionSelection(job: { selection: Job["selection"]; conflict?: Job["conflict"] }): Job["selection"] {
  return job.conflict ? { type: "agent", name: job.conflict.agent } : job.selection
}

type Update = Partial<JobContext>
const advance = (update: (context: JobContext, event: JobEvent) => Update = () => ({})):
  ActionFunction<JobContext, JobEvent, JobEvent, undefined, ProvidedActor, never, never, never, never> =>
  assign<JobContext, JobEvent, undefined, JobEvent, ProvidedActor>(({ context, event }) => ({
    ...update(context, event), updated: event.at, revision: context.revision + 1,
  }))
function controlPatch(context: JobContext, event: { control?: string; command?: CommandReceipt }): Update {
  const controls = event.control && !context.controls.includes(event.control)
    ? [...context.controls, event.control] : context.controls
  const commandReceipts = event.command && !context.commandReceipts?.some((item) => item.id === event.command!.id)
    ? [...(context.commandReceipts ?? []), event.command] : context.commandReceipts
  return { controls, commandReceipts }
}
function handleWithOperation(handle: Handle, conflict: JobContext["conflict"]): Handle {
  return conflict ? { ...handle, operation: "conflict" } : handle
}
function conflictFailure(conflict: JobContext["conflict"], failed: boolean): Update {
  if (!conflict) return {}
  if (failed) return { conflict: conflict.failed === true ? conflict : { ...conflict, failed: true } }
  if (conflict.failed === undefined) return {}
  const { failed: _failed, ...rest } = conflict
  return { conflict: rest }
}
function conflictFailurePatch(context: JobContext, event: Extract<JobEvent, { type: "ORPHAN_RETIRED" }>): Update {
  const request = context.request
  if (!request) throw new Error("The execution request identity is missing")
  const modeLabel = event.mode === "attested" ? "explicit operator attestation" : "explicit operator confirmation"
  const reason = event.mode === "attested" ? ` Attestation reason: ${event.reason}` : ""
  const diagnostic = `Orphaned execution attempt ${context.attempt} (request ${request.id}) was retired by ${modeLabel}. Evidence: ${event.evidence}.${reason} No new execution was started; the worktree, branch, commits, candidate, PR and authorized rework were preserved. Use Retry to start a fresh attempt.`
  const audit: OrphanRecovery = {
    attempt: context.attempt, requestID: request.id,
    ...(context.handle ? { handle: context.handle } : {}),
    ...(context.ownership ? { ownership: context.ownership } : {}),
    mode: event.mode, evidence: event.evidence,
    ...(event.mode === "attested" && event.reason ? { reason: event.reason } : {}),
    at: event.at,
  }
  return {
    request: undefined, handle: undefined, previous: undefined, pendingDelivery: undefined,
    retry: undefined, retryEligibleAt: event.at,
    operationGeneration: context.operationGeneration + 1, operationStartedAt: event.at,
    recoveries: [...(context.recoveries ?? []), audit].slice(-10), archived: false,
    health: { kind: "blocked", code: "manual_orphan_recovery", message: diagnostic.slice(0, 2000) },
  }
}

const terminalObservations = {
  PULL_MERGED: {
    guard: ({ context }: { context: JobContext }) => Boolean(context.artifact),
    target: "#job.done.merged",
    actions: advance((_context, event) => ({
      mergeCommit: (event as Extract<JobEvent, { type: "PULL_MERGED" }>).mergeCommit,
      health: undefined, retry: undefined, automaticConflicts: 0,
    })),
  },
  PULL_CLOSED: {
    target: "#job.done.closed",
    actions: advance(() => ({ health: undefined, retry: undefined })),
  },
  EXTERNAL_CHANGE: {
    target: "#job.done.externalChange",
    actions: advance(() => ({ health: { kind: "blocked", code: "external_change", message: "The associated pull request changed identity" } })),
  },
}

const sharedReviewEvents = {
  EXTERNAL_HEAD_ADOPTED: {
    target: "#job.review.delivery.awaiting",
    actions: advance((context, event) => {
      const sha = (event as Extract<JobEvent, { type: "EXTERNAL_HEAD_ADOPTED" }>).sha
      return {
        artifact: context.artifact ? { ...context.artifact, sha } : context.artifact, candidate: undefined,
        pendingDelivery: undefined, reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined,
        feedback: undefined, retry: undefined, retryEligibleAt: undefined, conflict: undefined,
        request: undefined, handle: undefined, previous: undefined,
        operationGeneration: context.operationGeneration + 1, operationStartedAt: event.at,
        health: { kind: "waiting", code: "external_head_adopted",
    message: `The PR head changed outside Taskfeed to ${sha}. Taskfeed adopted the published revision and preserved local or unpublished work in the assigned worktree. Review this PR and use /taskfeed rework or /taskfeed merge.` },
      }
    }),
  },
  CANCEL_TO_REVIEW: {
    target: "#job.review.delivery.awaiting",
    actions: advance((context, event) => {
      const typed = event as Extract<JobEvent, { type: "CANCEL_TO_REVIEW" }>
      return {
        artifact: typed.artifact ?? context.artifact, pendingDelivery: undefined, feedback: undefined,
        conflict: undefined, request: undefined, handle: undefined, retry: undefined, retryEligibleAt: undefined,
        operationGeneration: context.operationGeneration + 1, operationStartedAt: event.at,
        reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined, health: typed.health,
      }
    }),
  },
}

const commonContextEvents = {
  WAIT: {
    actions: advance((context, event) => {
      const typed = event as Extract<JobEvent, { type: "WAIT" }>
      return { health: typed.health, ...(typed.retryEligible && context.retryEligibleAt === undefined ? { retryEligibleAt: typed.at } : {}) }
    }),
  },
  FAILURE_RECORDED: {
    actions: advance((_context, event) => {
      const typed = event as Extract<JobEvent, { type: "FAILURE_RECORDED" }>
      return { health: typed.health, retry: typed.retry, retryEligibleAt: typed.retryEligibleAt }
    }),
  },
  COMMAND_REJECTED: {
    actions: advance((context, event) => {
      const typed = event as Extract<JobEvent, { type: "COMMAND_REJECTED" }>
      const receipts = typed.receipt && !context.commandReceipts?.some((item) => item.id === typed.receipt!.id)
        ? [...(context.commandReceipts ?? []), typed.receipt] : context.commandReceipts
      const rejected = `Rejected command: ${typed.message}`
      const health = context.health?.message.split("\n").includes(rejected) ? context.health
        : context.health ? { ...context.health, message: `${context.health.message}\n${rejected}` }
        : { kind: "waiting" as const, code: "command_rejected", message: typed.message }
      return {
        ...(receipts ? { commandReceipts: receipts } : {}), ...(health === context.health ? {} : { health }),
        ...(typed.renewReview ? { reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined } : {}),
      }
    }),
  },
  CONTROL_RECORDED: {
    actions: advance((context, event) => controlPatch(context, event as Extract<JobEvent, { type: "CONTROL_RECORDED" }>)),
  },
}

const deliveryCleared = (event: Extract<JobEvent, { type: "DELIVERY_CLEARED" }>): Update => ({
  pendingDelivery: undefined, retry: undefined, reviewWindow: undefined, reviewNotice: undefined, health: event.health,
})
const deliveryUnauthorized = (event: Extract<JobEvent, { type: "DELIVERY_UNAUTHORIZED" }>): Update => ({
  pendingDelivery: undefined, retry: undefined, health: event.health,
  ...(event.clearReview ? { reviewWindow: undefined, reviewNotice: undefined } : {}),
})
const deliveryFailed = (event: Extract<JobEvent, { type: "DELIVERY_FAILED" }>): Update => ({
  health: event.health, retry: event.retry, retryEligibleAt: event.retryEligibleAt,
  ...(event.clearReview ? { reviewWindow: undefined, reviewNotice: undefined } : {}),
})
const deliveryActiveEvents = {
  DELIVERY_ATTEMPTED: { target: "#job.review.delivery.uncertain", actions: advance() },
  DELIVERY_ACCEPTED: {
    target: "#job.review.delivery.accepted",
    actions: advance((_context, event) => ({ health: (event as Extract<JobEvent, { type: "DELIVERY_ACCEPTED" }>).health, retry: undefined })),
  },
  DELIVERY_CLEARED: {
    target: "#job.review.delivery.awaiting",
    actions: advance((_context, event) => deliveryCleared(event as Extract<JobEvent, { type: "DELIVERY_CLEARED" }>)),
  },
  DELIVERY_UNAUTHORIZED: {
    target: "#job.review.delivery.awaiting",
    actions: advance((_context, event) => deliveryUnauthorized(event as Extract<JobEvent, { type: "DELIVERY_UNAUTHORIZED" }>)),
  },
  DELIVERY_CONFLICT: {
    target: "#job.review.delivery.awaiting",
    actions: advance((context, event) => {
      const typed = event as Extract<JobEvent, { type: "DELIVERY_CONFLICT" }>
      return { pendingDelivery: undefined, conflict: typed.conflict, feedback: undefined, health: typed.health,
        retry: undefined, reviewWindow: undefined, reviewNotice: undefined }
    }),
  },
  DELIVERY_FAILED: [
    { guard: ({ event }: { event: JobEvent }) => (event as Extract<JobEvent, { type: "DELIVERY_FAILED" }>).status === "ready",
      target: "#job.review.delivery.ready",
      actions: advance((_context, event) => deliveryFailed(event as Extract<JobEvent, { type: "DELIVERY_FAILED" }>)) },
    { target: "#job.review.delivery.uncertain",
      actions: advance((_context, event) => deliveryFailed(event as Extract<JobEvent, { type: "DELIVERY_FAILED" }>)) },
  ],
}

export const jobMachine = createMachine({
  id: "job",
  types: { context: {} as JobContext, events: {} as JobEvent, input: {} as JobContext },
  context: ({ input }) => input,
  initial: "queued",
  on: {
    CANCEL_COMPLETE: {
      target: "#job.done.cancelled",
      actions: advance(() => ({ health: undefined, retry: undefined })),
    },
  },
  states: {
    queued: {
      initial: "ready",
      on: {
        ...terminalObservations,
        ...commonContextEvents,
        ...sharedReviewEvents,
        START_ACCEPTED: {
          target: "#job.queued.ready",
          guard: ({ context }: { context: JobContext }) => context.health?.code === "command_rejected" && !context.artifact,
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "START_ACCEPTED" }>
            return {
              authorization: typed.authorization, operationGeneration: context.operationGeneration + 1,
              operationStartedAt: typed.authorization.at, retryEligibleAt: undefined,
              ...controlPatch(context, { command: typed.receipt }), health: undefined, retry: undefined,
            }
          }),
        },
        CANCEL_REQUESTED: {
          target: "#job.queued.cancelling",
          actions: advance((context, event) => controlPatch(context, event as Extract<JobEvent, { type: "CANCEL_REQUESTED" }>)),
        },
        WORKSPACE_PLANNED: {
          actions: advance((_context, event) => ({ plan: (event as Extract<JobEvent, { type: "WORKSPACE_PLANNED" }>).plan })),
        },
        WORKSPACE_PREPARED: {
          actions: advance((_context, event) => ({ workspace: (event as Extract<JobEvent, { type: "WORKSPACE_PREPARED" }>).workspace })),
        },
        CONFLICT_TARGET_RECORDED: {
          actions: advance((context, event) => ({
            conflict: context.conflict ? { ...context.conflict, targetSHA: (event as Extract<JobEvent, { type: "CONFLICT_TARGET_RECORDED" }>).targetSHA } : undefined,
          })),
        },
        RETRY_CLEARED: {
          guard: stateIn({ queued: "ready" }),
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "RETRY_CLEARED" }>
            return { ...controlPatch(context, typed), ...conflictFailure(context.conflict, false),
              health: undefined, retry: undefined, retryEligibleAt: undefined,
              operationStartedAt: typed.operationStartedAt }
          }),
        },
      },
      states: {
        ready: {
          on: {
            RESERVE_EXECUTION: {
              target: "#job.executing",
              guard: ({ context, event }: { context: JobContext; event: JobEvent }) =>
                context.health?.kind !== "blocked" && (!context.retry || context.retry.due <= event.at),
              actions: advance((context, event) => {
                const typed = event as Extract<JobEvent, { type: "RESERVE_EXECUTION" }>
                const countConflict = context.conflict?.automatic === true && context.conflict.counted !== true
                const priorHandle = context.handle ?? context.previous
                const prior = context.ownership && context.ownership.requestID !== typed.requestID
                  ? { ...context.ownership, ...(priorHandle ? { handle: priorHandle } : {}) }
                  : undefined
                const attempt = context.attempt + 1
                return {
                  attempt, started: typed.at, request: { id: typed.requestID, prompt: typed.prompt },
                  ownership: {
                    ...typed.ownership, executionID: typed.ownership.executionID ?? executionIDFor(context.id, attempt),
                    requestID: typed.requestID, attempt, at: typed.at,
                  },
                  ...(prior ? { executions: [...(context.executions ?? []), prior].slice(-20) } : {}),
                  health: undefined, retryEligibleAt: undefined,
                  ...(countConflict ? { conflict: { ...context.conflict!, counted: true },
                    automaticConflicts: (context.automaticConflicts ?? 0) + 1 } : {}),
                }
              }),
            },
          },
        },
        cancelling: {},
      },
    },
    executing: {
      type: "parallel",
      tags: ["reserved"],
      on: {
        ...terminalObservations,
        ...commonContextEvents,
        ...sharedReviewEvents,
        HANDLE_RECORDED: {
          actions: advance((context, event) => ({
            handle: handleWithOperation((event as Extract<JobEvent, { type: "HANDLE_RECORDED" }>).handle, context.conflict),
          })),
        },
        PROVIDER_OBSERVED_ACTIVE: { actions: advance(() => ({ health: undefined })) },
        EXECUTION_CANCEL_BACKOFF: {
          actions: advance((_context, event) => ({ retry: (event as Extract<JobEvent, { type: "EXECUTION_CANCEL_BACKOFF" }>).retry })),
        },
        ADMISSION_REVIEW_CHANGED: {
          target: "#job.review",
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "ADMISSION_REVIEW_CHANGED" }>
            const feedback = context.feedback
            return {
              feedback: undefined,
              reviews: feedback && !context.reviews.includes(feedback.id) ? [...context.reviews, feedback.id] : context.reviews,
              request: undefined, handle: undefined, retryEligibleAt: undefined,
              operationGeneration: context.operationGeneration + 1, operationStartedAt: typed.at,
              health: typed.health, retry: undefined,
            }
          }),
        },
        START_COMMAND_REJECTED: {
          target: "#job.queued.ready",
          actions: advance((_context, event) => ({
            request: undefined, handle: undefined, health: (event as Extract<JobEvent, { type: "START_COMMAND_REJECTED" }>).health, retry: undefined,
          })),
        },
        PAUSED_RETURN_QUEUED: {
          target: "#job.queued.ready",
          actions: advance(() => ({ request: undefined, handle: undefined, health: undefined })),
        },
        PAUSED_CANCEL_COMPLETE: {
          target: "#job.done.cancelled",
          actions: advance(() => ({ request: undefined, handle: undefined })),
        },
        EXECUTION_FAILED_RETRY: {
          target: "#job.queued.ready",
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "EXECUTION_FAILED_RETRY" }>
            return {
              request: undefined, handle: undefined, health: typed.health, retry: typed.retry,
              retryEligibleAt: typed.retryEligibleAt,
              ...(typed.fence ? { operationGeneration: context.operationGeneration + 1, operationStartedAt: typed.at } : {}),
            }
          }),
        },
        EXECUTION_FAILED_EXHAUSTED: [
          {
            guard: ({ context }: { context: JobContext }) => Boolean(context.artifact),
            target: "#job.review.delivery.awaiting",
            actions: advance((context, event) => {
              const typed = event as Extract<JobEvent, { type: "EXECUTION_FAILED_EXHAUSTED" }>
              return {
                ...conflictFailure(context.conflict, true),
                request: undefined, handle: undefined, retryEligibleAt: typed.retryEligibleAt, health: typed.health, retry: undefined,
                reviewWindow: undefined, reviewNotice: undefined,
                ...(typed.fence ? { operationGeneration: context.operationGeneration + 1, operationStartedAt: typed.at } : {}),
              }
            }),
          },
          {
            target: "#job.done.failed",
            actions: advance((context, event) => {
              const typed = event as Extract<JobEvent, { type: "EXECUTION_FAILED_EXHAUSTED" }>
              return {
                request: undefined, handle: undefined, retryEligibleAt: typed.retryEligibleAt, health: typed.health, retry: undefined,
                ...(typed.fence ? { operationGeneration: context.operationGeneration + 1, operationStartedAt: typed.at } : {}),
              }
            }),
          },
        ],
        EXECUTION_SUCCEEDED: [
          {
            guard: ({ context }: { context: JobContext }) => context.publication,
            target: "#job.publishing",
            actions: advance((context, event) => {
              const typed = event as Extract<JobEvent, { type: "EXECUTION_SUCCEEDED" }>
              return { summary: typed.summary, handle: typed.handle ? handleWithOperation(typed.handle, context.conflict) : context.handle,
                health: undefined, retry: undefined }
            }),
          },
          {
            target: "#job.done.local",
            actions: advance((context, event) => {
              const typed = event as Extract<JobEvent, { type: "EXECUTION_SUCCEEDED" }>
              return { summary: typed.summary, handle: typed.handle ? handleWithOperation(typed.handle, context.conflict) : context.handle,
                health: undefined, retry: undefined }
            }),
          },
        ],
        ORPHAN_RETIRED: [
          {
            guard: and([stateIn("executing.cancellation.requested") as never, ({ context }: { context: JobContext }) => Boolean(context.artifact)]),
            target: "#job.review.delivery.awaiting",
            actions: advance((context, event) => {
              const typed = event as Extract<JobEvent, { type: "ORPHAN_RETIRED" }>
              return { ...conflictFailurePatch(context, typed), feedback: undefined, conflict: undefined }
            }),
          },
          {
            guard: ({ context }: { context: JobContext }) => Boolean(context.artifact),
            target: "#job.review.delivery.awaiting",
            actions: advance((context, event) => conflictFailurePatch(context, event as Extract<JobEvent, { type: "ORPHAN_RETIRED" }>)),
          },
          {
            guard: stateIn("executing.cancellation.requested") as never,
            target: "#job.done.cancelled",
            actions: advance((context, event) => conflictFailurePatch(context, event as Extract<JobEvent, { type: "ORPHAN_RETIRED" }>)),
          },
          {
            target: "#job.done.failed",
            actions: advance((context, event) => conflictFailurePatch(context, event as Extract<JobEvent, { type: "ORPHAN_RETIRED" }>)),
          },
        ],
      },
      states: {
        admission: {
          initial: "pending",
          states: {
            pending: {
              on: {
                EXECUTION_DISPATCHED: {
                  target: "#job.executing.admission.dispatched",
                  actions: advance((context) => ({
                    reviews: context.feedback && !context.reviews.includes(context.feedback.id)
                      ? [...context.reviews, context.feedback.id] : context.reviews,
                    ...(context.feedback ? { automaticConflicts: 0 } : {}),
                  })),
                },
              },
            },
            dispatched: {},
          },
        },
        cancellation: {
          initial: "idle",
          states: {
            idle: {
              on: {
                CANCEL_REQUESTED: {
                  target: "requested",
                  actions: advance((context, event) => controlPatch(context, event as Extract<JobEvent, { type: "CANCEL_REQUESTED" }>)),
                },
                EXECUTION_DEADLINE: {
                  target: "requested",
                  actions: advance((_context, event) => ({ health: (event as Extract<JobEvent, { type: "EXECUTION_DEADLINE" }>).health })),
                },
              },
            },
            requested: {
              on: {
                CANCEL_REQUESTED: {
                  actions: advance((context, event) => controlPatch(context, event as Extract<JobEvent, { type: "CANCEL_REQUESTED" }>)),
                },
              },
            },
          },
        },
      },
    },
    publishing: {
      initial: "active",
      on: {
        ...terminalObservations,
        ...commonContextEvents,
        ...sharedReviewEvents,
        CANCEL_REQUESTED: {
          target: "#job.publishing.cancelling",
          actions: advance((context, event) => controlPatch(context, event as Extract<JobEvent, { type: "CANCEL_REQUESTED" }>)),
        },
        SUMMARY_UPDATED: {
          actions: advance((_context, event) => ({ summary: (event as Extract<JobEvent, { type: "SUMMARY_UPDATED" }>).summary })),
        },
        PUBLICATION_CANDIDATE_RECORDED: {
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "PUBLICATION_CANDIDATE_RECORDED" }>
            return { candidate: context.candidate ?? typed.candidate, summary: typed.summary ?? context.summary, health: typed.health }
          }),
        },
        PUBLICATION_CONFLICT_FAILED: {
          target: "#job.review.delivery.awaiting",
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "PUBLICATION_CONFLICT_FAILED" }>
            return { ...conflictFailure(context.conflict, true),
              candidate: undefined, request: undefined, retryEligibleAt: typed.at, health: typed.health, retry: undefined,
              reviewWindow: undefined, reviewNotice: undefined }
          }),
        },
        PUBLICATION_NO_CHANGE: {
          target: "#job.done.noChange",
          actions: advance(() => ({ candidate: undefined, health: undefined, retry: undefined })),
        },
        PUBLICATION_REWORK_UNCHANGED: {
          target: "#job.review.delivery.awaiting",
          actions: advance((context, event) => ({
            candidate: context.artifact?.sha, feedback: undefined,
            reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined, retryEligibleAt: undefined,
            health: (event as Extract<JobEvent, { type: "PUBLICATION_REWORK_UNCHANGED" }>).health, retry: undefined,
          })),
        },
        PUBLICATION_COMPLETED: [
          {
            guard: ({ event }: { event: JobEvent }) => (event as Extract<JobEvent, { type: "PUBLICATION_COMPLETED" }>).automatic,
            target: "#job.review.delivery.ready",
            actions: advance((context, event) => {
              const typed = event as Extract<JobEvent, { type: "PUBLICATION_COMPLETED" }>
              return {
                artifact: typed.artifact, feedback: undefined,
                pendingDelivery: { origin: "automatic", publicationID: typed.publicationID, sha: typed.artifact.sha,
                  pullNumber: typed.artifact.number },
                conflict: undefined, operationGeneration: context.operationGeneration + 1, operationStartedAt: typed.at,
                retryEligibleAt: undefined, health: typed.health, retry: undefined,
                ...(context.reviewContext?.sha !== typed.artifact.sha ? { reviewContext: undefined } : {}),
              }
            }),
          },
          {
            target: "#job.review.delivery.awaiting",
            actions: advance((context, event) => {
              const typed = event as Extract<JobEvent, { type: "PUBLICATION_COMPLETED" }>
              return {
                artifact: typed.artifact, feedback: undefined, conflict: undefined,
                operationGeneration: context.operationGeneration, operationStartedAt: context.operationStartedAt,
                retryEligibleAt: undefined, health: typed.health, retry: undefined,
                ...(context.reviewContext?.sha !== typed.artifact.sha ? { reviewContext: undefined } : {}),
              }
            }),
          },
        ],
        CANDIDATE_ADOPTED: {
          actions: advance((_context, event) => ({
            candidate: (event as Extract<JobEvent, { type: "CANDIDATE_ADOPTED" }>).candidate,
            health: undefined, retry: undefined,
          })),
        },
        PUBLISHING_SKIPPED_LOCAL: {
          target: "#job.done.local",
          actions: advance(() => ({ health: undefined, retry: undefined })),
        },
        RETRY_CLEARED: {
          guard: stateIn({ publishing: "active" }),
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "RETRY_CLEARED" }>
            return { ...controlPatch(context, typed), ...conflictFailure(context.conflict, false),
              health: undefined, retry: undefined, retryEligibleAt: undefined,
              operationStartedAt: typed.operationStartedAt }
          }),
        },
      },
      states: { active: {}, cancelling: {} },
    },
    review: {
      type: "parallel",
      entry: assign({ reviewWindow: undefined, reviewNotice: undefined }),
      exit: assign({ pendingDelivery: undefined }),
      on: {
        ...terminalObservations,
        ...commonContextEvents,
        REVIEW_WINDOW_OPENED: {
          actions: advance((_context, event) => {
            const typed = event as Extract<JobEvent, { type: "REVIEW_WINDOW_OPENED" }>
            return { reviewWindow: typed.reviewWindow, reviewContext: typed.reviewContext }
          }),
        },
        REVIEW_NOTICE_UPDATED: {
          actions: advance((_context, event) => ({ reviewNotice: (event as Extract<JobEvent, { type: "REVIEW_NOTICE_UPDATED" }>).notice })),
        },
        REVIEW_NOTICE_PENDING: {
          actions: advance((context, event) => ({
            health: context.health ?? (event as Extract<JobEvent, { type: "REVIEW_NOTICE_PENDING" }>).health,
          })),
        },
        REVIEW_FEEDBACK_ACCEPTED: {
          target: "#job.queued.ready",
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "REVIEW_FEEDBACK_ACCEPTED" }>
            return {
              feedback: typed.feedback, conflict: undefined, pendingDelivery: undefined,
              reviewWindow: undefined, reviewNotice: undefined, previous: context.handle, handle: undefined,
              request: undefined, candidate: undefined, health: undefined, retry: undefined, retryEligibleAt: undefined,
              operationGeneration: context.operationGeneration + 1, operationStartedAt: typed.feedback.at,
            }
          }),
        },
        REVIEW_CONFLICT_SCHEDULED: {
          guard: ({ context }: { context: JobContext }) => Boolean(context.conflict && !context.conflict.failed),
          target: "#job.queued.ready",
          actions: advance((context, event) => ({
            candidate: undefined, request: undefined, handle: undefined,
            reviewWindow: undefined, reviewNotice: undefined,
            operationGeneration: context.operationGeneration + 1, operationStartedAt: event.at,
            retryEligibleAt: undefined, retry: undefined,
          })),
        },
        RETRY_CLEARED: {
          guard: stateIn({ review: { cancellation: "idle" } }) as never,
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "RETRY_CLEARED" }>
            return { ...controlPatch(context, typed), ...conflictFailure(context.conflict, false),
              health: undefined, retry: undefined, retryEligibleAt: undefined,
              operationStartedAt: typed.operationStartedAt }
          }),
        },
        RETRY_REWORK_QUEUED: {
          guard: and([
            stateIn({ review: { cancellation: "idle" } }) as never,
            ({ context }: { context: JobContext }) => Boolean(context.feedback || context.conflict) &&
              ["execution_failed", "manual_orphan_recovery"].includes(context.health?.code ?? ""),
          ]),
          target: "#job.queued.ready",
          actions: advance((context, event) => {
            const typed = event as Extract<JobEvent, { type: "RETRY_REWORK_QUEUED" }>
            return {
              ...controlPatch(context, typed), request: undefined, handle: undefined,
              ...(typed.clearPrevious ? { previous: undefined } : {}), health: undefined, retry: undefined,
              retryEligibleAt: undefined, operationStartedAt: typed.operationStartedAt,
            }
          }),
        },
        ...sharedReviewEvents,
        PUBLICATION_RECOVERED: {
          target: "#job.review.delivery.awaiting",
          actions: advance((context, event) => {
            const sha = (event as Extract<JobEvent, { type: "PUBLICATION_RECOVERED" }>).sha
            return {
              artifact: context.artifact ? { ...context.artifact, sha } : context.artifact, candidate: sha,
              pendingDelivery: undefined, reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined,
              feedback: undefined, conflict: undefined, retry: undefined, retryEligibleAt: undefined,
              operationGeneration: context.operationGeneration + 1, operationStartedAt: event.at,
              request: undefined, handle: undefined, previous: undefined,
              health: { kind: "waiting", code: "publication_recovered",
                message: "Taskfeed observed its recorded candidate on the PR while already in Review. Review this revision and use /taskfeed rework or /taskfeed merge." },
            }
          }),
        },
      },
      states: {
        delivery: {
          initial: "awaiting",
          states: {
            awaiting: {
              on: {
                REVIEW_COMPLETION_AUTHORIZED: {
                  target: "#job.review.delivery.ready",
                  actions: advance((context, event) => {
                    const completion = (event as Extract<JobEvent, { type: "REVIEW_COMPLETION_AUTHORIZED" }>).completion
                    return {
                      completionReceipts: [...(context.completionReceipts ?? []), completion],
                      pendingDelivery: { origin: "manual", receiptID: completion.id, sha: completion.sha },
                      health: undefined, retry: undefined, retryEligibleAt: undefined,
                      operationGeneration: context.operationGeneration + 1, operationStartedAt: completion.at,
                    }
                  }),
                },
              },
            },
            ready: { on: deliveryActiveEvents },
            uncertain: { on: deliveryActiveEvents },
            accepted: {
              on: {
                DELIVERY_CLEARED: deliveryActiveEvents.DELIVERY_CLEARED,
              },
            },
          },
        },
        cancellation: {
          initial: "idle",
          states: {
            idle: {
              on: {
                CANCEL_REQUESTED: {
                  target: "requested",
                  actions: advance((context, event) => controlPatch(context, event as Extract<JobEvent, { type: "CANCEL_REQUESTED" }>)),
                },
              },
            },
            requested: {
              on: {
                CANCEL_REQUESTED: {
                  actions: advance((context, event) => controlPatch(context, event as Extract<JobEvent, { type: "CANCEL_REQUESTED" }>)),
                },
              },
            },
          },
        },
      },
    },
    done: {
      initial: "merged",
      entry: assign({ conflict: undefined }),
      on: {
        ...commonContextEvents,
        WORKSPACE_CLEANED: { actions: advance(() => ({ workspace: undefined })) },
        JOB_ARCHIVED: { actions: advance(() => ({ archived: true })) },
      },
      states: {
        merged: { on: retryDoneEvents() },
        local: {},
        noChange: {},
        failed: { on: retryDoneEvents() },
        cancelled: { on: retryDoneEvents() },
        closed: {},
        externalChange: {},
      },
    },
  },
})

function retryDoneEvents() {
  return {
    RETRY_REENQUEUED: {
      guard: ({ context }: { context: JobContext }) => !context.artifact,
      target: "#job.queued.ready",
      actions: advance((context, event) => {
        const typed = event as Extract<JobEvent, { type: "RETRY_REENQUEUED" }>
        return {
          ...controlPatch(context, typed), request: undefined, handle: undefined, health: undefined, retry: undefined,
          retryEligibleAt: undefined, operationStartedAt: typed.operationStartedAt, archived: false,
        }
      }),
    },
  }
}

export function createJob(input: Intake, options: {
  id: string; project: string; now: number; selection: Job["selection"]; publication: boolean; health?: Health
}): StoredJob {
  const context = JobContextSchema.parse({
    ...input, id: options.id, project: options.project, revision: 1,
    created: options.now, updated: options.now, attempt: 0,
    operationGeneration: 1, operationStartedAt: input.authorization.at,
    selection: options.selection, publication: options.publication, reviews: [], controls: [],
    automaticConflicts: 0,
    ...(options.health ? { health: options.health } : {}),
    ...(input.authorization.command ? { commandReceipts: [{ id: input.authorization.id, action: "start",
      actor: input.authorization.actor, actorID: input.authorization.command.actorID,
      at: input.authorization.at, bodyHash: input.authorization.command.bodyHash, generation: 1 }] } : {}),
  })
  const [snapshot] = initialTransition(jobMachine, context)
  const { value, context: next } = JobDocumentSchema.parse({ version: 1, value: snapshot.value, context: snapshot.context })
  return new StoredJob(value, next)
}

export function restoreJob(value: unknown, context: unknown): StoredJob {
  const doc = JobDocumentSchema.parse({ version: 1, value, context })
  return new StoredJob(doc.value, doc.context)
}

/** Apply one typed domain event through the authoritative machine; undefined means the event did not apply. */
export function applyJobEvent(job: Job, input: JobEventInput, now: number): StoredJob | undefined {
  const state = jobMachine.resolveState({ value: job.value as StateValue, context: job.context })
  const [next] = transition(jobMachine, state, { ...input, at: now } as JobEvent)
  if (next === state) return undefined
  const doc = JobDocumentSchema.parse({ version: 1, value: next.value, context: next.context })
  return new StoredJob(doc.value, doc.context)
}
