import { z } from "zod"

export const ExecutionModeSchema = z.object({
  type: z.enum(["agent", "workflow"]),
  name: z.string().min(1),
})
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>

const ContextDigest = z.string().regex(/^[0-9a-f]{64}$/u)
export const ExecutionContextSchema = z.object({
  configHash: ContextDigest,
  agents: z.record(z.string(), ContextDigest),
  plugins: z.record(z.string(), ContextDigest),
  workflowHash: z.string().min(1).max(256).optional(),
}).strict()
export type ExecutionContext = z.infer<typeof ExecutionContextSchema>

const SHA = z.string().regex(/^[0-9a-f]{40}$/u)

export const WorkspaceSchema = z.object({
  directory: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
  baseSHA: z.string().min(1),
  strategy: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
})
export type Workspace = z.infer<typeof WorkspaceSchema>

export const WorkspacePlanSchema = z.object({
  branch: z.string().min(1),
  name: z.string().min(1),
  baseBranch: z.string().min(1),
  baseSHA: SHA,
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

export const PublicationIssueSchema = z.enum(["secret_finding", "scanner_unavailable", "candidate_changed", "artifact_policy"])

export const ExecutionOutcomeSchema = z.object({
  status: z.string().min(1).max(64),
  node: z.string().min(1).max(128).optional(),
  outcome: z.string().min(1).max(64).optional(),
  reason: z.string().min(1).max(8_000),
  at: z.number().int().nonnegative(),
}).strict()
export type ExecutionOutcome = z.infer<typeof ExecutionOutcomeSchema>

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
  readonly labels?: readonly string[]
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

export interface ExecutionEvidence {
  readonly kind: "file" | "command" | "url" | "note" | "commit"
  readonly value: string
}

export interface ExecutionObservation {
  readonly state: "running" | "waiting" | "completed" | "failed" | "cancelled" | "blocked"
  readonly sessionID?: string
  readonly rootSessionID?: string
  readonly runID?: string
  readonly runRevision?: number
  readonly summary?: string
  readonly noChanges?: boolean
  readonly evidence?: readonly ExecutionEvidence[]
  readonly executionOutcome?: Omit<ExecutionOutcome, "at">
  readonly inactive?: boolean
  readonly error?: { code: string; message: string; action?: string }
  readonly admitted?: boolean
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
