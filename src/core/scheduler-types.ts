import type { Intake, Job, CommandReceipt } from "./job.js"
import type { PullObservation } from "./review.js"
import type { JobClaim } from "./ports.js"
import type { ExecutionScope } from "./ownership.js"

export type ExecutionStatus =
  | { kind: "unknown" | "active" | "waiting"; message?: string; handle?: Job["handle"]; deadlinePassed?: boolean }
  | { kind: "not_admitted"; message?: string }
  | { kind: "success"; summary?: string; handle?: Job["handle"] }
  | { kind: "failure" | "cancelled"; message?: string; retryable?: boolean }
export interface Observation {
  ready: readonly Intake[]
  issues: ReadonlyMap<string, "open" | "closed">
  pulls: ReadonlyMap<string, PullObservation>
  waiting: ReadonlyMap<string, string>
  controls: readonly { jobID: string; action: "cancel" | "retry"; id: string; receipt?: CommandReceipt }[]
  acknowledgeCommand?: (id: string) => void
  rejections?: readonly { jobID: string; id: string; message: string; renewReview?: boolean;
    receipt?: NonNullable<Job["commandReceipts"]>[number] }[]
}

export interface TaskSource {
  observe(jobs: readonly Job[], discover: boolean): Promise<Observation>
  authorize(intake: Intake): Promise<Intake>
  authorizeStart(job: Job): Promise<boolean>
  authorizeControl?(job: Job, action: "retry" | "cancel", receipt: CommandReceipt): Promise<boolean>
  requirements(job: Job): Promise<string>
}

export interface WorkspacePort {
  prepare(job: Job, savePlan: (plan: NonNullable<Job["plan"]>) => void): Promise<NonNullable<Job["workspace"]>>
  syncRevision?(job: Job): Promise<void>
  prepareConflict?(job: Job, saveTarget: (targetSHA: string) => void): Promise<void>
  validateConflict?(job: Job, candidate: string): Promise<void>
  canReplaceConflict?(job: Job): Promise<boolean>
  candidate(job: Job): Promise<{ sha: string; unchanged: boolean; dirty: boolean }>
}

export interface ExecutionProvider {
  requestID(job: Job, attempt?: number): string
  /** Returns false when this runtime must not observe, control or start this job's execution. */
  accepts?(job: Job): { ok: true } | { ok: false; message: string; kind?: "unknown" | "blocked" }
  /** Read-only host capability check; must not create a session, worktree or provider side effect. */
  preflight?(job: Job): Promise<{ ok: true } | { ok: false; message: string }>
  admit(job: Job, verify: () => Promise<void>, saveHandle: (handle: NonNullable<Job["handle"]>) => void): Promise<NonNullable<Job["handle"]>>
  observe(job: Job): Promise<ExecutionStatus>
  cancel(job: Job, verify: () => Promise<void>): Promise<void>
}

export interface SchedulerStore {
  jobs(): readonly Job[]
  get(id: string): Job | undefined
  seen(key: string): boolean
  available(projectLimit: number): number
  insert(job: Job): boolean
  save(before: Job, after: Job, limit?: number, claim?: JobClaim): boolean
  assertCurrent(job: Job, claim?: JobClaim): void
  ownsLeader?(): boolean
  heartbeatRuntime?(harness: string, instance?: string): void
  claimJob?(jobId: string, expectedRevision: number, options?: {
    ttlMs?: number; slot?: boolean; projectLimit?: number
  }): JobClaim | undefined
  renewClaim?(claim: JobClaim, ttlMs?: number): boolean
  releaseClaim?(claim: JobClaim): void
  writeSharedObservation?(body: string): boolean
  readSharedObservation?(): string | undefined
}

export interface SchedulePolicy {
  enabled: boolean
  concurrency: number
  publication: boolean
  deliveryMode: "manual" | "automatic"
  selection: Job["selection"]
  conflictAgent?: string
  attempts: number
  pollMs: number
}

export type { ExecutionScope, JobClaim }
