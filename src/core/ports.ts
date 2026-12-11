import type {
  ExecutionContext,
  ExecutionEvidence,
  ExecutionMode,
  ExecutionObservation,
  IssueTask,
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
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle>
  inspect(input: ExecutionInspectionInput & { promptMessageID?: string }): Promise<ExecutionObservation>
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
    baseBranch?: string
    plan?: WorkspacePlan
    onPlan?: (plan: WorkspacePlan) => Promise<void>
  }): Promise<Workspace>
  state(workspace: Workspace): Promise<WorkspaceState>
  sameTree(firstSHA: string, secondSHA: string): Promise<boolean>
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
  readonly refreshOnly?: true
}

export type PublicationIdentity = Pick<PublicationInput,
  "jobID" | "repository" | "branch" | "baseBranch" | "headSHA" | "existingPullRequest">
