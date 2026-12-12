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
export const Feedback = Receipt.extend({ source: z.literal("comment").optional(), sha: Sha, text: z.string().max(8000) })
export type Feedback = z.infer<typeof Feedback>
export const CompletionReceipt = Receipt.extend({ sha: Sha })
export type CompletionReceipt = z.infer<typeof CompletionReceipt>
export const Phase = z.enum(["queued", "executing", "publishing", "review", "done"])
export const Health = z.object({
  kind: z.enum(["waiting", "blocked", "backoff", "unknown"]), code: z.string(), message: z.string(),
})
export type Health = z.infer<typeof Health>
const StoredJob = IntakeSchema.extend({
  id: JobId, project: z.string().min(1), phase: Phase, revision: Time,
  created: Time, updated: Time, attempt: Time,
  selection: ProviderSelection, publication: z.boolean(),
  reserved: z.boolean(), started: Time.optional(), cancellation: z.boolean().optional(),
  plan: WorkspacePlanSchema.optional(), workspace: WorkspaceSchema.optional(),
  request: z.object({ id: z.string(), prompt: z.string(), dispatched: z.boolean() }).optional(),
  handle: Handle.optional(), previous: Handle.optional(),
  feedback: Feedback.optional(), reviews: z.array(z.string()), controls: z.array(z.string()),
  completionReceipts: z.array(CompletionReceipt).optional(),
  pendingDelivery: z.object({ receiptID: z.string().min(1), status: z.enum(["ready", "uncertain", "accepted"]) }).optional(),
  completionAfter: Time.optional(),
  conflict: z.object({ completionID: z.string().min(1), agent: z.string().min(1), targetSHA: Sha.optional() }).optional(),
  candidate: Sha.optional(), artifact: Artifact.optional(),
  summary: z.string().optional(), mergeCommit: Sha.optional(),
  health: Health.optional(), retry: z.object({ failures: Time, due: Time }).optional(),
  outcome: z.enum(["merged", "local", "no_change", "failed", "cancelled", "closed", "external_change"]).optional(),
  archived: z.boolean().optional(),
}).strict().superRefine((job, ctx) => {
  if (job.reserved !== (job.phase === "executing") || (job.phase === "done") !== Boolean(job.outcome) ||
      (job.phase === "review" && !job.artifact) ||
      (job.pendingDelivery && (job.phase !== "review" || !job.completionReceipts?.some((receipt) => receipt.id === job.pendingDelivery!.receiptID))) ||
      (job.conflict && (!job.artifact || !job.completionReceipts?.some((receipt) => receipt.id === job.conflict!.completionID))) ||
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
    selection: options.selection, publication: options.publication, reviews: [], controls: [],
  })
}
