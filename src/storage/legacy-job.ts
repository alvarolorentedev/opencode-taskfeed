import { z } from "zod"
import {
  Artifact, CommandReceipt, CompletionReceipt, Feedback, Handle, Health, IntakeSchema,
  JobContextSchema, JobStateSchema, OrphanRecovery, ProviderSelection, Sha, StoredJob,
  type Job, type JobStateValue,
} from "../core/job.js"
import { WorkspacePlanSchema, WorkspaceSchema } from "../core/types.js"

const Time = z.number().int().nonnegative()
const Receipt = z.object({ id: z.string().min(1), actor: z.string().min(1), at: Time })
const Phase = z.enum(["queued", "executing", "publishing", "review", "done"])
const Outcome = z.enum(["merged", "local", "no_change", "failed", "cancelled", "closed", "external_change"])

/** v4-v7 stored row shape kept only at the storage migration boundary. */
export const LegacyJobSchema = IntakeSchema.extend({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u), project: z.string().min(1), phase: Phase, revision: Time,
  created: Time, updated: Time, attempt: Time, operationGeneration: Time.default(0),
  operationStartedAt: Time.optional(), retryEligibleAt: Time.optional(),
  selection: ProviderSelection, publication: z.boolean(),
  reserved: z.boolean(), started: Time.optional(), cancellation: z.boolean().optional(),
  plan: WorkspacePlanSchema.optional(), workspace: WorkspaceSchema.optional(),
  request: z.object({ id: z.string(), prompt: z.string(), dispatched: z.boolean() }).optional(),
  handle: Handle.optional(), previous: Handle.optional(),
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
  automaticConflicts: z.number().int().min(0).optional(),
  candidate: Sha.optional(), artifact: Artifact.optional(),
  summary: z.string().optional(), mergeCommit: Sha.optional(),
  health: Health.optional(), retry: z.object({ failures: Time, due: Time }).optional(),
  outcome: Outcome.optional(), archived: z.boolean().optional(),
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
