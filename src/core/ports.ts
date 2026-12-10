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
  PublicationResult,
  RemoteSourceStatus,
  PublishedComment,
  PullRequestInfo,
  Workspace,
  WorkspacePlan,
} from "./types.js"

/** A provider failure proven to happen before any execution side effect. */
export class PreAdmissionError extends Error {
  readonly transient: boolean

  constructor(message: string, options?: { cause?: unknown; transient?: boolean }) {
    super(message, options)
    this.name = "PreAdmissionError"
    this.transient = options?.transient ?? false
  }
}

/** The provider may have created an execution or submitted work. */
export class ExecutionAdmissionError extends Error {
  constructor(
    message: string,
    readonly handle: ExecutionHandle | undefined,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = "ExecutionAdmissionError"
  }
}

export interface ExecutionHandle {
  readonly sessionID?: string
  readonly runID?: string
  readonly runRevision?: number
  readonly promptMessageID?: string
  readonly rootSessionID?: string
}

export type ExecutionRecovery =
  | { readonly kind: "found"; readonly handle: ExecutionHandle }
  | { readonly kind: "not_admitted"; readonly evidence?: string }
  | { readonly kind: "unknown"; readonly message: string; readonly handle?: ExecutionHandle }

export interface ExecutionInspectionInput {
  readonly jobID: string
  readonly attempt?: number
  readonly rootSessionID?: string
  readonly sessionID?: string
  readonly runID?: string
  readonly workspaceDirectory?: string
}

export interface Executor {
  readonly mode: ExecutionMode["type"]
  /** Authorizes the policy at the assigned location for a new execution or review turn. */
  validate(input: {
    name: string
    directory: string
    expected?: ExecutionContext
  }): Promise<ExecutionContext | undefined>
  /** Creates and admits an execution. Returns only after admission. */
  start(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    execution: ExecutionMode
    prompt: string
    attempt: number
    requestID: string
    context?: ExecutionContext
    readOnly?: boolean
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle>
  inspect(input: ExecutionInspectionInput & { promptMessageID?: string }): Promise<ExecutionObservation>
  /** Continues the same job with review feedback. */
  continue?(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    execution: ExecutionMode
    sessionID?: string
    runID?: string
    prompt: string
    requestID: string
    attempt: number
    context?: ExecutionContext
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle>
  cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean; observation?: ExecutionObservation }>
  recover(input: {
    jobID: string
    workspace: Workspace
    attempt: number
    requestID: string
    workflowID?: string
    objective?: string
  }): Promise<ExecutionRecovery>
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

export type DecisionReadPurpose = "approval" | "control"

export interface ConversationTarget {
  readonly repository: string
  readonly conversationNumber: number
}

export type DependencyIssueState = "open" | "closed" | "missing" | "invalid"
export type DependencyIssueStateReason = "completed" | "not_planned" | "duplicate" | "reopened" | "unknown" | null

export interface DependencyIssueSnapshot {
  readonly repository: string
  readonly number: number
  readonly state: DependencyIssueState
  readonly stateReason: DependencyIssueStateReason
  readonly body: string
}

export interface ObservationReadOptions {
  readonly signal?: AbortSignal
  /** Bypass the current scheduler observation window for a live re-read. */
  readonly fresh?: boolean
}

export interface DependencySource {
  getDependencyIssue(repository: string, issueNumber: number, signal?: AbortSignal): Promise<DependencyIssueSnapshot>
  listLinkedPullRequests(repository: string, issueNumber: number, signal?: AbortSignal): Promise<readonly LinkedPullRequest[]>
  getPullRequest(repository: string, pullRequestNumber: number, options?: ObservationReadOptions): Promise<PullRequestInfo | undefined>
}

export interface WorkSource extends DependencySource {
  readonly repository: string
  remoteStatus?(): Promise<RemoteSourceStatus>
  refreshRemoteSnapshots?(): void
  /** Start a scheduler tick observation window; identical reads are shared until it ends. */
  beginObservation?(): void
  endObservation?(): void
  validate(signal?: AbortSignal): Promise<SourceValidation>
  ensureLabels(labels: readonly string[], signal?: AbortSignal): Promise<void>
  listReady(input: { triggerLabels: readonly string[]; enqueueUsers: readonly string[]; signal?: AbortSignal }): Promise<ReadyListing>
  authorizeAdmission(
    summary: IssueSummary,
    policy: { triggerLabels: readonly string[]; enqueueUsers: readonly string[] },
    signal?: AbortSignal,
  ): Promise<AdmissionAuthorization>
  loadContext(summary: IssueSummary, signal?: AbortSignal): Promise<IssueContext>
  getIssueState(
    task: { repository: string; issueNumber: number; issueURL: string },
    options?: { fresh?: boolean },
  ): Promise<IssueState>
  readDecisions(
    target: ConversationTarget & { since?: number },
    purpose?: DecisionReadPurpose,
    signal?: AbortSignal,
  ): Promise<readonly DecisionComment[]>
  getComment(repository: string, conversationNumber: number, commentID: number, signal?: AbortSignal): Promise<DecisionComment | undefined>
  applyLabels(
    input: { repository: string; issueNumber: number; add: readonly string[]; remove: readonly string[] },
    signal?: AbortSignal,
  ): Promise<void>
  upsertComment(
    input: ConversationTarget & {
      marker: string
      body: string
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

export interface PreservedIntegration {
  readonly baseSHA: string
  readonly candidateSHA: string
}

export interface WorkspaceProvider {
  prepare(input: {
    jobID: string
    issueNumber: number
    title: string
    baseBranch?: string
    plan?: WorkspacePlan
    onPlan?: (plan: WorkspacePlan) => Promise<void>
  }): Promise<Workspace>
  state(workspace: Workspace): Promise<WorkspaceState>
  initialize(workspace: Workspace, issueNumber: number, jobID: string): Promise<string | undefined>
  sameTree(firstSHA: string, secondSHA: string): Promise<boolean>
  candidateSHA?(workspace: Workspace): Promise<string | undefined>
  /**
   * Proves that HEAD is exactly a clean merge of the approved candidate and the
   * current target branch. No general history inspection.
   */
  verifyCleanBaseMerge?(workspace: Workspace, candidateSHA: string, baseBranch: string): Promise<PreservedIntegration | undefined>
  cleanup(workspace: Workspace): Promise<void>
}

export interface PublicationInput {
  readonly jobID: string
  readonly repository: string
  readonly issueNumber: number
  readonly title: string
  readonly issueURL: string
  readonly branch: string
  readonly baseSHA: string
  readonly baseBranch?: string
  readonly headSHA: string
  readonly workspace: Workspace
  readonly summary: string
  readonly evidence: readonly ExecutionEvidence[]
  readonly existingPullRequest?: { number: number; url: string; headSHA: string }
  readonly initialize?: true
  readonly promoteDraft?: true
  readonly refreshOnly?: true
}

export type PublicationIdentity = Pick<PublicationInput,
  "jobID" | "repository" | "branch" | "baseBranch" | "headSHA" | "existingPullRequest">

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
  merge(artifact: DeliveryArtifact, authorize: () => Promise<void>): Promise<void>
}

export interface Publisher {
  readonly enabled: boolean
  publish(input: PublicationInput): Promise<PublicationResult>
  setPullRequestOpen(input: PublicationIdentity, open: boolean): Promise<PublicationResult | undefined>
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
