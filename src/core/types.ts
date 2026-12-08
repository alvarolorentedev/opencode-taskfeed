import { z } from "zod"

export interface StatusLabels {
  readonly running: string
  readonly review: string
  readonly blocked: string
  readonly completed: string
}

export const JobStatusSchema = z.enum([
  "discovered",
  "queued",
  "starting",
  "running",
  "awaiting_approval",
  "paused",
  "blocked",
  "completed",
  "failed",
  "cancelled",
])
export type JobStatus = z.infer<typeof JobStatusSchema>

export const JobPrioritySchema = z.enum(["high", "normal", "low"])
export type JobPriority = z.infer<typeof JobPrioritySchema>

export const ExecutionModeSchema = z.object({
  type: z.enum(["agent", "workflow"]),
  name: z.string().min(1),
})
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>

const ContextDigest = z.string().regex(/^[0-9a-f]{64}$/u)
const PolicyFilesSchema = z.record(z.string(), z.string().regex(/^100(?:644|755):[0-9a-f]{40}$/u))
export type PolicyFiles = z.infer<typeof PolicyFilesSchema>
export const ExecutionContextSchema = z.object({
  configHash: ContextDigest,
  agents: z.record(z.string(), ContextDigest),
  plugins: z.record(z.string(), ContextDigest),
  workflowHash: z.string().min(1).max(256).optional(),
  policyFiles: PolicyFilesSchema.optional(),
  policyVersion: z.literal(2).optional(),
}).strict()
export type ExecutionContext = z.infer<typeof ExecutionContextSchema>

export const WorkspaceSchema = z.object({
  directory: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
  baseSHA: z.string().min(1),
  strategy: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
})
export type Workspace = z.infer<typeof WorkspaceSchema>

/**
 * Resolved before a worktree is created and persisted first, so an interrupted
 * preparation recovers the exact original base instead of recomputing it.
 */
export const WorkspacePlanSchema = z.object({
  branch: z.string().min(1),
  name: z.string().min(1),
  baseBranch: z.string().min(1),
  baseSHA: z.string().regex(/^[0-9a-f]{40}$/u),
  remote: z.string().min(1).optional(),
  plannedAt: z.number().int().nonnegative(),
})
export type WorkspacePlan = z.infer<typeof WorkspacePlanSchema>

export const AdmissionAuthorizationSchema = z.object({
  repository: z.string(),
  issueNumber: z.number().int().positive(),
  issueURL: z.string().url(),
  actor: z.string(),
  admittedAt: z.number().int().nonnegative(),
  labels: z.array(
    z.object({
      name: z.string(),
      actor: z.string(),
      at: z.string(),
      eventID: z.union([z.string(), z.number()]).optional(),
    }),
  ),
})
export type AdmissionAuthorization = z.infer<typeof AdmissionAuthorizationSchema>

export const ContentReviewArtifactSchema = z.object({
  type: z.literal("content"),
  content: z.string(),
  contentHash: z.string(),
  commentID: z.number().int().positive().optional(),
  url: z.string().url().optional(),
  executionID: z.string().optional(),
})
export type ContentReviewArtifact = z.infer<typeof ContentReviewArtifactSchema>

export const CommitReviewArtifactSchema = z.object({
  type: z.literal("commit"),
  repository: z.string(),
  pullRequestNumber: z.number().int().positive(),
  url: z.string().url(),
  headSHA: z.string(),
  headRef: z.string().optional(),
  executionID: z.string().optional(),
})
export type CommitReviewArtifact = z.infer<typeof CommitReviewArtifactSchema>

export const ReviewArtifactSchema = z.discriminatedUnion("type", [
  ContentReviewArtifactSchema,
  CommitReviewArtifactSchema,
])
export type ReviewArtifact = z.infer<typeof ReviewArtifactSchema>

