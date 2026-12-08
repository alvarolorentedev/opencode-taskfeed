import type {
  AdmissionAuthorization,
  DecisionComment,
  ExecutionContext,
  ExecutionEvidence,
  ExecutionMode,
  ExecutionObservation,
  Gate,
  IssueState,
  IssueSummary,
  IssueContext,
  IssueTask,
  LinkedPullRequest,
  PolicyFiles,
  PublicationResult,
  RemoteSourceStatus,
  PublishedComment,
  PullRequestInfo,
  Workspace,
  WorkspacePlan,
} from "./types.js"

/** A provider failure proven to happen before session creation or prompt submission. */
export class PreAdmissionError extends Error {
  readonly transient: boolean

  constructor(message: string, options?: { cause?: unknown; transient?: boolean }) {
    super(message, options)
    this.name = "PreAdmissionError"
    this.transient = options?.transient ?? false
  }
}

export type WorkspacePreparationCode =
  | "remote_unavailable"
  | "base_branch_missing"
  | "default_branch_unresolved"
  | "fetch_failed"
  | "base_unrecorded"
  | "base_mismatch"
  | "workspace_conflict"
  | "worktree_invalid"
  | "execution_preflight"

export class WorkspacePreparationError extends Error {
  constructor(
    readonly code: WorkspacePreparationCode,
    message: string,
    readonly transient: boolean = false,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = "WorkspacePreparationError"
  }
}

export interface SourceValidation {
  readonly defaultBranch: string
  readonly repository: string
}

export interface ReadyListing {
  readonly issues: readonly IssueSummary[]
  readonly skipped: readonly { number: number; reason: string }[]
}

/** Why a job's issue comments are being read, so adapters and tests can tell
 *  approval decisions apart from remote-control commands. */
export type DecisionReadPurpose = "approval" | "control"

export type DependencyIssueState = "open" | "closed" | "missing" | "invalid"
export type DependencyIssueStateReason = "completed" | "not_planned" | "duplicate" | "reopened" | "unknown" | null

/** A fresh, same-repository snapshot used only for dependency eligibility. */
export interface DependencyIssueSnapshot {
  readonly repository: string
  readonly number: number
  readonly state: DependencyIssueState
  readonly stateReason: DependencyIssueStateReason
  readonly body: string
}

/** The bounded read surface dependency evaluation needs. */
export interface DependencySource {
  getDependencyIssue(repository: string, issueNumber: number, signal?: AbortSignal): Promise<DependencyIssueSnapshot>
  listLinkedPullRequests(repository: string, issueNumber: number, signal?: AbortSignal): Promise<readonly LinkedPullRequest[]>
  getPullRequest(repository: string, pullRequestNumber: number, signal?: AbortSignal): Promise<PullRequestInfo | undefined>
}

export interface WorkSource extends DependencySource {
  readonly repository: string
  remoteStatus?(): Promise<RemoteSourceStatus>
  refreshRemoteSnapshots?(): void
  validate(signal?: AbortSignal): Promise<SourceValidation>
  ensureLabels(labels: readonly string[], signal?: AbortSignal): Promise<void>
  listReady(input: { triggerLabels: readonly string[]; enqueueUsers: readonly string[]; signal?: AbortSignal }): Promise<ReadyListing>
  authorizeAdmission(
    summary: IssueSummary,
    policy: { triggerLabels: readonly string[]; enqueueUsers: readonly string[] },
    signal?: AbortSignal,
  ): Promise<AdmissionAuthorization>
  loadContext(summary: IssueSummary, signal?: AbortSignal): Promise<IssueContext>
  getIssueState(task: { repository: string; issueNumber: number; issueURL: string }): Promise<IssueState>
  readDecisions(
    job: { task: { repository: string; issueNumber: number } },
    purpose?: DecisionReadPurpose,
    signal?: AbortSignal,
  ): Promise<readonly DecisionComment[]>
  getComment(repository: string, issueNumber: number, commentID: number, signal?: AbortSignal): Promise<DecisionComment | undefined>
  applyLabels(
    input: { repository: string; issueNumber: number; add: readonly string[]; remove: readonly string[] },
    signal?: AbortSignal,
  ): Promise<void>
  upsertComment(
    input: {
      repository: string
      issueNumber: number
      marker: string
      body: string
      commentID?: number
      signal?: AbortSignal
    },
  ): Promise<PublishedComment>
}

export interface WorkspaceState {
  readonly exists: boolean
  readonly clean: boolean
  readonly headSHA?: string
  readonly dirtyFiles: readonly string[]
  readonly trackedDirtyFiles?: readonly string[]
}

export interface WorkspaceProvider {
  prepare(input: {
    jobID: string
    issueNumber: number
    title: string
    /** Explicit configured base; omitted means the configured remote's default. */
    baseBranch?: string
    /** Persisted plan from an interrupted preparation; never recalculated. */
    plan?: WorkspacePlan
    /** Persists the plan before the first worktree side effect. */
    onPlan?: (plan: WorkspacePlan) => Promise<void>
  }): Promise<Workspace>
  state(workspace: Workspace, workflowPolicy?: PolicyFiles): Promise<WorkspaceState>
  workflowPolicy?(): Promise<PolicyFiles>
  installWorkflowPolicy?(workspace: Workspace, previous: PolicyFiles | undefined, expected: PolicyFiles): Promise<void>
  candidateSHA?(workspace: Workspace): Promise<string | undefined>
  integrateBase?(workspace: Workspace, headSHA: string, baseBranch: string, baseSHA: string): Promise<string>
  restore?(workspace: Workspace, reviewedSHA: string): Promise<Workspace>
  cleanup(workspace: Workspace): Promise<void>
}

