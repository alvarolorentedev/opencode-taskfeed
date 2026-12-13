import { z } from "zod"

export const ExecutionModeSchema = z.object({
  type: z.enum(["agent", "workflow"]),
  name: z.string().min(1),
})
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>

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

export interface IssueContext {
  readonly repository: string
  readonly number: number
  readonly title: string
  readonly url: string
  readonly body: string
}

export interface IssueTask extends IssueContext {
  readonly enqueuedBy: string
  readonly enqueuedAt: number
}

export interface ExecutionTask {
  readonly number: number
  readonly title: string
}

export interface ExecutionObservation {
  readonly state: "running" | "waiting" | "completed" | "failed" | "cancelled" | "blocked"
  readonly sessionID?: string
  readonly rootSessionID?: string
  readonly runID?: string
  readonly runRevision?: number
  readonly summary?: string
  readonly inactive?: boolean
  readonly error?: { code: string; message: string; action?: string }
  readonly admitted?: boolean
  readonly pendingPermission?: { requestID: string; action: string; resources: readonly string[] }
}