export const GateSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["native_review", "workflow_human"]),
  createdAt: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  providerRevision: z.number().int().nonnegative().optional(),
  providerGateID: z.string().min(1).max(64).optional(),
  reviewType: z.enum(["content", "commit"]).optional(),
  nodeID: z.string().optional(),
  outcomes: z.array(z.string()).optional(),
  commitSHA: z.string().optional(),
  summary: z.string().optional(),
  evidence: z
    .array(
      z.object({
        kind: z.enum(["file", "command", "url", "note", "commit"]),
        value: z.string(),
      }),
    )
    .optional(),
  pullRequestNumber: z.number().int().positive().optional(),
  pullRequestURL: z.string().url().optional(),
  remoteHeadSHA: z.string().optional(),
  artifact: ReviewArtifactSchema.optional(),
  runID: z.string().optional(),
  sessionID: z.string().optional(),
  commentID: z.number().int().positive().optional(),
  status: z.enum(["open", "approved", "changes_requested", "cancelled", "stale"]).default("open"),
  noticeFailure: z.object({
    attempts: z.number().int().positive(),
    error: z.string(),
    retryAt: z.number().int().nonnegative().optional(),
  }).optional(),
  decidedBy: z.string().optional(),
  decidedAt: z.number().int().nonnegative().optional(),
  decisionCommentID: z.number().int().positive().optional(),
  decisionCommentUpdatedAt: z.string().optional(),
})
export type Gate = z.infer<typeof GateSchema>

export const DecisionAdmissionSchema = z.object({
  requestID: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  kind: z.enum(["provider_decision", "workflow_rework"]).optional(),
  objective: z.string().max(15_000).optional(),
  sessionID: z.string().optional(),
  runID: z.string().optional(),
})
export type DecisionAdmission = z.infer<typeof DecisionAdmissionSchema>

export const PendingDecisionSchema = z.object({
  kind: z.enum(["approved", "changes_requested", "outcome"]),
  outcome: z.string().optional(),
  feedback: z.string().default(""),
  gateID: z.string(),
  gateRevision: z.number().int().nonnegative(),
  commentID: z.number().int().positive(),
  receivedAt: z.number().int().nonnegative(),
  commentAuthor: z.string().optional(),
  commentBodyHash: z.string().optional(),
  reviewedSHA: z.string().optional(),
  reviewedContentHash: z.string().optional(),
  admission: DecisionAdmissionSchema.optional(),
})
export type PendingDecision = z.infer<typeof PendingDecisionSchema>

export const PublicationIssueSchema = z.enum(["secret_finding", "scanner_unavailable", "candidate_changed", "artifact_policy"])

export const PublicationSchema = z.object({
  reason: PublicationIssueSchema.optional(),
  status: z.enum(["disabled", "pending", "published", "failed", "local_only"]),
  baseBranch: z.string().optional(),
  mergeCommitSHA: z.string().regex(/^[0-9a-f]{40}$/u).optional(),
  mergedAt: z.number().int().nonnegative().optional(),
  branch: z.string().optional(),
  remote: z.string().optional(),
  pullRequestNumber: z.number().int().positive().optional(),
  pullRequestURL: z.string().url().optional(),
  headSHA: z.string().optional(),
  error: z.string().optional(),
  retryable: z.boolean().optional(),
  retryAt: z.number().int().nonnegative().optional(),
  baseAdvanced: z.literal(true).optional(),
})
export type Publication = z.infer<typeof PublicationSchema>

/**
 * Durable per-stage progress. `fingerprint` is derived from provider-side work
 * (messages, tokens, run revision) or saved delivery checkpoints, never from
 * scheduler heartbeats, so a credential-free timer write cannot mask a stall.
 */
export const StallStageSchema = z.enum(["implementation", "review_publication"])
export type StallStage = z.infer<typeof StallStageSchema>

