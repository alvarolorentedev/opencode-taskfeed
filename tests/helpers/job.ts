import {
  JobContextSchema, JobStateSchema, StoredJob, type ConflictFacts, type DeliveryStatus, type Feedback, type Health, type Job,
  type JobContext, type JobStateValue, type Outcome, type PendingDeliveryFacts, type Phase, type ReviewNoticeFacts,
} from "../../src/core/job.js"

type FixturePatch = Partial<Omit<JobContext, "pendingDelivery" | "reviewNotice" | "conflict" | "request">> & {
  phase?: Phase
  outcome?: Outcome
  reserved?: boolean
  cancellation?: boolean
  request?: { id: string; prompt: string; dispatched?: boolean }
  pendingDelivery?: (PendingDeliveryFacts & { status?: DeliveryStatus }) | undefined
  reviewNotice?: (ReviewNoticeFacts & { status?: "pending" | "uncertain" | "sent" }) | undefined
  conflict?: (ConflictFacts & { failed?: boolean }) | undefined
  health?: Health | undefined
  feedback?: Feedback | undefined
}

/**
 * Test-only fixture builder for seeding persisted snapshots directly. Production lifecycle
 * mutations go through typed domain events on the authoritative machine in src/core/job.ts.
 */
export function fixtureChange(job: Job, now: number, patch: FixturePatch): Job {
  const phase = patch.phase ?? job.phase
  const outcome = patch.phase === "done" ? patch.outcome ?? job.outcome : patch.outcome ?? job.outcome
  const cancellation = phase === "done" ? false : patch.cancellation ?? job.cancellation
  const requestDispatched = patch.request?.dispatched ?? (job.phase === "executing" ? job.request?.dispatched : Boolean(job.request))
  const pending = phase !== "review" ? undefined
    : "pendingDelivery" in patch ? patch.pendingDelivery : job.pendingDelivery
  const pendingStatus: DeliveryStatus | undefined = pending?.status ?? (pending ? (job.pendingDelivery?.status ?? "ready") : undefined)
  const { phase: _phase, outcome: _outcome, reserved: _reserved, cancellation: _cancellation,
    request: patchRequest, pendingDelivery: _pending, reviewNotice: patchNotice, conflict: patchConflict, ...facts } = patch
  const context = {
    ...job.context, ...facts,
    revision: job.revision + 1, updated: now,
    request: patchRequest ? { id: patchRequest.id, prompt: patchRequest.prompt } : job.context.request,
  } as Record<string, unknown>
  if (phase !== "review") delete context.pendingDelivery
  else if (pending) {
    const { status: _status, ...pendingFacts } = pending as PendingDeliveryFacts & { status?: DeliveryStatus }
    context.pendingDelivery = pendingFacts
  } else context.pendingDelivery = undefined
  if (phase === "review" && job.phase !== "review") { context.reviewWindow = undefined; context.reviewNotice = undefined }
  if (patchNotice !== undefined) {
    if (patchNotice === null) context.reviewNotice = undefined
    else {
      const { status: _status, ...noticeFacts } = patchNotice
      context.reviewNotice = noticeFacts
    }
  }
  if (patchNotice === null) context.reviewNotice = undefined
  const artifact = (facts.artifact ?? job.context.artifact) as JobContext["artifact"]
  if (artifact?.sha !== job.reviewContext?.sha) context.reviewContext = undefined
  if (phase === "done") context.conflict = undefined
  if (patchConflict !== undefined) {
    if (patchConflict === null) context.conflict = undefined
    else {
      const { failed: conflictFailed, ...conflictFacts } = patchConflict
      context.conflict = conflictFailed === undefined ? conflictFacts : { ...conflictFacts, failed: conflictFailed }
    }
  }
  if (patchConflict === null) context.conflict = undefined
  const parsed = JobContextSchema.parse(context)
  let value: JobStateValue
  if (phase === "queued") value = { queued: cancellation ? "cancelling" : "ready" }
  else if (phase === "executing") value = { executing: {
    admission: requestDispatched ? "dispatched" : "pending", cancellation: cancellation ? "requested" : "idle",
  } }
  else if (phase === "publishing") value = { publishing: cancellation ? "cancelling" : "active" }
  else if (phase === "review") value = { review: {
    delivery: pendingStatus ?? "awaiting", cancellation: cancellation ? "requested" : "idle",
  } }
  else {
    const mapped = ({ merged: "merged", local: "local", no_change: "noChange", failed: "failed",
      cancelled: "cancelled", closed: "closed", external_change: "externalChange" } as const)[outcome!]
    value = { done: mapped }
  }
  return new StoredJob(JobStateSchema.parse(value), parsed)
}
