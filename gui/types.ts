export type JobStatus =
  | "discovered"
  | "queued"
  | "starting"
  | "running"
  | "awaiting_approval"
  | "publishing"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"

export type JobPriority = "high" | "normal" | "low"
export type ExecutionMode = { readonly type: "agent" | "workflow"; readonly name: string }

export interface Publication {
  readonly status: "disabled" | "pending" | "published" | "failed" | "local_only"
  readonly mergeCommitSHA?: string
}

export interface Waiting {
  readonly scope: "execution" | "delivery"
  readonly code: string
  readonly message: string
  readonly since: number
}

export interface CapacityRef {
  readonly token: string
  readonly generation: number
  readonly state: "active" | "ambiguous"
}

export interface Blocker {
  readonly code: string
  readonly message: string
  readonly at: number
  readonly action?: string
}

export interface JobTask {
  readonly source: "github"
  readonly repository: string
  readonly issueNumber: number
  readonly issueURL: string
  readonly title: string
}

export interface JobView {
  readonly phase?: "queued" | "executing" | "publishing" | "review" | "done"
  readonly outcome?: "merged" | "local" | "no_change" | "failed" | "cancelled" | "closed" | "external_change"
  readonly summary?: string
  readonly jobID: string
  readonly task: JobTask
  readonly status: JobStatus
  readonly priority: JobPriority
  readonly revision: number
  readonly attempts: number
  readonly remainingAttempts?: number
  readonly execution: ExecutionMode
  readonly branch: string | null
  readonly commitSHA: string | null
  readonly pullRequestURL: string | null
  readonly pullRequestNumber: number | null
  readonly publication: Publication | null
  readonly sessionID: string | null
  readonly runID: string | null
  readonly workspaceDirectory: string | null
  readonly capacity: CapacityRef | null
  readonly waiting?: Waiting | null
  readonly blocker: Blocker | null
  readonly queueReason: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly startedAt: number | null
  readonly completedAt: number | null
  readonly lastError: string | null
  readonly canRecoverOrphan?: boolean
  readonly canDelete?: boolean
}

export interface MaintenanceFinding {
  readonly title: string
  readonly detail: string
}

export interface MaintenanceReport {
  findings: MaintenanceFinding[]
}

export interface RemoteResourceStatus {
  readonly limit?: number
  readonly remaining?: number
  readonly used?: number
  readonly resetAt?: number
  readonly cooldownUntil?: number
  readonly cooldownReason?: "rate_limit" | "transient"
  readonly knownRequests: number
  readonly deferredOperations: number
}

export interface RemoteSourceStatus {
  readonly available: boolean
  readonly retryAt?: number
  readonly reason?: "rate_limit" | "transient"
  readonly diagnostics: {
    readonly host: string
    readonly resources: Readonly<Record<string, RemoteResourceStatus>>
    readonly repositories: Readonly<Record<string, Readonly<Record<string, { readonly knownRequests: number }>>>>
    recentFailures: {
      readonly at: number
      readonly resource: string
      readonly retryAt: number
      readonly kind: "rate_limit" | "transient"
    }[]
  }
}

export interface SchedulerView {
  readonly enabled: boolean
  readonly paused: boolean
  readonly leader: boolean
  readonly ready: boolean
  readonly concurrency: number
  readonly running: number
  readonly globalUsed: number
  readonly globalLimit: number
  readonly globalAmbiguous: number
  readonly capacityAvailable: boolean
  readonly pollIntervalSeconds: number
  readonly lastPollAt: number | null
  readonly lastSuccessfulPollAt: number | null
  readonly lastError: string | null
  readonly remote?: RemoteSourceStatus
}

export interface TaskfeedSnapshot {
  readonly stateVersion?: 2
  readonly plugin: { readonly name: string; readonly version: string }
  readonly project: { readonly id: string; readonly canonical: string; readonly directory: string }
  readonly config: {
    readonly status: "valid" | "missing" | "invalid"
    readonly path: string
    readonly repository: string | null
    readonly execution: ExecutionMode | null
    readonly error: string | null
  }
  readonly scheduler: SchedulerView
  jobs: JobView[]
}

export interface TaskfeedOperation {
  readonly outcome: "pending" | "succeeded" | "refused" | "failed"
  readonly message: string | null
  readonly snapshot: TaskfeedSnapshot
}

export interface OrphanAssessmentView {
  readonly jobID: string
  readonly revision: number
  readonly outcome: "inactive" | "attestation_required" | "refused_active" | "refused_unavailable" | "ineligible"
  readonly message: string
  readonly evidence?: string
  readonly warning?: string
}

export interface ProjectRef {
  readonly id: string
  readonly canonical: string
}

export interface ProjectInspection {
  readonly project: ProjectRef
  readonly config: "valid" | "missing" | "invalid" | "unknown"
  readonly repository: string | null
  readonly automation: { readonly enabled: boolean; readonly paused: boolean } | null
  readonly shouldActivate: boolean
  readonly issue: "checkout_unavailable" | "stale_project" | "moved_project" | "invalid_config" | "state_unavailable" | null
}

export interface ProjectJob {
  readonly project: ProjectRef
  readonly jobID: string
  readonly revision?: number
  readonly canRecoverOrphan?: boolean
  readonly canDelete?: boolean
  readonly status: JobStatus
  readonly priority: JobPriority
  readonly execution: ExecutionMode
  readonly attempts: number
  readonly remainingAttempts?: number
  readonly sessionID: string | null
  readonly runID: string | null
  readonly workspaceDirectory: string | null
  readonly pullRequestURL: string | null
  readonly pullRequestNumber: number | null
  readonly blocker: string | null
  readonly lastError: string | null
  readonly queueReason: string | null
  readonly updatedAt: number
  readonly task: {
    readonly repository: string
    readonly issueNumber: number
    readonly issueURL: string
    readonly title: string
  }
}

export interface ProjectOverview {
  readonly project: ProjectRef
  readonly config: TaskfeedSnapshot["config"]
  readonly scheduler: SchedulerView
  readonly counts: Readonly<Record<JobStatus, number>>
  jobs: ProjectJob[]
}

export interface GlobalCapacity {
  readonly limit: number
  readonly used: number
  readonly ambiguous: number
}

export interface ProjectCatalogEntry {
  readonly project: ProjectRef
  readonly name: string
  readonly archived: boolean
  readonly availability: "available" | "unavailable"
  readonly issue: "checkout_unavailable" | "stale_project" | "moved_project" | "invalid_config" | "state_unavailable" | null
  readonly inspection: ProjectInspection | null
  readonly active: boolean
}