export const StageProgressSchema = z.object({
  stage: StallStageSchema,
  attempt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  /** Last successful observation of this stage's progress source. */
  observedAt: z.number().int().nonnegative().optional(),
  fingerprint: z.string().min(1).max(200).optional(),
  stalledAt: z.number().int().nonnegative().optional(),
  thresholdSeconds: z.number().int().positive().optional(),
}).strict()
export type StageProgress = z.infer<typeof StageProgressSchema>

export function stallStageLabel(stage: StallStage): string {
  return stage === "implementation" ? "implementation" : "review/publication"
}

/** Delivery fingerprints are post-completion checkpoints; execution fingerprints are provider observations. */
export function stallActivity(progress: Pick<StageProgress, "stage" | "fingerprint">): "execution" | "delivery" {
  if (progress.fingerprint?.startsWith("delivery:")) return "delivery"
  if (progress.fingerprint?.startsWith("exec:")) return "execution"
  return progress.stage === "implementation" ? "execution" : "delivery"
}

export const ExecutionRefSchema = z.object({
  mode: z.enum(["agent", "workflow"]),
  sessionID: z.string().optional(),
  runID: z.string().optional(),
  runRevision: z.number().int().nonnegative().optional(),
  promptMessageID: z.string().optional(),
  promptRequestID: z.string().optional(),
  rootSessionID: z.string().optional(),
  startedAt: z.number().int().nonnegative(),
  lastObservedAt: z.number().int().nonnegative().optional(),
})
export type ExecutionRef = z.infer<typeof ExecutionRefSchema>

export const CapacityRefSchema = z.object({
  token: z.string(),
  generation: z.number().int().nonnegative().default(1),
  state: z.enum(["active", "ambiguous"]),
})
export type CapacityRef = z.infer<typeof CapacityRefSchema>

/**
 * Durable cancellation lifecycle. `requested` means Taskfeed asked the provider
 * to stop; `confirmed` means the provider proved inactivity; `unverified` means
 * repeated attempts did not prove it. A new attempt resets the record.
 */
export const CancellationSchema = z.object({
  kind: z.enum(["timeout", "developer"]),
  attempt: z.number().int().nonnegative(),
  state: z.enum(["requested", "confirmed", "unverified"]),
  requestedAt: z.number().int().nonnegative(),
  lastAttemptAt: z.number().int().nonnegative(),
  cancelAttempts: z.number().int().nonnegative().default(0),
  sessionID: z.string().optional(),
  runID: z.string().optional(),
  message: z.string().optional(),
})
export type Cancellation = z.infer<typeof CancellationSchema>

export const BlockerSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  at: z.number().int().nonnegative(),
  action: z.string().optional(),
})
export type Blocker = z.infer<typeof BlockerSchema>

export const DependencyBlockerSchema = z.object({
  /** The prerequisite issue, or null when the declaration itself is invalid. */
  issueNumber: z.number().int().positive().nullable(),
  reason: z.string().min(1).max(500),
})
export type DependencyBlocker = z.infer<typeof DependencyBlockerSchema>

/**
 * Fresh dependency evidence for queued work. Waiting is a normal queue state:
 * it never blocks the job, consumes capacity or increments attempts.
 */
export const DependencyStateSchema = z.object({
  declared: z.array(z.number().int().positive()),
  checkedAt: z.number().int().nonnegative(),
  blockers: z.array(DependencyBlockerSchema),
})
export type DependencyState = z.infer<typeof DependencyStateSchema>

const ExternalOutcomeSchema = z.object({
  kind: z.enum(["merged", "closed", "missing"]),
  message: z.string().min(1),
})
export type ExternalOutcome = z.infer<typeof ExternalOutcomeSchema>

export const JobEventSchema = z.object({
  at: z.number().int().nonnegative(),
  status: JobStatusSchema,
  message: z.string(),
})
export type JobEvent = z.infer<typeof JobEventSchema>

export const JobTaskSchema = z.object({
  source: z.literal("github"),
  repository: z.string(),
  issueNumber: z.number().int().positive(),
  issueURL: z.string().url(),
  title: z.string(),
  bodyHash: z.string(),
  enqueuedBy: z.string(),
  enqueuedAt: z.number().int().nonnegative(),
  updatedAt: z.string(),
})
export type JobTask = z.infer<typeof JobTaskSchema>

