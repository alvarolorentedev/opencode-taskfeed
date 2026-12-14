import { z } from "zod"
import { ExecutionModeSchema } from "../core/types.js"
import { Sha } from "../core/job.js"

export const JobStatusSchema = z.enum([
  "discovered",
  "queued",
  "starting",
  "running",
  "awaiting_approval",
  "publishing",
  "blocked",
  "completed",
  "failed",
  "cancelled",
])
export type JobStatus = z.infer<typeof JobStatusSchema>

export const JobPrioritySchema = z.enum(["high", "normal", "low"])
export type JobPriority = z.infer<typeof JobPrioritySchema>

export const PublicationSchema = z.object({
  status: z.enum(["disabled", "pending", "published", "failed", "local_only"]),
  mergeCommitSHA: Sha.optional(),
})
export type Publication = z.infer<typeof PublicationSchema>

export const WaitingSchema = z.object({
  scope: z.enum(["execution", "delivery"]),
  code: z.string().min(1),
  message: z.string().min(1),
  since: z.number().int().nonnegative(),
})
export type Waiting = z.infer<typeof WaitingSchema>

export const CapacityRefSchema = z.object({
  token: z.string(),
  generation: z.number().int().nonnegative().default(1),
  state: z.enum(["active", "ambiguous"]),
})
export type CapacityRef = z.infer<typeof CapacityRefSchema>

export const BlockerSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  at: z.number().int().nonnegative(),
  action: z.string().optional(),
})
export type Blocker = z.infer<typeof BlockerSchema>

export const JobTaskSchema = z.object({
  source: z.literal("github"),
  repository: z.string(),
  issueNumber: z.number().int().positive(),
  issueURL: z.string().url(),
  title: z.string(),
})
export type JobTask = z.infer<typeof JobTaskSchema>

export const ControlOutcomeSchema = z.enum(["pending", "succeeded", "refused", "failed"])
export type ControlOutcome = z.infer<typeof ControlOutcomeSchema>

export const JobViewSchema = z.object({
  phase: z.enum(["queued", "executing", "publishing", "review", "done"]).optional(),
  outcome: z.enum(["merged", "local", "no_change", "failed", "cancelled", "closed", "external_change"]).optional(),
  summary: z.string().optional(),
  jobID: z.string(),
  task: JobTaskSchema,
  status: JobStatusSchema,
  priority: JobPrioritySchema.default("normal"),
  revision: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  remainingAttempts: z.number().int().nonnegative().optional(),
  execution: ExecutionModeSchema,
  branch: z.string().nullable(),
  commitSHA: z.string().nullable(),
  pullRequestURL: z.string().nullable(),
  pullRequestNumber: z.number().int().positive().nullable(),
  publication: PublicationSchema.nullable(),
  sessionID: z.string().nullable(),
  runID: z.string().nullable(),
  workspaceDirectory: z.string().nullable(),
  capacity: CapacityRefSchema.nullable(),
  waiting: WaitingSchema.nullable().optional(),
  blocker: BlockerSchema.nullable(),
  queueReason: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().nullable(),
  completedAt: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  canRecoverOrphan: z.boolean().optional(),
  canDelete: z.boolean().optional(),
})
export type JobView = z.infer<typeof JobViewSchema>

export const MaintenanceFindingSchema = z.object({
  title: z.string().min(1),
  detail: z.string().min(1),
}).strict()
export type MaintenanceFinding = z.infer<typeof MaintenanceFindingSchema>

export const MaintenanceReportSchema = z.object({
  findings: z.array(MaintenanceFindingSchema),
}).strict()
export type MaintenanceReport = z.infer<typeof MaintenanceReportSchema>

const RemoteResourceStatusSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  remaining: z.number().int().nonnegative().optional(),
  used: z.number().int().nonnegative().optional(),
  resetAt: z.number().int().nonnegative().optional(),
  cooldownUntil: z.number().int().nonnegative().optional(),
  cooldownReason: z.enum(["rate_limit", "transient"]).optional(),
  knownRequests: z.number().int().nonnegative(),
  deferredOperations: z.number().int().nonnegative(),
}).strict()

const RemoteOperationCountsSchema = z.object({
  knownRequests: z.number().int().nonnegative(),
}).strict()

export const RemoteSourceStatusSchema = z.object({
  available: z.boolean(),
  retryAt: z.number().int().nonnegative().optional(),
  reason: z.enum(["rate_limit", "transient"]).optional(),
  diagnostics: z.object({
    host: z.string(),
    resources: z.record(z.string(), RemoteResourceStatusSchema),
    repositories: z.record(z.string(), z.record(z.string(), RemoteOperationCountsSchema)),
    recentFailures: z.array(z.object({
      at: z.number().int().nonnegative(),
      resource: z.string(),
      retryAt: z.number().int().nonnegative(),
      kind: z.enum(["rate_limit", "transient"]),
    }).strict()).max(10),
  }).strict(),
}).strict()
export type RemoteSourceStatus = z.infer<typeof RemoteSourceStatusSchema>

export const SchedulerViewSchema = z.object({
  enabled: z.boolean(),
  paused: z.boolean(),
  leader: z.boolean(),
  ready: z.boolean(),
  concurrency: z.number().int().positive(),
  running: z.number().int().nonnegative(),
  globalUsed: z.number().int().nonnegative(),
  globalLimit: z.number().int().positive(),
  globalAmbiguous: z.number().int().nonnegative(),
  capacityAvailable: z.boolean(),
  pollIntervalSeconds: z.number().int().positive(),
  lastPollAt: z.number().int().nonnegative().nullable(),
  lastSuccessfulPollAt: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  remote: RemoteSourceStatusSchema.optional(),
})
export type SchedulerView = z.infer<typeof SchedulerViewSchema>

export const TaskfeedSnapshotSchema = z.object({
  stateVersion: z.literal(2).optional(),
  plugin: z.object({ name: z.string(), version: z.string() }),
  project: z.object({ id: z.string(), canonical: z.string(), directory: z.string() }),
  config: z.object({
    status: z.enum(["valid", "missing", "invalid"]),
    path: z.string(),
    repository: z.string().nullable(),
    execution: ExecutionModeSchema.nullable(),
    error: z.string().nullable(),
  }),
  scheduler: SchedulerViewSchema,
  jobs: z.array(JobViewSchema),
})
export type TaskfeedSnapshot = z.infer<typeof TaskfeedSnapshotSchema>

export const TaskfeedOperationSchema = z.object({
  outcome: ControlOutcomeSchema,
  message: z.string().nullable(),
  snapshot: TaskfeedSnapshotSchema,
})
export type TaskfeedOperation = z.infer<typeof TaskfeedOperationSchema>

export const OrphanAssessmentOutcomeSchema = z.enum([
  "inactive", "attestation_required", "refused_active", "refused_unavailable", "ineligible",
])
export const OrphanAssessmentSchema = z.object({
  jobID: z.string().min(1),
  revision: z.number().int().nonnegative(),
  outcome: OrphanAssessmentOutcomeSchema,
  message: z.string().min(1),
  evidence: z.string().optional(),
  warning: z.string().optional(),
}).strict()
export type OrphanAssessmentView = z.infer<typeof OrphanAssessmentSchema>
