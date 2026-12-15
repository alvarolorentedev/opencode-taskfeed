import {
  JobContextSchema, JobStateSchema, LegacyJobRecordSchema as LegacyJobSchema, StoredJob,
  type Job, type JobStateValue,
} from "../core/job.js"

export { LegacyJobSchema }

export function migrateLegacyJob(raw: unknown): Job {
  const legacy = LegacyJobSchema.parse(raw)
  const { phase, reserved: _reserved, outcome, cancellation, request, pendingDelivery, reviewNotice, conflict, ...facts } = legacy
  const context = JobContextSchema.parse({
    ...facts,
    ...(request ? { request: { id: request.id, prompt: request.prompt } } : {}),
    ...(pendingDelivery ? { pendingDelivery: {
      ...(pendingDelivery.origin ? { origin: pendingDelivery.origin } : {}),
      ...(pendingDelivery.receiptID ? { receiptID: pendingDelivery.receiptID } : {}),
      ...(pendingDelivery.publicationID ? { publicationID: pendingDelivery.publicationID } : {}),
      ...(pendingDelivery.sha ? { sha: pendingDelivery.sha } : {}),
      ...(pendingDelivery.pullNumber ? { pullNumber: pendingDelivery.pullNumber } : {}),
    } } : {}),
    ...(reviewNotice ? { reviewNotice: {
      marker: reviewNotice.marker, windowID: reviewNotice.windowID, attempts: reviewNotice.attempts,
      misses: reviewNotice.misses, outcome: reviewNotice.outcome,
      ...(reviewNotice.commentID ? { commentID: reviewNotice.commentID } : {}),
    } } : {}),
    ...(conflict ? { conflict: {
      deliveryID: conflict.deliveryID, agent: conflict.agent,
      ...(conflict.automatic !== undefined ? { automatic: conflict.automatic } : {}),
      ...(conflict.counted !== undefined ? { counted: conflict.counted } : {}),
      ...(conflict.failed !== undefined ? { failed: conflict.failed } : {}),
      ...(conflict.targetSHA ? { targetSHA: conflict.targetSHA } : {}),
    } } : {}),
  })
  let value: JobStateValue
  if (phase === "queued") value = { queued: cancellation ? "cancelling" : "ready" }
  else if (phase === "executing") value = { executing: {
    admission: request?.dispatched ? "dispatched" : "pending", cancellation: cancellation ? "requested" : "idle",
  } }
  else if (phase === "publishing") value = { publishing: cancellation ? "cancelling" : "active" }
  else if (phase === "review") value = { review: {
    delivery: pendingDelivery?.status ?? "awaiting", cancellation: cancellation ? "requested" : "idle",
  } }
  else {
    const mapped = ({ merged: "merged", local: "local", no_change: "noChange", failed: "failed",
      cancelled: "cancelled", closed: "closed", external_change: "externalChange" } as const)[outcome!]
    value = { done: mapped }
  }
  return new StoredJob(JobStateSchema.parse(value), context)
}