const CompletionSchema = z.object({
  workflowOutcome: z.literal("no_change").optional(),
  summary: z.string(),
  evidence: z.array(z.object({ kind: z.enum(["file", "command", "url", "note", "commit"]), value: z.string() })),
  headSHA: z.string().optional(),
  retryAt: z.number().int().nonnegative().optional(),
  failures: z.number().int().nonnegative().optional(),
})

export const JobRecordSchema = z.object({
  schemaVersion: z.literal(1),
  jobID: z.string().min(1),
  projectKey: z.string().min(1),
  taskKey: z.string().min(1),
  task: JobTaskSchema,
  admission: AdmissionAuthorizationSchema.optional(),
  originalRequirements: z.object({ bodyHash: z.string(), body: z.string().max(8_000) }).optional(),
  status: JobStatusSchema,
  priority: JobPrioritySchema.default("normal"),
  revision: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  feedbackIterations: z.number().int().nonnegative(),
  idempotencyKey: z.string().min(1),
  execution: ExecutionModeSchema,
  executionContext: ExecutionContextSchema.optional(),
  workspace: WorkspaceSchema.nullable(),
  /** Durable base decision written before any worktree side effect. */
  workspacePlan: WorkspacePlanSchema.optional(),
  /** Consecutive workspace preparation failures; manual retry resets it. */
  preparationFailures: z.number().int().nonnegative().optional(),
  executionRef: ExecutionRefSchema.nullable(),
  /** Last meaningful provider-side progress for the active stage. */
  stageProgress: StageProgressSchema.optional(),
  launch: z.enum(["preparing", "admitting"]).optional(),
  /** Optional on older records, whose attempt was already charged at launch. */
  launchAttempt: z.number().int().positive().optional(),
  completion: CompletionSchema.optional(),
  candidateHistory: z.array(z.object({
    at: z.number().int().nonnegative(),
    completion: CompletionSchema,
    gate: GateSchema.nullable(),
    publication: PublicationSchema.nullable(),
  })).optional(),
  blockerValidation: z.object({
    attempts: z.number().int().positive(),
    agent: z.string().min(1).max(100),
    headSHA: z.string().regex(/^[0-9a-f]{40}$/u),
    startedAt: z.number().int().nonnegative(),
    deadlineAt: z.number().int().nonnegative(),
    originalAction: z.string().optional(),
    sessionID: z.string().min(1).optional(),
    promptMessageID: z.string().min(1).optional(),
    stopRequestedAt: z.number().int().nonnegative().optional(),
    stopAttempts: z.number().int().nonnegative().optional(),
    /** Earliest time the next bounded validator attempt may start after a retry. */
    nextAttemptAt: z.number().int().nonnegative().optional(),
    result: z.object({
      action: z.enum(["retry", "human_required"]),
      reason: z.string().min(1).max(1000),
      evidence: z.array(z.string().max(250)).max(4),
    }).strict().optional(),
  }).optional(),
  recovery: z.object({ reason: z.string(), summary: z.string().optional() }).optional(),
  executionHistory: z.array(ExecutionRefSchema).default([]),
  extraAttemptsUsed: z.number().int().nonnegative().default(0),
  gate: GateSchema.nullable(),
  pendingDecision: PendingDecisionSchema.nullable(),
  publication: PublicationSchema.nullable(),
  integrationReview: z.object({
    headSHA: z.string().regex(/^[0-9a-f]{40}$/u),
    reviewer: z.string().min(1),
    requestID: z.string().min(1),
    startedAt: z.number().int().nonnegative(),
    status: z.enum(["admitting", "running", "approved", "changes_requested", "failed"]),
    sessionID: z.string().optional(),
    promptMessageID: z.string().optional(),
    rationale: z.string().max(1000).optional(),
    mergeRequestedAt: z.number().int().nonnegative().optional(),
    baseUpdate: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/u), branch: z.string() }).optional(),
  }).optional(),
  capacity: CapacityRefSchema.nullable(),
  cancellation: CancellationSchema.nullable().default(null),
  blocker: BlockerSchema.nullable(),
  labels: z.object({
    ready: z.array(z.string()),
    applied: z.array(z.string()),
  }),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().optional(),
  completedAt: z.number().int().nonnegative().optional(),
  retryAt: z.number().int().nonnegative().optional(),
  dependencies: DependencyStateSchema.optional(),
  lastError: z.string().optional(),
  resultCommentID: z.number().int().positive().optional(),
  blockerCommentHash: z.string().optional(),
  externalOutcome: ExternalOutcomeSchema.optional(),
  events: z.array(JobEventSchema).max(50).default([]),
})