export interface ExecutionStart {
  readonly sessionID?: string
  readonly runID?: string
  readonly runRevision?: number
  readonly promptMessageID?: string
  readonly rootSessionID?: string
}

export interface ExecutionInspectionInput {
  readonly jobID: string
  readonly attempt?: number
  readonly rootSessionID?: string
  readonly sessionID?: string
  readonly runID?: string
  readonly workspaceDirectory?: string
}

export interface OrphanRecoveryEvidence {
  /** Session the provider explicitly reported as not found. */
  readonly missingSessionID: string
  /** Other sessions for the exact job, attempt and worktree that were inspected. */
  readonly inspectedSessionIDs: readonly string[]
}

export interface Executor {
  readonly mode: ExecutionMode["type"]
  validate(input: { name: string; canonicalDirectory: string }): Promise<void>
  captureContext?(name: string): ExecutionContext | undefined
  forContext?(context: ExecutionContext, name: string): Executor
  start(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    prompt: string
    idempotencyKey: string
    execution: ExecutionMode
    attempt: number
    requestID?: string
    objective?: string
    readOnlyReview?: true
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionStart>
  /** Native execution creates a session first, then admits its prompt. */
  submit?(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    sessionID?: string
    prompt: string
    requestID: string
    attempt: number
    verifyAdmission?: () => Promise<void>
  }): Promise<{ promptMessageID?: string }>
  inspect(input: ExecutionInspectionInput & { promptMessageID?: string }): Promise<ExecutionObservation>
  respond(input: {
    jobID: string
    task: IssueTask
    sessionID?: string
    runID?: string
    workspaceDirectory: string
    gate: Gate
    decision: { kind: "approved" | "changes_requested" | "outcome"; outcome?: string; feedback: string }
    requestID: string
    attempt: number
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionStart>
  cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean; observation?: ExecutionObservation }>
  recover?(input: {
    jobID: string
    workspace: Workspace
    attempt: number
    rework?: { requestID: string; objective: string }
  }): Promise<ExecutionStart | undefined>
  /** Explicit developer override for a session the provider confirms no longer exists. */
  inspectOrphan?(input: {
    jobID: string
    sessionID: string
    workspace: Workspace
    attempt: number
  }): Promise<OrphanRecoveryEvidence>
  pause?(input: ExecutionInspectionInput): Promise<void>
  resume?(input: ExecutionInspectionInput & {
    interruptedRevision?: number
    verifyAdmission?: () => Promise<void>
  }): Promise<void>
}

export interface PublicationInput {
  readonly jobID: string
  readonly repository: string
  readonly issueNumber: number
  readonly title: string
  readonly issueURL: string
  readonly branch: string
  readonly baseSHA: string
  /** Selected base branch name; omitted only for jobs recorded before it existed. */
  readonly baseBranch?: string
  readonly headSHA: string
  readonly workspace: Workspace
  readonly summary: string
  readonly evidence: readonly ExecutionEvidence[]
  readonly existingPullRequest?: { number: number; url: string; headSHA: string }
  readonly preserveExistingPullRequestBody?: boolean
}

export interface DeliveryArtifact {
  readonly repository: string
  readonly number: number
  readonly branch: string
  readonly baseBranch: string
  readonly headSHA: string
}

export type DeliveryObservation =
  | { kind: "ready" | "waiting" | "stale" | "closed" | "draft" | "conflict" }
  | { kind: "behind"; baseSHA: string }
  | { kind: "merged"; sha: string; at: number }

export interface DeliveryPort {
  inspect(artifact: DeliveryArtifact): Promise<DeliveryObservation>
  protectedTarget(baseBranch: string): Promise<boolean>
  merge(artifact: DeliveryArtifact, authorize: () => Promise<void>): Promise<void>
}

export interface Publisher {
  readonly enabled: boolean
  publish(input: PublicationInput): Promise<PublicationResult>
}

export interface CapacityPort {
  acquire(input: {
    projectKey: string
    jobID: string
    state?: "active" | "ambiguous"
    recover?: boolean
  }): Promise<{
    token: string
    generation: number
    state: "active" | "ambiguous"
    projectKey: string
    jobID: string
  } | undefined>
  heartbeat(slot: { projectKey: string; jobID: string; token: string; generation?: number }): Promise<boolean>
  markAmbiguous(slot: { projectKey: string; jobID: string; token: string; generation?: number }): Promise<unknown>
  release(slot: { projectKey: string; jobID: string; token: string; generation?: number }): Promise<boolean>
  snapshot(): Promise<{
    limit: number
    used: number
    ambiguous: number
    slots: readonly {
      projectKey: string
      jobID: string
      token: string
      generation: number
      state: "active" | "ambiguous"
      heartbeatAt: number
    }[]
  }>
}

export interface LeaderPort {
  isLeader(): Promise<boolean>
  heartbeat(): Promise<boolean>
}
