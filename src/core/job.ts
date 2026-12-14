import { z } from "zod"
import { WorkspacePlanSchema, WorkspaceSchema } from "./types.js"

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
export const Handle = z.object({
  sessionID: z.string().min(1).optional(), runID: z.string().min(1).optional(),
  runRevision: Time.optional(), promptMessageID: z.string().min(1).optional(), rootSessionID: z.string().min(1).optional(),
  operation: z.literal("conflict").optional(),
})
export const Artifact = z.object({
  number: z.number().int().positive(), url: z.string().url(), sha: Sha,
  branch: z.string().min(1), base: z.string().min(1),
})
export type Artifact = z.infer<typeof Artifact>
export const Feedback = Receipt.extend({ source: z.literal("comment").optional(), sha: Sha, text: z.string().max(8000),
  instructions: z.string().max(8000).optional(), actorID: z.string().optional(), bodyHash: z.string().optional(),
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
export const Health = z.object({
  kind: z.enum(["waiting", "blocked", "backoff", "unknown"]), code: z.string(), message: z.string(),
})
export type Health = z.infer<typeof Health>
export const OrphanRecovery = z.object({
  attempt: Time, requestID: z.string().min(1).max(512), handle: Handle.optional(),
  mode: z.enum(["confirmed", "attested"]), evidence: z.string().min(1).max(4000),
  reason: z.string().min(1).max(1000).optional(), at: Time,
})
export type OrphanRecovery = z.infer<typeof OrphanRecovery>
const StoredJob = IntakeSchema.extend({
  id: JobId, project: z.string().min(1), phase: Phase, revision: Time,
  created: Time, updated: Time,
  // Monotonic execution identity and capacity generation, never the retry budget.
  attempt: Time, operationGeneration: Time.default(0),
  operationStartedAt: Time.optional(), retryEligibleAt: Time.optional(),
  selection: ProviderSelection, publication: z.boolean(),
  reserved: z.boolean(), started: Time.optional(), cancellation: z.boolean().optional(),
  plan: WorkspacePlanSchema.optional(), workspace: WorkspaceSchema.optional(),
  request: z.object({ id: z.string(), prompt: z.string(), dispatched: z.boolean() }).optional(),
  handle: Handle.optional(), previous: Handle.optional(),
  recoveries: z.array(OrphanRecovery).max(10).optional(),
  feedback: Feedback.optional(), reviews: z.array(z.string()), controls: z.array(z.string()),
  commandReceipts: z.array(CommandReceipt).optional(),
  completionReceipts: z.array(CompletionReceipt).optional(),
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
  outcome: z.enum(["merged", "local", "no_change", "failed", "cancelled", "closed", "external_change"]).optional(),
  archived: z.boolean().optional(),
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
export const JobRecord = StoredJob
export type Job = z.infer<typeof JobRecord>

export function executionSelection(job: Job): Job["selection"] {
  return job.conflict ? { type: "agent", name: job.conflict.agent } : job.selection
}
const transitions: Record<Job["phase"], readonly Job["phase"][]> = {
  queued: ["executing", "review", "done"],
  executing: ["queued", "publishing", "review", "done"],
  publishing: ["review", "done"],
  review: ["queued", "done"],
  done: ["queued"],
}

export function change(job: Job, now: number, patch: Partial<Job>): Job {
  const phase = patch.phase ?? job.phase
  if (phase !== job.phase && !transitions[job.phase].includes(phase)) {
    throw new Error(`Invalid job transition ${job.phase} → ${phase}`)
  }
  return JobRecord.parse({
    ...job, ...patch, ...(phase === "review" ? {} : { pendingDelivery: undefined }),
    ...(phase === "review" && job.phase !== "review" ? { reviewWindow: undefined, reviewNotice: undefined } : {}),
    ...((patch.artifact ?? job.artifact)?.sha !== job.reviewContext?.sha ? { reviewContext: undefined } : {}),
    ...(phase === "done" ? { conflict: undefined } : {}),
    phase, reserved: phase === "executing", updated: now, revision: job.revision + 1,
  })
}

export function createJob(input: Intake, options: {
  id: string; project: string; now: number; selection: Job["selection"]; publication: boolean
}): Job {
  return JobRecord.parse({
    ...input, id: options.id, project: options.project, phase: "queued", revision: 1,
    created: options.now, updated: options.now, attempt: 0, reserved: false,
    operationGeneration: 1, operationStartedAt: input.authorization.at,
    selection: options.selection, publication: options.publication, reviews: [], controls: [],
    automaticConflicts: 0,
    ...(input.authorization.command ? { commandReceipts: [{ id: input.authorization.id, action: "start",
      actor: input.authorization.actor, actorID: input.authorization.command.actorID,
      at: input.authorization.at, bodyHash: input.authorization.command.bodyHash, generation: 1 }] } : {}),
  })
}