/**
 * A stall timestamp is meaningful only while its stage-stall blocker is
 * active. Normalize at the persistence boundary so a finished or waiting
 * stage can never report itself as stalled or inherit a previous episode.
 */
export const JobSchema = JobRecordSchema.transform((job) =>
  (job.status === "blocked" && job.blocker?.code === "stage_stalled") || job.stageProgress?.stalledAt === undefined
    ? job
    : { ...job, stageProgress: { ...job.stageProgress, stalledAt: undefined } })
export type Job = z.infer<typeof JobSchema>

export const SettingsSchema = z.object({
  enabledOverride: z.boolean().optional(),
  paused: z.boolean().default(false),
  updatedAt: z.number().int().nonnegative(),
  updatedBy: z.string(),
})
export type Settings = z.infer<typeof SettingsSchema>

export const ControlOutcomeSchema = z.enum(["pending", "succeeded", "refused", "failed"])
export type ControlOutcome = z.infer<typeof ControlOutcomeSchema>

export const ControlRequestSchema = z.object({
  id: z.string().min(1),
  action: z.enum([
    "dispatch",
    "cancel",
    "retry",
    "recover",
    "recover_orphan",
    "cleanup_workspace",
    "pause_workflow",
    "resume_workflow",
    "resume_job",
    "status",
    "reconsider",
    "invalid",
  ]),
  jobID: z.string().optional(),
  authorizeExtraAttempt: z.boolean().optional(),
  refreshExecutionPolicy: z.boolean().optional(),
  at: z.number().int().nonnegative(),
  requestedBy: z.string(),
  remote: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("comment"), id: z.number().int().positive(), digest: z.string() }),
    z.object({ kind: z.literal("label"), digest: z.string() }),
  ]).optional(),
  startedRevision: z.number().int().nonnegative().optional(),
  reported: z.boolean().optional(),
  status: ControlOutcomeSchema.default("pending"),
  message: z.string().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
})
export type ControlRequest = z.infer<typeof ControlRequestSchema>
/** Requests may be queued without an explicit status; it defaults to pending. */
export type ControlRequestInput = z.input<typeof ControlRequestSchema>

export const ControlViewSchema = z.object({
  id: z.string(),
  action: z.string(),
  jobID: z.string().nullable(),
  status: ControlOutcomeSchema,
  message: z.string().nullable(),
  at: z.number().int().nonnegative(),
})
export type ControlView = z.infer<typeof ControlViewSchema>

export const JobRemovalSchema = z.object({
  version: z.literal(1),
  jobID: z.string().min(1),
  taskKey: z.string().min(1),
  repository: z.string(),
  issueNumber: z.number().int().positive(),
  labels: z.array(z.string()),
  reason: z.string().min(1),
  removedAt: z.number().int().nonnegative(),
})
export type JobRemoval = z.infer<typeof JobRemovalSchema>

