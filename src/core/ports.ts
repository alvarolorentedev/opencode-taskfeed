import type {
  ExecutionMode,
  ExecutionObservation,
  ExecutionTask,
  Workspace,
  WorkspacePlan,
} from "./types.js"
import type { Artifact, CompletionReceipt, Feedback, Intake, Job } from "./job.js"

export interface JobClaim {
  readonly jobId: string
  readonly token: string
  readonly expires: number
}

export class ActionError extends Error {
  constructor(message: string, readonly retryable = false, readonly retryAt?: number) { super(message) }
}

/** A save or verification observed a newer revision/ownership; this is not an operation failure. */
export class SupersededClaimError extends Error {
  constructor(message = "Taskfeed claim was superseded") {
    super(message)
    this.name = "SupersededClaimError"
  }
}

export class AdmissionRejected extends ActionError {}

export interface Delivery {
  publish(job: Job, verify: () => Promise<void>): Promise<Artifact>
  feedback(job: Job): Promise<Feedback | undefined>
  authorizeFeedback(job: Job): Promise<boolean>
  completion(job: Job): Promise<CompletionReceipt | undefined>
  authorizeCompletion(job: Job, receipt: CompletionReceipt): Promise<boolean>
  merge(job: Job, sha: string, verify: () => Promise<void>): Promise<MergeResult>
  openReviewWindow(job: Job): Promise<number>
  notifyReview(job: Job, marker: string, outcome: string): Promise<number>
  findReviewNotice(job: Job, marker: string): Promise<number | undefined>
}

export type MergeResult =
  | { kind: "merged"; sha?: string }
  | { kind: "conflict"; message: string }
  | { kind: "rejected"; message: string; stale?: boolean }
  | { kind: "deferred"; message: string; retryAt?: number }
  | { kind: "uncertain"; message: string; retryAt?: number }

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
  /** Harness-independent native identity: OpenCode session ID or Flowgraph run ID. */
  readonly nativeID?: string
  readonly runRevision?: number
  readonly promptMessageID?: string
  readonly rootSessionID?: string
}

export type ExecutionRecovery =
  | { readonly kind: "found"; readonly handle: ExecutionHandle }
  /** The provider proved that no execution exists for the exact request. */
  | { readonly kind: "not_admitted"; readonly message?: string }
  | { readonly kind: "unknown"; readonly message: string; readonly handle?: ExecutionHandle }

export interface ExecutionInspectionInput {
  readonly jobID: string
  readonly attempt?: number
  readonly executionID?: string
  readonly nativeID?: string
  readonly rootSessionID?: string
  readonly sessionID?: string
  readonly runID?: string
  readonly workspaceDirectory?: string
}

export type OrphanAssessment =
  | { readonly kind: "inactive"; readonly message: string; readonly evidence: string }
  | { readonly kind: "attestation_required"; readonly message: string; readonly evidence: string }
  | { readonly kind: "refused_active"; readonly message: string; readonly evidence?: string }
  | { readonly kind: "refused_unavailable"; readonly message: string }

export interface Executor {
  readonly mode: ExecutionMode["type"]
  /** Creates and admits an execution. Returns only after admission. */
  start(input: {
    jobID: string
    task: ExecutionTask
    workspace: Workspace
    execution: ExecutionMode
    prompt: string
    attempt: number
    requestID: string
    executionID?: string
    saveHandle?: (handle: ExecutionHandle) => void
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle>
  inspect(input: ExecutionInspectionInput & { promptMessageID?: string }): Promise<ExecutionObservation>
  cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean; observation?: ExecutionObservation }>
  recover(input: {
    jobID: string
    workspace: Workspace
    attempt: number
    requestID: string
    executionID?: string
    workflowID?: string
    objective?: string
    /** True when a prior provider handle or admission receipt was observed. */
    hadHandle?: boolean
    handle?: ExecutionHandle
  }): Promise<ExecutionRecovery>
  assessOrphan?(input: ExecutionInspectionInput & { requestID: string; promptMessageID?: string }): Promise<OrphanAssessment>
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

export interface WorkspaceState {
  readonly exists: boolean
  readonly clean: boolean
  readonly headSHA?: string
  readonly dirtyFiles: readonly string[]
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
  sameTree(firstSHA: string, secondSHA: string): Promise<boolean>
  cleanup(workspace: Workspace): Promise<void>
}