export const JobViewSchema = z.object({
  jobID: z.string(),
  task: JobTaskSchema,
  status: JobStatusSchema,
  priority: JobPrioritySchema.default("normal"),
  revision: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  feedbackIterations: z.number().int().nonnegative(),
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
  gate: GateSchema.nullable(),
  pendingDecision: PendingDecisionSchema.nullable(),
  integrationStatus: z.enum(["admitting", "running", "approved", "changes_requested", "failed"]).optional(),
  blocker: BlockerSchema.nullable(),
  cancellation: CancellationSchema.nullable(),
  progress: z.object({
    stage: StallStageSchema,
    activity: z.enum(["execution", "delivery"]),
    attempt: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative(),
    lastProgressAt: z.number().int().nonnegative(),
    lastObservedAt: z.number().int().nonnegative().nullable(),
    stalledAt: z.number().int().nonnegative().nullable(),
    thresholdSeconds: z.number().int().positive().nullable(),
  }).strict().nullable().default(null),
  queueReason: z.string().nullable(),
  labels: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().nullable(),
  completedAt: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  externalOutcome: ExternalOutcomeSchema.optional(),
})
export type JobView = z.infer<typeof JobViewSchema>

export const MaintenanceFindingSchema = z.object({
  kind: z.enum(["job", "capacity", "index", "control"]),
  id: z.string().min(1),
  jobID: z.string().nullable(),
  title: z.string().min(1),
  detail: z.string().min(1),
  active: z.boolean().default(false),
  requiresOverride: z.boolean().default(false),
  capacity: CapacityRefSchema.nullable(),
})
export type MaintenanceFinding = z.infer<typeof MaintenanceFindingSchema>

export const MaintenanceReportSchema = z.object({
  projectKey: z.string(),
  checkedAt: z.number().int().nonnegative(),
  findings: z.array(MaintenanceFindingSchema),
  warnings: z.array(z.string()),
})
export type MaintenanceReport = z.infer<typeof MaintenanceReportSchema>

export const ResetReportSchema = z.object({
  projectKey: z.string(),
  dryRun: z.boolean(),
  executed: z.boolean(),
  automationEnabled: z.boolean(),
  blocked: z.array(z.string()),
  jobs: z.array(
    z.object({
      jobID: z.string(),
      taskKey: z.string(),
      issueNumber: z.number().int().positive(),
      status: JobStatusSchema,
      sessionID: z.string().nullable(),
      workspaceDirectory: z.string().nullable(),
      capacity: CapacityRefSchema.nullable(),
    }),
  ),
  controls: z.array(z.object({ id: z.string(), action: z.string(), jobID: z.string().nullable() })),
  indexes: z.array(z.string()),
  tombstones: z.array(z.string()),
  capacity: z.array(z.object({ jobID: z.string(), state: z.enum(["active", "ambiguous"]), generation: z.number().int().nonnegative() })),
  settings: z.boolean(),
  warnings: z.array(z.string()),
})
export type ResetReport = z.infer<typeof ResetReportSchema>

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
  cliInvocations: z.number().int().nonnegative(),
  knownRequests: z.number().int().nonnegative(),
  estimatedRequests: z.number().int().nonnegative(),
  unmeasuredApiInvocations: z.number().int().nonnegative(),
}).strict()

export const RemoteSourceStatusSchema = z.object({
  available: z.boolean(),
  retryAt: z.number().int().nonnegative().optional(),
  reason: z.enum(["rate_limit", "transient"]).optional(),
  diagnostics: z.object({
    host: z.string(),
    cliInvocations: z.number().int().nonnegative(),
    knownApiRequests: z.number().int().nonnegative(),
    estimatedApiRequests: z.number().int().nonnegative(),
    unmeasuredApiInvocations: z.number().int().nonnegative(),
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
  controls: z.array(ControlViewSchema),
  warnings: z.array(z.string()),
})
export type TaskfeedSnapshot = z.infer<typeof TaskfeedSnapshotSchema>

export const TaskfeedOperationSchema = z.object({
  outcome: ControlOutcomeSchema,
  message: z.string().nullable(),
  controlID: z.string().nullable(),
  snapshot: TaskfeedSnapshotSchema,
})
export type TaskfeedOperation = z.infer<typeof TaskfeedOperationSchema>

export interface IssueComment {
  readonly id: number
  readonly author: string
  readonly body: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface LinkedPullRequest {
  readonly number: number
  readonly url: string
  readonly state: "open" | "closed" | "merged"
  readonly headSHA?: string
  readonly headRef?: string
  readonly draft?: boolean
}

export interface PullRequestInfo extends LinkedPullRequest {
  readonly baseRef?: string
  readonly baseRepository?: string | null
  readonly headRepository?: string | null
  readonly headSHA: string
  readonly headRef?: string
  readonly draft: boolean
}

export interface IssueContext {
  readonly repository: string
  readonly number: number
  readonly title: string
  readonly url: string
  readonly body: string
  readonly labels: readonly string[]
  readonly updatedAt: string
  readonly comments: readonly IssueComment[]
  readonly linkedPullRequests: readonly LinkedPullRequest[]
  readonly bodyHash: string
}

export interface IssueTask extends IssueContext {
  readonly enqueuedBy: string
  readonly enqueuedAt: number
}

export interface IssueSummary {
  readonly repository: string
  readonly number: number
  readonly title: string
  readonly url: string
  readonly updatedAt: string
  readonly labels: readonly string[]
}

export interface IssueState {
  readonly state: "open" | "closed" | "missing"
  readonly labels: readonly string[]
}

export interface DecisionComment {
  readonly id: number
  readonly author: string
  readonly body: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PublishedComment {
  readonly commentID: number
  readonly url?: string
}

export interface ExternalGate {
  readonly kind: "native_review" | "workflow_human"
  readonly artifact?: ReviewArtifact
  readonly providerRevision?: number
  readonly providerGateID?: string
  readonly reviewType?: "content" | "commit"
  readonly nodeID?: string
  readonly outcomes?: readonly string[]
  readonly commitSHA?: string
  readonly summary: string
  readonly evidence: readonly ExecutionEvidence[]
}

export interface ExecutionEvidence {
  readonly kind: "file" | "command" | "url" | "note" | "commit"
  readonly value: string
}

export interface ExecutionObservation {
  readonly state:
    | "starting"
    | "running"
    | "paused"
    | "awaiting_approval"
    | "completed"
    | "failed"
    | "interrupted"
    | "blocked"
    | "cancelled"
    | "unknown"
  readonly sessionID?: string
  readonly rootSessionID?: string
  readonly runID?: string
  readonly runRevision?: number
  readonly gate?: ExternalGate
  readonly summary?: string
  readonly workflowOutcome?: "no_change"
  readonly workflowExecution?: { elapsedMs: number; budgetMs: number }
  readonly evidence?: readonly ExecutionEvidence[]
  readonly error?: { code: string; message: string; action?: string }
  readonly promptObserved?: boolean
  /** Opaque, monotonic evidence of provider-side work; absent when unknown. */
  readonly progress?: string
  readonly resumable?: boolean
  /** The provider verified that the blocked execution has no active work. */
  readonly inactive?: true
  readonly interruptedRevision?: number
  readonly pauseReason?: "user" | "route" | "no_progress"
  readonly pendingPermission?: { requestID: string; action: string; resources: readonly string[] }
  readonly usage?: {
    input?: number
    output?: number
    costUSD?: number
    source?: string
    enforced?: boolean
  }
}

export interface PublicationResult {
  readonly reason?: z.infer<typeof PublicationIssueSchema>
  readonly baseBranch?: string
  readonly status: "published" | "disabled" | "failed" | "local_only"
  readonly branch?: string
  readonly remote?: string
  readonly pullRequestNumber?: number
  readonly pullRequestURL?: string
  readonly headSHA?: string
  readonly error?: string
  readonly retryable?: boolean
  readonly retryAt?: number
  readonly baseAdvanced?: true
}
