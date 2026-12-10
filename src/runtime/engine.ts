import { ExecutionAdmissionError, PreAdmissionError, WorkspacePreparationError } from "../core/ports.js"
import { GitHubError } from "../sources/github/client.js"
import type {
  CapacityPort,
  ExecutionHandle,
  ExecutionInspectionInput,
  ExecutionRecovery,
  LeaderPort,
  Publisher,
  WorkSource,
  WorkspaceProvider,
} from "../core/ports.js"
import type {
  CapacityRef,
  ControlOutcome,
  ControlRequest,
  DecisionComment,
  DependencyState,
  ExecutionEvidence,
  ExecutionObservation,
  ExecutionRef,
  ExternalOutcome,
  DeliveryPolicy,
  Gate,
  Integration,
  IssueSummary,
  IssueTask,
  Job,
  JobRemoval,
  JobStatus,
  JobView,
  LinkedPullRequest,
  MaintenanceReport,
  PublicationResult,
  RemoteSourceStatus,
  ResetReport,
  Settings,
  Workspace,
} from "../core/types.js"
import { JobStatusSchema } from "../core/types.js"
import type { TaskfeedSnapshot } from "../core/types.js"
import type { ConfigState } from "../config/load.js"
import type { LoadedConfig } from "../config/load.js"
import type { ProjectStore } from "../storage/jobs.js"
import type { CapacitySnapshot } from "../storage/capacity.js"
import type { Logger } from "../util/logger.js"
import type { ReadyBackends, BackendsProvider } from "./backends.js"
import { errorMessage, PROVIDER_TIMEOUT_MS, withTimeout } from "./provider-utils.js"
import { verifyJobInactive as verifyRemovalInactive, type RemovalVerification } from "./job-removal.js"
import { processJobControls, Refusal } from "./job-controls.js"
import { GitHubJobControls } from "./github-job-controls.js"
import { buildMaintenanceReport, buildResetPreflight } from "./maintenance.js"
import { currentArtifact, jobConversation, matchesReviewPull, publicationIdentity, publicationInput, verifyConversation } from "./review-artifacts.js"
import { createJob, isTerminal, labelPlan, taskKeyFor, toJobView, transition } from "../core/state.js"
import { compareByPriority, parsePriority, priorityConflictWarning } from "../core/priority.js"
import { DecisionError, parseApprovalComment, validateDecision } from "../core/approval.js"
import {
  blockerComment,
  blockerDetails,
  gateComment,
  gateMarker,
  resultComment,
  resultMarker,
} from "../core/comments.js"
import { approvalPrompt, integrationPrompt, taskPrompt } from "../core/prompt.js"
import { dependencyEvidenceFresh, dependencyQueueReason, evaluateDependencies } from "./dependencies.js"
import { queueReasons } from "./queue-reasons.js"
import { PLUGIN_VERSION } from "../version.js"
import { redact } from "../util/redact.js"
import { stableHash, uuid } from "../util/ids.js"

const DEFAULT_DECISION_POLL_MS = 60_000
const PASSIVE_PAUSE_OBSERVATION_MS = 60_000
const RESUME_ACCEPTANCE_GRACE_MS = 60_000
const ACTIVE = new Set<JobStatus>(["starting", "running", "blocked"])
const DISPATCH_TIMEOUT_MS = 120_000
const CANCEL_RETRY_MS = 60_000
const MAX_CANCEL_ATTEMPTS = 3
const CONTROL_OUTCOME_TTL_MS = 15 * 60_000
const MAX_WORKSPACE_PREPARATION_FAILURES = 4


export interface EngineOptions {
  readonly projectID: string
  readonly canonicalDirectory: string
  readonly projectKey: string
  readonly store: ProjectStore
  readonly capacity: CapacityPort
  readonly leader: LeaderPort
  readonly provider: BackendsProvider
  readonly logger: Logger
  readonly canLead?: boolean
  readonly now?: () => number
  readonly newID?: () => string
  readonly decisionPollMs?: number
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}

function cancellationState(confirmed: boolean, attempts: number): "requested" | "confirmed" | "unverified" {
  return confirmed ? "confirmed" : attempts >= MAX_CANCEL_ATTEMPTS ? "unverified" : "requested"
}

function decisionRequestID(
  job: Pick<Job, "jobID" | "attempts" | "execution">,
  gateID: string,
  commentID: number,
): string {
  const identity = stableHash(`${gateID}:${commentID}`, 32)
  return job.execution.type === "workflow"
    ? `tf:${job.jobID}:${job.attempts}:decision:${identity}`
    : `msg_tf-${identity}`
}

export class TaskfeedEngine {
  private readonly options: EngineOptions
  private readonly now: () => number
  private readonly newID: () => string
  private configState?: ConfigState
  private backend?: ReadyBackends
  private nextPollAt = 0
  private lastPollAt: number | null = null
  private lastSuccessfulPollAt: number | null = null
  private lastMeaningfulActivityAt: number | null = null
  private pollFailures = 0
  private pollError: string | null = null
  private lastError: string | null = null
  private leaderActive = false
  private warnings: string[] = []
  private readonly githubControls: GitHubJobControls
  private readonly decisionPollAt = new Map<string, number>()
  private readonly approvalReadsThisTick = new Set<string>()
  private readonly externalPollAt = new Map<string, number>()
  private forceExternalOnce = false
  private readonly deliveryPollAt = new Map<string, number>()
  private readonly integrationCancelAt = new Map<string, number>()
  private readonly decisionPollMs: number
  private preparedHash: string | undefined
  private prepared = false
  private prepareRetryAt = 0
  private remoteRetryAt = 0
  private readonly closeRetry = new Map<string, { failures: number; retryAt: number }>()
  private readonly labelRetry = new Map<string, { failures: number; retryAt: number }>()
  private readonly blockerRetry = new Map<string, { failures: number; retryAt: number }>()
  private readonly resultRetry = new Map<string, { failures: number; retryAt: number }>()
  private readonly executionRetry = new Map<string, { failures: number; retryAt: number }>()
  private dispatchCapacityAvailable = false
  private tickPromise: Promise<void> | undefined
  private exclusiveTail: Promise<void> = Promise.resolve()

  constructor(options: EngineOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.newID = options.newID ?? (() => uuid())
    this.decisionPollMs = options.decisionPollMs ?? DEFAULT_DECISION_POLL_MS
    this.githubControls = new GitHubJobControls({
      store: options.store,
      now: this.now,
      decisionPollMs: this.decisionPollMs,
      isLeader: () => options.leader.isLeader(),
      requireLeader: (action) => this.requireLeader(action),
      actions: this.controlActions(),
      postcondition: (control) => this.controlPostcondition(control),
      isolateJob: (job, work) => this.isolateJob(job, work),
      warn: (message) => this.addWarning(message),
    })
  }

  /** Status-only comparison. Every genuine state transition extends the
   *  recent-activity window exactly once; unchanged states and timestamp
   *  updates never do. Terminal, blocked and paused statuses still never
   *  count as active work. */
  private hasMeaningfulTransition(
    previous: readonly { jobID: string; status: JobStatus }[],
    current: readonly { jobID: string; status: JobStatus }[],
  ): boolean {
    const previousMap = new Map(previous.map((job) => [job.jobID, job.status]))
    for (const job of current) {
      const previousStatus = previousMap.get(job.jobID)
      if (previousStatus === undefined) return true
      if (previousStatus !== job.status) return true
    }
    return false
  }

  private computePollIntervalMs(maxSeconds: number): number {
    return maxSeconds * 1_000
  }

  private remoteAvailable(): boolean {
    return this.now() >= this.remoteRetryAt
  }

  private async refreshRemoteStatus(backend: ReadyBackends): Promise<void> {
    const status = await backend.source.remoteStatus?.().catch(() => undefined)
    if (status?.available) this.remoteRetryAt = 0
    else if (status?.retryAt !== undefined) this.remoteRetryAt = Math.max(this.remoteRetryAt, status.retryAt)
  }

  private rememberRemoteDeferral(error: unknown): void {
    if (error instanceof GitHubError && error.retryable && error.retryAt !== undefined) {
      this.remoteRetryAt = Math.max(this.remoteRetryAt, error.retryAt)
    }
  }

  private retryAllowed(retries: Map<string, { failures: number; retryAt: number }>, key: string): boolean {
    return (retries.get(key)?.retryAt ?? 0) <= this.now()
  }

  private recordRetry(retries: Map<string, { failures: number; retryAt: number }>, key: string, error: unknown): number {
    const failures = Math.min((retries.get(key)?.failures ?? 0) + 1, 16)
    const fallback = this.now() + Math.min(300_000, 5_000 * 2 ** (failures - 1)) +
      Number.parseInt(stableHash(`${key}:${failures}`, 6), 16) % 1_000
    const retryAt = error instanceof GitHubError && error.retryAt !== undefined && error.retryAt > this.now()
      ? error.retryAt
      : fallback
    retries.set(key, { failures, retryAt })
    this.rememberRemoteDeferral(error)
    return retryAt
  }

  private assertRemoteAvailable(): void {
    if (!this.remoteAvailable()) {
      throw new GitHubError(`GitHub operations are deferred until ${new Date(this.remoteRetryAt).toISOString()}`, "rate_limit", true, this.remoteRetryAt)
    }
  }

  async tick(): Promise<void> {
    if (this.options.canLead === false) return
    if (this.tickPromise) return await this.tickPromise
    this.tickPromise = this.exclusive(() => this.runTick()).finally(() => {
      this.tickPromise = undefined
    })
    return await this.tickPromise
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.exclusiveTail
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    this.exclusiveTail = previous.then(
      () => current,
      () => current,
    )
    await previous.catch(() => undefined)
    try {
      return await work()
    } finally {
      release()
    }
  }

  private async runTick(forceDependencyRefresh = false): Promise<void> {
    this.approvalReadsThisTick.clear()
    try {
      this.leaderActive = await this.options.leader.isLeader()
      if (!this.leaderActive) return
      const loaded = await this.options.provider.get()
      this.configState = loaded.configState
      if (loaded.kind !== "ready") {
        this.backend = undefined
        this.lastError = loaded.error ?? (loaded.configState.status === "invalid" ? loaded.configState.error : null)
        return
      }
      this.backend = loaded.backends
      loaded.backends.source.beginObservation?.()
      await this.refreshRemoteStatus(loaded.backends)
      if (this.prepared) this.lastError = null
      const settings = await this.options.store.settings()
      const config = loaded.backends.config.config
      const enabled = settings.enabledOverride ?? config.scheduler.enabled
      const now = this.now()
      const controls = await this.options.store.controls()
      if (this.remoteAvailable() && (enabled || controls.some((control) => control.status === "pending"))) await this.prepare(loaded.backends)
      const preProcessJobs = await this.options.store.list()
      if (!this.prepared && !enabled &&
          preProcessJobs.some((job) => !isTerminal(job.status) && (job.executionRef || job.pendingDecision))) {
        if (this.remoteAvailable()) await this.prepare(loaded.backends)
      }
      await this.processControls()
      await this.reconcileRemovals()
      let jobs = await this.options.store.list()
      const initialJobStates = jobs.map((job) => ({ jobID: job.jobID, status: job.status }))
      if (this.hasMeaningfulTransition(preProcessJobs.map((job) => ({ jobID: job.jobID, status: job.status })), initialJobStates)) {
        this.lastMeaningfulActivityAt = now
      }
      const pendingRemoval = new Set((await this.options.store.removals()).map((removal) => removal.jobID))
      await this.reconcileCapacity(jobs, pendingRemoval)
      for (const job of jobs) {
        if (pendingRemoval.has(job.jobID)) continue
        await this.isolateJob(job, async () => {
          if (job.task.repository !== loaded.backends.config.repository) {
            this.addWarning(`Issue #${job.task.issueNumber} belongs to ${job.task.repository}; restore its repository configuration to reconcile it.`)
            return
          }
          if (isTerminal(job.status)) {
            await this.releaseCapacity(job)
            await this.closeJobPullRequest(job, loaded.backends)
            return
          }
          if (job.status === "awaiting_approval" || job.status === "integrating" ||
              job.integration?.status === "admitting" || job.integration?.status === "running") {
            await this.reconcileDelivery(job, loaded.backends, enabled && !settings.paused)
            return
          }
          if (job.completion && !job.pendingDecision) {
            const releasePending = job.blocker?.code === "capacity_release_unconfirmed"
            const ready = job.completion.retryAt !== undefined ? job.completion.retryAt <= now : job.status !== "blocked" || releasePending
            if (job.capacity || ready) {
              await this.handleSuccessfulCompletion(job, { state: "completed", ...job.completion }, loaded.backends)
              return
            }
          }
          const externalDue = this.remoteAvailable() &&
            (this.forceExternalOnce || this.needsExternalReconciliation(job)) &&
            now >= (this.externalPollAt.get(job.jobID) ?? 0)
          if (externalDue) {
            const interval = job.pendingDecision
              ? Math.min(60_000, config.scheduler.poll_interval_seconds * 1_000)
              : config.scheduler.poll_interval_seconds * 1_000
            this.externalPollAt.set(job.jobID, now + interval)
            let external = false
            await this.isolateJob(job, async () => {
              try {
                external = await this.reconcileExternalState(job, loaded.backends)
              } catch (error) {
                this.rememberRemoteDeferral(error)
                throw error
              }
            })
            if (external) return
          }
          if (job.pendingDecision && job.status !== "failed") {
            await this.resumePendingDecision(job, loaded.backends)
          } else if (!job.completion && ACTIVE.has(job.status) && (job.status !== "blocked" || job.capacity || job.blocker?.code === "recovery")) {
            await this.reconcileActive(job, loaded.backends)
          } else if (job.status === "failed" && enabled && !settings.paused && this.remoteAvailable() &&
                     job.retryAt !== undefined && job.retryAt <= now && job.attempts < config.limits.max_attempts + job.extraAttemptsUsed &&
                     this.retryAllowed(this.executionRetry, job.jobID)) {
            try {
              await this.retry(job.jobID, false)
              this.executionRetry.delete(job.jobID)
            } catch (error) {
              this.recordRetry(this.executionRetry, job.jobID, error)
              throw error
            }
          }
        })
      }
      jobs = await this.options.store.list()
      if (this.hasMeaningfulTransition(initialJobStates, jobs)) this.lastMeaningfulActivityAt = now
      if (this.remoteAvailable()) {
        for (const job of jobs) {
          if (pendingRemoval.has(job.jobID)) continue
          if (job.task.repository !== loaded.backends.config.repository) continue
          await this.isolateJob(job, () => this.githubControls.discoverRemoteComments(
            job,
            loaded.backends,
            config.scheduler.poll_interval_seconds * 1_000,
          ))
          await this.isolateJob(job, () => this.publishBlocker(job, loaded.backends))
          await this.isolateJob(job, () => this.publishResult(job, loaded.backends))
          try {
            await this.syncLabels(job, loaded.backends)
          } catch (error) {
            this.addWarning(`Label check failed for #${job.task.issueNumber}: ${errorMessage(error)}`)
          }
        }
      }
      if (enabled && !settings.paused && this.prepared) {
        const beforePollStates = jobs.map((job) => ({ jobID: job.jobID, status: job.status }))
        if (this.remoteAvailable() && now >= this.nextPollAt) await this.poll(loaded.backends, jobs)
        if (this.remoteAvailable()) await this.githubControls.processRemoteControls(loaded.backends)
        jobs = await this.options.store.list()
        if (this.hasMeaningfulTransition(beforePollStates, jobs)) this.lastMeaningfulActivityAt = now
        const beforeDispatchStates = jobs.map((job) => ({ jobID: job.jobID, status: job.status }))
        if (this.remoteAvailable()) await this.dispatchQueued(loaded.backends, jobs, pendingRemoval, forceDependencyRefresh)
        jobs = await this.options.store.list()
        if (this.hasMeaningfulTransition(beforeDispatchStates, jobs)) this.lastMeaningfulActivityAt = now
      } else {
        this.dispatchCapacityAvailable = false
      }
      jobs = await this.options.store.list()
      const beforeDecisionStates = jobs.map((job) => ({ jobID: job.jobID, status: job.status }))
      for (const job of jobs) {
        if (pendingRemoval.has(job.jobID)) continue
        if (this.remoteAvailable() && job.task.repository === loaded.backends.config.repository && job.status === "awaiting_approval" &&
            job.gate?.status === "open" && this.effectivePolicy(job, loaded.backends).approval === "human") {
          await this.isolateJob(job, async () => {
            if (await this.publishGate(job, loaded.backends)) return
            await this.pollDecisions(job, loaded.backends)
          })
        }
      }
      if ((!enabled || settings.paused || !this.prepared) && this.remoteAvailable()) await this.githubControls.processRemoteControls(loaded.backends)
      jobs = await this.options.store.list()
      if (this.hasMeaningfulTransition(beforeDecisionStates, jobs)) this.lastMeaningfulActivityAt = now
      await this.options.store.pruneControls(now - CONTROL_OUTCOME_TTL_MS).catch(() => undefined)
    } catch (error) {
      this.rememberRemoteDeferral(error)
      this.lastError = errorMessage(error)
      this.addWarning(`Tick failed: ${this.lastError}`)
      this.options.logger.error("scheduler tick failed", { error: this.lastError })
    } finally {
      this.forceExternalOnce = false
      this.backend?.source.endObservation?.()
    }
  }

  /** One failing job must never stop reconciliation, dispatch or polling of the rest. */
  private async isolateJob(job: Job, work: () => Promise<void>): Promise<void> {
    try {
      await work()
    } catch (error) {
      const message = errorMessage(error)
      this.addWarning(`Job #${job.task.issueNumber} reconciliation failed: ${message}`)
      this.options.logger.warn("job reconciliation failed", {
        jobID: job.jobID,
        error: message,
      })
    }
  }

  async snapshot(): Promise<TaskfeedSnapshot> {
    return await this.buildSnapshot(false)
  }

  async snapshotStrict(): Promise<TaskfeedSnapshot> {
    return await this.buildSnapshot(true)
  }

  private async buildSnapshot(strict: boolean): Promise<TaskfeedSnapshot> {
    if (!this.configState) {
      const loaded = strict ? await this.options.provider.get() : await this.options.provider.get().catch(() => undefined)
      if (loaded) {
        this.configState = loaded.configState
        if (loaded.kind === "ready") this.backend = loaded.backends
      }
    }
    const settings = strict
      ? await this.options.store.settings()
      : await this.options.store.settings().catch(() => ({
          enabledOverride: undefined,
          paused: false,
          updatedAt: 0,
          updatedBy: "unavailable",
        }))
    const jobs = strict ? await this.options.store.list() : await this.options.store.list().catch(() => [])
    const controls = strict ? await this.options.store.controls() : await this.options.store.controls().catch(() => [])
    const capacity = await this.options.capacity.snapshot().catch((error) => {
      if (strict) throw error
      return undefined
    })
    const config = this.backend?.config.config
    const configState = this.configState
    const capacityAvailable = capacity !== undefined
    const capacityView = capacity ?? { limit: this.backend?.config.config.scheduler.concurrency ?? 1, used: 0, ambiguous: 0, slots: [] }
    const running = jobs.filter((job) => job.capacity !== null && !isTerminal(job.status)).length
    const enabled = settings.enabledOverride ?? config?.scheduler.enabled ?? false
    const remote: RemoteSourceStatus | undefined = this.backend?.source.remoteStatus
      ? await this.backend.source.remoteStatus().catch(() => undefined)
      : undefined
    const queueReasonsByJob = queueReasons({
      projectKey: this.options.projectKey,
      jobs,
      slots: capacityView.slots,
      capacityAvailable,
      enabled,
      paused: settings.paused,
      leader: this.leaderActive,
      prepared: this.prepared,
      configStatus: configState?.status ?? "missing",
      configError:
        configState?.status === "invalid"
          ? configState.error
          : configState?.status === "missing"
            ? "No .taskfeed.yaml found"
            : this.lastError,
      maxAttempts: config?.limits.max_attempts ?? 1,
    })
    const controlViews = controls
      .slice(-20)
      .map((control) => ({
        id: control.id,
        action: control.action,
        jobID: control.jobID ?? null,
        status: control.status,
        message: control.message ?? null,
        at: control.at,
      }))
    return {
      plugin: { name: "taskfeed", version: PLUGIN_VERSION },
      project: {
        id: this.options.projectID,
        canonical: this.options.canonicalDirectory,
        directory: this.options.canonicalDirectory,
      },
      config: {
        status: configState?.status ?? "missing",
        path: configState?.path ?? "",
        repository: this.backend?.config.repository ?? null,
        execution: config?.execution ?? null,
        error:
          configState?.status === "invalid"
            ? configState.error
            : configState?.status === "missing"
              ? "No .taskfeed.yaml found"
              : this.lastError,
      },
      scheduler: {
        enabled,
        paused: settings.paused,
        leader: this.leaderActive,
        ready: this.prepared,
        concurrency: config?.scheduler.concurrency ?? 1,
        running,
        globalUsed: capacityView.used,
        globalLimit: Math.max(1, capacityView.limit),
        globalAmbiguous: capacityView.ambiguous,
        capacityAvailable,
        pollIntervalSeconds: config?.scheduler.poll_interval_seconds ?? 60,
        lastPollAt: this.lastPollAt,
        lastSuccessfulPollAt: this.lastSuccessfulPollAt,
        lastError: this.pollError ?? this.lastError,
        ...(remote === undefined ? {} : { remote }),
      },
      jobs: jobs.map((job) => toJobView(job, queueReasonsByJob.get(job.jobID) ?? null)),
      controls: controlViews,
      warnings: [...this.warnings].slice(-20),
    }
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.assertSchedulerOwner("change automation")
    await this.exclusive(async () => {
      await this.requireLeader("change automation")
      await this.options.store.updateSettings((settings) => ({ ...settings, enabledOverride: enabled }), "tui")
      this.nextPollAt = 0
    })
  }

  async setPaused(paused: boolean): Promise<void> {
    this.assertSchedulerOwner("pause automation")
    await this.exclusive(async () => {
      await this.requireLeader("pause automation")
      await this.options.store.updateSettings((settings) => ({ ...settings, paused }), "tui")
    })
  }

  async refresh(): Promise<void> {
    this.assertSchedulerOwner("refresh automation")
    this.backend?.source.refreshRemoteSnapshots?.()
    this.externalPollAt.clear()
    this.forceExternalOnce = true
    this.nextPollAt = 0
  }

  async refreshNow(): Promise<void> {
    this.assertSchedulerOwner("refresh automation")
    await this.exclusive(async () => {
      await this.requireLeader("refresh automation")
      this.nextPollAt = 0
      this.githubControls.refresh()
      this.externalPollAt.clear()
      this.forceExternalOnce = true
      this.backend?.source.refreshRemoteSnapshots?.()
      await this.runTick(true)
    })
  }

  async requestControl(input: {
    action: ControlRequest["action"]
    jobID?: string
    authorizeExtraAttempt?: boolean
    requestedBy: string
  }): Promise<ControlRequest> {
    this.assertSchedulerOwner(`request ${input.action}`)
    const request = await this.options.store.enqueueControl({
      id: `ctl_${this.newID()}`,
      action: input.action,
      ...(input.jobID === undefined ? {} : { jobID: input.jobID }),
      ...(input.authorizeExtraAttempt === undefined ? {} : { authorizeExtraAttempt: input.authorizeExtraAttempt }),
      at: this.now(),
      requestedBy: input.requestedBy,
      status: "pending",
    })
    if (await this.options.leader.isLeader()) void this.tick()
    return request
  }

  /** The durable outcome of a control request, not merely its acceptance. */
  async controlOutcome(id: string): Promise<{ outcome: ControlOutcome; message: string | null }> {
    const control = await this.options.store.control(id)
    return { outcome: control?.status ?? "pending", message: control?.message ?? null }
  }

  private async processControls(): Promise<void> {
    await processJobControls({
      store: this.options.store,
      isLeader: () => this.options.leader.isLeader(),
      canAttempt: (control) => this.retryAllowed(this.executionRetry, control.id),
      verify: (control) => this.controlPostcondition(control),
      actions: this.controlActions(),
      onFailure: (control, outcome, message) => {
        this.addWarning(`${control.action} request ${outcome}: ${message}`)
        this.options.logger.warn("control request failed", { action: control.action, jobID: control.jobID, error: message })
      },
      recordOutcome: async (control, outcome, message) => {
        try {
          await this.options.store.completeControl(control.id, outcome, message)
          this.executionRetry.delete(control.id)
        } catch (error) {
          this.recordRetry(this.executionRetry, control.id, error)
          this.addWarning(`Could not record ${control.action} outcome: ${errorMessage(error)}`)
        }
      },
    })
  }

  private controlActions() {
    return {
        dispatch: (jobID: string) => this.dispatch(jobID),
        cancel: (jobID: string) => this.cancel(jobID),
        retry: (jobID: string, authorizeExtraAttempt: boolean) => this.retry(jobID, authorizeExtraAttempt),
        recover: (jobID: string) => this.recover(jobID),
        cleanupWorkspace: (jobID: string) => this.cleanup(jobID),
        resumeJob: (jobID: string) => this.resumeJob(jobID),
    }
  }

  private async controlPostcondition(control: ControlRequest): Promise<string> {
    const job = control.jobID ? await this.options.store.get(control.jobID) : undefined
    if (!job) throw new Refusal("Taskfeed job not found")
    if (control.action === "cancel" && job.status !== "cancelled") {
      throw new Refusal(blockerDetails(job, job.executionRef !== null).join(" ") || "Cancellation has not been confirmed")
    }
    const detail = [
      `Issue #${job.task.issueNumber} is ${job.status} (attempt ${job.attempts})`,
      ...blockerDetails(job, job.executionRef !== null),
      job.externalOutcome?.message,
      job.gate?.status === "open" ? job.gate.pullRequestURL : undefined,
    ].filter(Boolean).join(". ")
    return redact(detail)
  }

  async dispatch(jobID: string): Promise<void> {
    this.assertSchedulerOwner("dispatch a job")
    const backend = this.backend
    if (!backend) throw new Error("Taskfeed configuration is not ready")
    await this.prepareManual(backend)
    const job = await this.options.store.get(jobID)
    if (!job) throw new Refusal("Taskfeed job not found")
    if (job.status !== "queued" && job.status !== "failed" && job.status !== "blocked") {
      throw new Refusal(`Job ${jobID} is not dispatchable from ${job.status}`)
    }
    const active = (await this.options.store.list()).filter(
      (item) => item.jobID !== job.jobID && item.capacity !== null && !isTerminal(item.status),
    )
    if (active.length >= backend.config.config.scheduler.concurrency) {
      throw new Refusal(
        `Project concurrency is ${backend.config.config.scheduler.concurrency} and is held by ${active
          .map((item) => `#${item.task.issueNumber} (${item.status})`)
          .join(", ")}`,
      )
    }
    if (!await this.hasDispatchCapacity(active.length, backend.config.config.scheduler.concurrency, jobID)) {
      throw new Refusal("The job remains queued for execution capacity")
    }
    if (job.status !== "queued") {
      await this.retry(jobID)
      if ((await this.options.store.get(jobID))?.status !== "queued") return
    }
    const updated = await this.refreshDependencies((await this.options.store.get(jobID))!, backend, true)
    if (updated.dependencies?.blockers.length) throw new Refusal(dependencyQueueReason(updated.dependencies))
    if (!(await this.dispatchOne(updated, backend))) {
      const current = await this.options.store.get(jobID)
      if (current?.dependencies?.blockers.length) throw new Refusal(dependencyQueueReason(current.dependencies))
      throw new Refusal(current?.blocker?.message ?? "The job remains queued for execution capacity")
    }
  }

  async cancel(jobID: string, external?: ExternalOutcome): Promise<void> {
    this.assertSchedulerOwner("cancel a job")
    let job = await this.options.store.get(jobID)
    if (!job) throw new Refusal("Taskfeed job not found")
    if (job.status === "cancelled") return
    if (job.status === "completed") throw new Refusal("The job is already completed")
    const backend = this.backend
    if (!backend) throw new Error("Taskfeed configuration is not ready")

    const executor = this.executorFor(backend, job)
    const knownInactive = !job.pendingDecision?.admission && !this.integrationActive(job) &&
      (job.completion || (!job.executionRef && (job.launch === "preparing" || (!job.capacity && job.launch !== "admitting"))))
    let reference: ExecutionRef | undefined
    if (!knownInactive) {
      const resolved = await this.resolveExecution(job, backend)
      if (resolved.kind === "unknown") {
        await this.blockAmbiguous(job, { code: "cancel_unproven", message: resolved.message, action: "Inspect the provider. Capacity remains reserved and the cancellation is not replayed." })
        return
      }
      if (resolved.kind === "found") reference = resolved.ref
    }
    if (!knownInactive && !reference && job.capacity && (job.status === "starting" || job.status === "running" || job.status === "blocked")) {
      await this.markAmbiguous(job)
      await this.options.store.mutate(job.jobID, (current) =>
        transition(current, "blocked", "Cancellation cannot be proven without an execution reference", this.now(), {
          ...(external ? { externalOutcome: external } : {}),
          capacity: current.capacity,
          blocker: {
            code: "cancel_unproven",
            message: "The job has no durable execution reference, so Taskfeed cannot prove cancellation",
            at: this.now(),
            action: "Restore the provider or inspect the worktree; capacity remains reserved.",
          },
        }),
      )
      return
    }
    let confirmed = true
    if (reference) {
      const existing = job.cancellation?.attempt === job.attempts ? job.cancellation : null
      // Do not repeat the same cancellation request inside the retry window.
      if (existing?.state === "requested" && this.now() - existing.lastAttemptAt < CANCEL_RETRY_MS) {
        confirmed = false
      } else {
        await this.requireLeader("cancel an execution")
        await this.options.store.mutate(jobID, (current) => ({
          ...current,
          cancellation: {
            kind: "developer", attempt: current.attempts, state: "requested",
            requestedAt: existing?.requestedAt ?? this.now(), lastAttemptAt: this.now(),
            cancelAttempts: existing?.cancelAttempts ?? 0,
            sessionID: reference.sessionID, runID: reference.runID,
          },
        }))
        let message = "the provider did not confirm cancellation"
        try {
          const result = await withTimeout(
            executor.cancel({
              jobID: job.jobID,
              attempt: job.launchAttempt ?? job.attempts,
              rootSessionID: reference.rootSessionID,
              sessionID: reference.sessionID,
              runID: reference.runID,
              workspaceDirectory: job.workspace?.directory,
            }),
            PROVIDER_TIMEOUT_MS,
            "Execution cancellation",
          )
          confirmed = result.confirmed
          if (confirmed) message = "cancellation confirmed by the provider"
        } catch (error) {
          message = `the cancellation request failed: ${errorMessage(error)}`
        }
        let observation: ExecutionObservation | undefined
        if (!confirmed) {
          observation = await withTimeout(
            executor.inspect({
              jobID: job.jobID,
              attempt: job.launchAttempt ?? job.attempts,
              rootSessionID: reference.rootSessionID,
              sessionID: reference.sessionID,
              runID: reference.runID,
              promptMessageID: reference.promptMessageID,
              workspaceDirectory: job.workspace?.directory,
            }),
            PROVIDER_TIMEOUT_MS,
            "Execution inspection",
          ).catch(() => undefined)
          if (observation && this.provesInactive(observation)) {
            confirmed = true
            message = "inactivity proven by inspection"
          }
        }
        const cancelAttempts = (existing?.cancelAttempts ?? 0) + 1
        const state = cancellationState(confirmed, cancelAttempts)
        await this.options.store.mutate(job.jobID, (current) => ({
          ...current,
          cancellation: {
            kind: "developer" as const,
            attempt: current.attempts,
            state,
            requestedAt: existing?.requestedAt ?? this.now(),
            lastAttemptAt: this.now(),
            cancelAttempts,
            ...(reference.sessionID === undefined ? {} : { sessionID: reference.sessionID }),
            ...(reference.runID === undefined ? {} : { runID: reference.runID }),
            message,
          },
          updatedAt: this.now(),
        }))
        if (!confirmed) {
          await this.markAmbiguous(job)
          await this.options.store.mutate(job.jobID, (current) => {
            const blocker = {
              code: "cancel_unconfirmed",
              message:
                state === "unverified"
                  ? "The execution provider did not confirm cancellation after repeated attempts and inactivity is not proven"
                  : "The execution provider did not confirm cancellation and inactivity is not proven",
              at: this.now(),
              action:
                "Inspect the provider session, then use recovery or deletion. Capacity remains reserved.",
            }
            const outcomePatch = external ? { externalOutcome: external } : {}
            if (current.status === "blocked") return { ...current, ...outcomePatch, blocker, capacity: current.capacity, updatedAt: this.now() }
            return transition(current, "blocked", blocker.message, this.now(), {
              ...outcomePatch,
              blocker,
              capacity: current.capacity,
            })
          })
          return
        }
      }
    }
    if (!confirmed) {
      await this.options.store.mutate(job.jobID, (current) => {
        const blocker = {
          code: "cancel_unconfirmed",
          message: "A cancellation request was already issued and is still being reconciled",
          at: this.now(),
          action: "Wait for Taskfeed to reconcile the request, or inspect the native session. Capacity remains reserved.",
        }
        const outcomePatch = external ? { externalOutcome: external } : {}
        if (current.status === "blocked") return { ...current, ...outcomePatch, blocker, capacity: current.capacity, updatedAt: this.now() }
        return transition(current, "blocked", blocker.message, this.now(), {
          ...outcomePatch,
          blocker,
          capacity: current.capacity,
        })
      })
      return
    }
    if (!(await this.releaseCapacity(job))) {
      await this.options.store.mutate(job.jobID, (current) =>
        transition(current, "blocked", "Cancellation could not release capacity", this.now(), {
          ...(external ? { externalOutcome: external } : {}),
          blocker: {
            code: "cancel_release_unconfirmed",
            message: "Taskfeed could not confirm release of the retained capacity slot",
            at: this.now(),
            action: "Inspect local capacity state and retry the cancellation.",
          },
          capacity: current.capacity,
        }),
      )
      return
    }
    await this.options.store.mutate(job.jobID, (current) =>
      transition(current, external?.kind === "merged" ? "completed" : "cancelled", external?.message ?? "Cancelled by developer", this.now(), {
        gate: current.gate ? { ...current.gate, status: "stale" } : null,
        ...(external ? { externalOutcome: external, lastError: undefined } : {}),
        ...(external?.kind === "merged" && current.gate && current.workspace ? {
          publication: {
            status: "published",
            branch: current.workspace.branch,
            pullRequestNumber: current.gate.pullRequestNumber,
            pullRequestURL: current.gate.pullRequestURL,
            headSHA: current.gate.remoteHeadSHA,
          },
        } : {}),
        ...(external?.kind !== "merged" ? this.requestPullClosure(current) : {}),
        pendingDecision: null,
        blocker: null,
        cancellation: null,
        capacity: null,
      }),
    )
    const cancelled = await this.options.store.get(jobID)
    if (cancelled) await this.closeJobPullRequest(cancelled, backend)
    await this.syncLabels(cancelled, backend)
  }

  async resumeJob(jobID: string): Promise<void> {
    let job = await this.options.store.get(jobID)
    if (!job) throw new Refusal("Taskfeed job not found")
    if (job.status === "starting" || job.status === "running" || (job.status === "blocked" && job.executionRef)) {
      await this.recover(jobID)
      job = (await this.options.store.get(jobID))!
      if (job.status === "completed" || job.status === "awaiting_approval" || job.status === "integrating" || job.externalOutcome) return
    }
    if (job.status === "awaiting_approval" || job.status === "integrating") {
      const backend = await this.requireBackend()
      const settings = await this.options.store.settings()
      await this.reconcileDelivery(job, backend, (settings.enabledOverride ?? backend.config.config.scheduler.enabled) && !settings.paused)
      return
    }
    await this.retry(jobID, false)
  }

  async retry(jobID: string, authorizeExtraAttempt = false, manual = true): Promise<void> {
    this.assertSchedulerOwner("retry a job")
    await this.requireLeader("retry a job")
    let job = await this.options.store.get(jobID)
    if (!job) throw new Refusal("Taskfeed job not found")
    const backend = this.backend
    if (!backend || job.task.repository !== backend.config.repository) throw new Refusal("Restore the configured repository to retry this job")
    if (manual && job.status === "awaiting_approval" && job.gate?.status === "open" && job.gate.noticeFailure) {
      if (await this.reconcileExternalState(job, backend)) return
      await this.publishGate(job, backend, true)
      const current = await this.options.store.get(jobID)
      if (current?.gate?.noticeFailure) throw new Refusal(current.gate.noticeFailure.error)
      return
    }
    if (job.status !== "failed" && job.status !== "blocked" && job.status !== "cancelled") {
      throw new Refusal(`Issue #${job.task.issueNumber} cannot be retried from ${job.status}`)
    }
    if (manual && job.status !== "cancelled" && await this.reconcileExternalState(job, backend)) return
    if (job.status === "cancelled" && (await backend.source.getIssueState(job.task, { fresh: true })).state !== "open") {
      throw new Refusal("Reopen the GitHub issue before retrying this job.")
    }
    if (job.status !== "cancelled" && !job.completion && (job.executionRef || job.capacity?.state === "ambiguous" || job.launch === "admitting")) {
      await this.recover(jobID)
      job = (await this.options.store.get(jobID))!
      if (job.status === "awaiting_approval" || job.status === "integrating" || job.status === "completed") return
    }
    if (job.completion && job.status !== "cancelled") {
      await this.handleSuccessfulCompletion(job, { state: "completed", ...job.completion }, backend)
      await this.requirePublicationOutcome(jobID)
      return
    }
    if (!(await this.releaseCapacity(job))) {
      throw new Refusal("Taskfeed cannot confirm release of the previous execution capacity")
    }
    if (job.workspace && !(await backend.workspace.state(job.workspace)).exists) {
      throw new Refusal("The assigned worktree is missing; restore it before retrying")
    }
    const limit = backend.config.config.limits.max_attempts
    const overLimit = job.attempts >= limit + job.extraAttemptsUsed
    if (overLimit && (!authorizeExtraAttempt || job.extraAttemptsUsed >= 1)) {
      throw new Refusal(job.extraAttemptsUsed >= 1
        ? "The one authorized extra attempt was already used. Increase limits.max_attempts to continue."
        : `Attempt limit ${limit} reached. Increase limits.max_attempts or authorize one extra attempt from the TUI.`)
    }
    await this.options.store.mutate(jobID, (current) => transition(current, "queued", "Retry queued in the assigned worktree", this.now(), {
      ...this.retireExecution(current),
      integration: undefined,
      waiting: undefined,
      dependencies: undefined,
      blocker: null,
      retryAt: undefined,
      lastError: undefined,
      ...(manual ? { preparationFailures: undefined } : {}),
      completedAt: undefined,
      completion: undefined,
      ...(current.pendingDecision === null ? {} : {
        reworkDecision: { ...current.pendingDecision, admission: undefined },
        gate: current.gate ? { ...current.gate, status: "changes_requested" } : null,
      }),
      recovery: current.workspace ? {
        reason: current.pendingDecision?.feedback ?? current.blocker?.message ?? current.recovery?.reason ?? `Previous execution was ${current.status}`,
      } : undefined,
      externalOutcome: undefined,
      ...(current.externalOutcome !== undefined ? { resultCommentID: undefined, resultCommentHash: undefined } : {}),
      ...(overLimit ? { extraAttemptsUsed: current.extraAttemptsUsed + 1 } : {}),
    }))
  }

  async adoptCandidate(jobID: string, expectedHeadSHA: string, candidateSHA: string): Promise<void> {
    await this.exclusive(async () => {
      this.assertSchedulerOwner("adopt a candidate")
      await this.requireLeader("adopt a candidate")
      const backend = await this.requireBackend()
      const job = await this.options.store.get(jobID)
      if (!/^[0-9a-f]{40}$/u.test(candidateSHA) || expectedHeadSHA === candidateSHA ||
          !job?.workspace || job.completion?.headSHA !== expectedHeadSHA ||
          job.task.repository !== backend.config.repository || !["awaiting_approval", "blocked", "failed"].includes(job.status) ||
          job.capacity || job.cancellation || job.pendingDecision || job.launch || this.integrationActive(job) ||
          await this.projectCapacitySlot(jobID)) {
        throw new Refusal("The job does not own the expected inactive candidate")
      }
      const state = await backend.workspace.state(job.workspace)
      if (!state.exists || state.headSHA !== candidateSHA || (state.trackedDirtyFiles ?? state.dirtyFiles).length) {
        throw new Refusal("The assigned worktree must be at the replacement commit with no tracked changes")
      }
      await this.requireLeader("adopt a candidate")
      await this.options.store.mutate(jobID, (current) => {
        if (current.revision !== job.revision || current.completion?.headSHA !== expectedHeadSHA ||
            current.capacity || current.pendingDecision || current.cancellation || current.launch || this.integrationActive(current)) {
          throw new Refusal("The job changed before its candidate could be adopted")
        }
        return transition(current, "blocked", "Replacement commit recorded for publication", this.now(), {
          candidateHistory: [...(current.candidateHistory ?? []), {
            at: this.now(), completion: current.completion, gate: current.gate, publication: current.publication,
          }],
          completion: { headSHA: candidateSHA, summary: "Maintainer adopted a replacement commit", evidence: [{ kind: "commit", value: candidateSHA }], retryAt: this.now() },
          gate: current.gate ? { ...current.gate, status: "stale" } : null,
          integration: undefined,
          blocker: null, lastError: undefined,
        })
      })
    })
  }

  private retireExecution(job: Job): Partial<Job> {
    return {
      capacity: null,
      cancellation: null,
      executionRef: null,
      launch: undefined, launchAttempt: undefined,
      executionHistory: job.executionRef ? [...job.executionHistory, job.executionRef].slice(-20) : job.executionHistory,
      pendingDecision: null,
      gate: job.gate?.status === "open" ? { ...job.gate, status: "stale" } : job.gate,
    }
  }

  /**
   * Archives outstanding execution state for a job that is already failed.
   * Repeated recovery never replays the terminal transition or rewrites the
   * recorded failure.
   */
  private retireFailedExecution(current: Job): Job {
    if (current.status !== "failed" || (!current.executionRef && !current.capacity && current.launch === undefined)) {
      return current
    }
    return {
      ...current,
      capacity: null,
      launch: undefined,
      launchAttempt: undefined,
      executionRef: null,
      executionHistory: current.executionRef
        ? [...current.executionHistory, current.executionRef].slice(-20)
        : current.executionHistory,
      updatedAt: this.now(),
    }
  }

  /**
   * Records a provider-confirmed pre-admission rejection. Recovering a job that
   * is already failed is idempotent: its original failure, history and retry
   * schedule are preserved and only outstanding admission state is retired.
   */
  private async settlePreAdmissionRejection(job: Job, backend: ReadyBackends): Promise<boolean> {
    if (!(await this.releaseCapacity(job))) return false
    await this.options.store.mutate(job.jobID, (current) => {
      if (current.status === "failed") return this.retireFailedExecution(current)
      return transition(current, "failed", "Recovered a confirmed pre-admission rejection", this.now(), {
        ...this.retireExecution(current),
        capacity: null,
        blocker: { code: "not_admitted", message: "The provider confirmed that the execution was never admitted", at: this.now(), action: "Retry when ready." },
        lastError: undefined,
        retryAt: this.now() + backend.config.config.limits.retry_backoff_seconds * 1_000,
      })
    })
    return true
  }

  private async requirePublicationOutcome(jobID: string): Promise<void> {
    const current = await this.options.store.get(jobID)
    if (current?.status === "awaiting_approval" || current?.status === "completed") return
    throw new Refusal([current?.blocker?.message, current?.blocker?.action].filter(Boolean).join(" ") || "Publication did not reach external review")
  }

  async recover(jobID: string): Promise<void> {
    this.assertSchedulerOwner("recover a job")
    await this.requireLeader("recover a job")
    let job = await this.options.store.get(jobID)
    if (!job) throw new Refusal("Taskfeed job not found")
    if (!["failed", "blocked", "starting", "running"].includes(job.status)) {
      throw new Refusal(`Issue #${job.task.issueNumber} cannot be recovered from ${job.status}`)
    }
    const backend = this.backend
    if (!backend) throw new Refusal("Taskfeed configuration is not ready")
    if (await this.reconcileExternalState(job, backend)) return
    if (job.completion) {
      await this.handleSuccessfulCompletion(job, { state: "completed", ...job.completion }, backend)
      await this.requirePublicationOutcome(jobID)
      return
    }
    if (job.pendingDecision?.admission) {
      await this.resumePendingDecision(job, backend)
      const remaining = await this.options.store.get(jobID)
      if (remaining?.status === "blocked" || remaining?.status === "failed") {
        throw new Refusal(remaining.blocker?.message ?? "Taskfeed could not reconcile the admitted review decision")
      }
      return
    }
    const resolved = await this.resolveExecution(job, backend)
    if (resolved.kind === "not_admitted") {
      if (!(await this.settlePreAdmissionRejection(job, backend))) throw new Refusal("Capacity release could not be confirmed")
      return
    }
    if (resolved.kind === "unknown") {
      await this.blockAmbiguous(job, { code: "admission_unknown", message: resolved.message, action: "Inspect the provider. Capacity remains reserved and no replacement execution will start." })
      return
    }
    job = (await this.options.store.get(jobID)) ?? job
    const executor = this.executorFor(backend, job)
    const observation = await withTimeout(executor.inspect({
      jobID: job.jobID,
      attempt: job.attempts,
      rootSessionID: resolved.ref.rootSessionID,
      sessionID: resolved.ref.sessionID,
      runID: resolved.ref.runID,
      promptMessageID: resolved.ref.promptMessageID,
      workspaceDirectory: job.workspace?.directory,
    }), PROVIDER_TIMEOUT_MS, "Execution inspection")
    await this.handleObservation(job, observation, backend)
  }

  private async resolveExecution(
    job: Job,
    backend: ReadyBackends,
  ): Promise<{ kind: "found"; ref: ExecutionRef } | { kind: "not_admitted"; evidence?: string } | { kind: "unknown"; message: string }> {
    if (job.executionRef) return { kind: "found", ref: job.executionRef }
    if (!job.launch && !job.capacity) return { kind: "not_admitted", evidence: "No execution admission was recorded" }
    if (!job.workspace) return { kind: "unknown", message: "The admitted execution has no recorded worktree" }
    const attempt = job.launchAttempt ?? Math.max(1, job.attempts)
    const recovery = await withTimeout(
      this.executorFor(backend, job).recover({
        jobID: job.jobID,
        workspace: job.workspace,
        attempt,
        requestID: this.requestID(job.jobID, attempt, "primary", job.execution.type),
      }),
      PROVIDER_TIMEOUT_MS,
      "Execution recovery",
    )
    if (recovery.kind === "not_admitted") return recovery
    if (recovery.kind === "unknown") return recovery
    await this.requireLeader("record provider acceptance")
    const ref: ExecutionRef = { mode: job.execution.type, ...recovery.handle, startedAt: job.startedAt ?? this.now(), lastObservedAt: this.now() }
    await this.options.store.mutate(job.jobID, (current) => ({
      ...current,
      launch: undefined,
      launchAttempt: undefined,
      attempts: Math.max(current.attempts, attempt),
      preparationFailures: undefined,
      executionRef: ref,
      updatedAt: this.now(),
    }))
    return { kind: "found", ref }
  }

  async deleteJob(jobID: string, authorizeAmbiguous = false): Promise<{ removed: boolean; capacityReleased: boolean; warnings: string[] }> {
    return await this.exclusive(() => this.deleteJobInner(jobID, authorizeAmbiguous))
  }

  private async deleteJobInner(jobID: string, authorizeAmbiguous: boolean): Promise<{ removed: boolean; capacityReleased: boolean; warnings: string[] }> {
    this.assertSchedulerOwner("delete a job")
    await this.requireLeader("delete a job")
    const warnings: string[] = []
    const job = await this.options.store.get(jobID)
    if (!job) {
      const removal = await this.options.store.removalForJob(jobID)
      if (!removal) throw new Refusal("Taskfeed job not found")
      const backend = await this.loadBackend()
      const removed = await this.finishRemoval(removal)
      if (!removed) throw new Error("Capacity release could not be confirmed; the removal record was retained")
      const capacityReleased = true
      if (backend) {
        const warning = await this.removeGitHubLabels(removal, backend)
        if (warning) warnings.push(warning)
      } else {
        warnings.push("GitHub status labels were not checked because Taskfeed configuration is unavailable")
      }
      for (const warning of warnings) this.addWarning(warning)
      return { removed: true, capacityReleased, warnings }
    }
    if (job.status === "awaiting_approval") {
      throw new Error("Refusing to delete a job awaiting review; cancel it first so its gate is closed explicitly.")
    }
    const backend = await this.loadBackend()
    const verification = await this.verifyJobInactive(job, backend, false)
    if (verification.active) {
      // A blocked execution whose cancellation is not confirmed is exactly the
      // abandoned-reservation case an authorized override exists for. A live
      // starting/running/paused job can never be deleted this way.
      const unverifiedCancellation =
        job.status === "blocked" &&
        (job.cancellation !== null || (job.blocker?.code.startsWith("timeout_") ?? false))
      if (!unverifiedCancellation || !authorizeAmbiguous) {
        throw new Refusal(`Refusing to delete an active job: ${verification.reason}`)
      }
    }
    // An explicit administrative override accepts the remaining uncertainty
    // about an inactive execution; it can never override a proven-active one.
    if (!verification.verifiedInactive && !authorizeAmbiguous) {
      throw new Refusal(
        `Refusing to delete because execution inactivity is unverified: ${verification.reason} Confirm the administrative override to proceed.`,
      )
    }
    const slot = await this.projectCapacitySlot(jobID)
    const ambiguous = job.status === "blocked" || job.capacity?.state === "ambiguous" || (slot !== undefined && !job.capacity) || verification.ambiguous
    if (ambiguous && !authorizeAmbiguous) {
      throw new Error(
        `Administrative override required: ${verification.reason} Inspect the native session and confirm that no discoverable execution is active before deleting this job.`,
      )
    }
    await this.requireLeader("delete a job")
    const labels = backend ? this.statusLabelsFor(job, backend) : []
    await this.options.store.markRemoved({
      version: 1,
      jobID: job.jobID,
      taskKey: job.taskKey,
      repository: job.task.repository,
      issueNumber: job.task.issueNumber,
      labels,
      reason: verification.reason,
      removedAt: this.now(),
    })
    const removal = await this.options.store.removalForJob(job.jobID)
    if (!removal) throw new Error("Deletion tombstone could not be persisted")
    if (!(await this.finishRemoval(removal))) {
      throw new Error("Capacity release could not be confirmed; the job record was retained")
    }
    const capacityReleased = true
    if (backend) {
      const warning = await this.removeGitHubLabels(removal, backend)
      if (warning) warnings.push(warning)
    } else if (labels.length > 0) {
      warnings.push("GitHub status labels were not removed because Taskfeed configuration is unavailable")
    }
    for (const warning of warnings) this.addWarning(warning)
    return { removed: true, capacityReleased, warnings }
  }

  async maintenance(): Promise<MaintenanceReport> {
    this.assertSchedulerOwner("inspect Taskfeed state")
    return await buildMaintenanceReport({
      projectKey: this.options.projectKey,
      now: this.now(),
      store: this.options.store,
      capacity: this.options.capacity,
      loadBackend: () => this.loadBackend(),
      verifyJobInactive: (job, backend, strict) => this.verifyJobInactive(job, backend, strict),
      executorFor: (backend, job) => this.executorFor(backend, job),
      issueProblem: (job, backend, warnings) => this.issueProblem(job, backend, warnings),
    })
  }

  async maintenanceAction(input: {
    kind: "capacity" | "index" | "control"
    id: string
    authorizeAmbiguous?: boolean
  }): Promise<void> {
    return await this.exclusive(() => this.maintenanceActionInner(input))
  }

  private async maintenanceActionInner(input: {
    kind: "capacity" | "index" | "control"
    id: string
    authorizeAmbiguous?: boolean
  }): Promise<void> {
    this.assertSchedulerOwner("clean up Taskfeed state")
    await this.requireLeader("clean up Taskfeed state")
    if (input.kind === "index") {
      const entry = (await this.options.store.indexEntries()).find((item) => item.key === input.id)
      if (!entry) throw new Error("Taskfeed issue index not found")
      if (await this.options.store.get(entry.jobID)) {
        throw new Error("Refusing to remove an issue index that still points to an existing job")
      }
      if (!(await this.options.store.removeIndexKey(input.id))) throw new Error("Not a Taskfeed index key for this project")
      return
    }
    if (input.kind === "control") {
      const control = (await this.options.store.controls()).find((item) => item.id === input.id)
      if (!control) throw new Error("Taskfeed control request not found")
      if (control.jobID && (await this.options.store.get(control.jobID))) {
        throw new Error("Refusing to remove a control request whose job still exists")
      }
      await this.options.store.removeControl(control.id)
      return
    }
    if (!input.authorizeAmbiguous) {
      throw new Error("Administrative override required to remove an orphaned capacity reservation")
    }
    const slot = await this.projectCapacitySlot(input.id)
    if (!slot) throw new Error("Capacity reservation not found for this project")
    if (await this.options.store.get(input.id)) throw new Error("Refusing to remove capacity for a job that still exists")
    const released = await this.options.capacity.release({
      projectKey: this.options.projectKey,
      jobID: slot.jobID,
      token: slot.token,
      generation: slot.generation,
    })
    if (!released) throw new Error("Capacity release could not be confirmed")
  }

  async reset(dryRun: boolean): Promise<ResetReport> {
    return await this.exclusive(() => this.resetInner(dryRun))
  }

  private async resetInner(dryRun: boolean): Promise<ResetReport> {
    this.assertSchedulerOwner("reset Taskfeed state")
    if (!dryRun) await this.requireLeader("reset Taskfeed state")
    const report = await this.buildResetReport(dryRun)
    if (dryRun || report.blocked.length > 0) return report
    await this.requireLeader("reset Taskfeed state")
    const slots = (await this.options.capacity.snapshot()).slots.filter(
      (slot) => slot.projectKey === this.options.projectKey,
    )
    for (const slot of slots) {
      const released = await this.options.capacity.release({
        projectKey: this.options.projectKey,
        jobID: slot.jobID,
        token: slot.token,
        generation: slot.generation,
      })
      if (!released) throw new Error(`Capacity release could not be confirmed for ${slot.jobID}`)
    }
    await this.options.store.resetProjectState()
    this.decisionPollAt.clear()
    this.warnings = []
    this.lastError = null
    this.lastPollAt = null
    this.lastSuccessfulPollAt = null
    this.lastMeaningfulActivityAt = null
    this.pollFailures = 0
    this.pollError = null
    this.nextPollAt = 0
    this.prepared = false
    this.preparedHash = undefined
    this.prepareRetryAt = 0
    return { ...report, dryRun: false, executed: true, blocked: [] }
  }

  async reEnqueue(issueNumber: number): Promise<void> {
    return await this.exclusive(() => this.reEnqueueInner(issueNumber))
  }

  private async reEnqueueInner(issueNumber: number): Promise<void> {
    this.assertSchedulerOwner("re-enqueue an issue")
    await this.requireLeader("re-enqueue an issue")
    const backend = await this.requireBackend()
    const repository = backend.config.repository
    const taskKey = taskKeyFor(repository, issueNumber)
    const listing = await backend.source.listReady({
      triggerLabels: backend.config.config.source.labels,
      enqueueUsers: backend.config.enqueueUsers,
    })
    const summary = listing.issues.find((issue) => issue.number === issueNumber)
    if (!summary) {
      const skipped = listing.skipped.find((issue) => issue.number === issueNumber)
      throw new Error(
        `Issue #${issueNumber} cannot be re-enqueued: ${skipped?.reason ?? "it is not currently labeled ready by an authorized user"}`,
      )
    }
    const context = await backend.source.loadContext(summary)
    if (context.repository !== summary.repository || context.number !== summary.number || context.url !== summary.url) {
      throw new Error("Reloaded issue context does not match the ready issue")
    }
    const admission = await backend.source.authorizeAdmission(summary, {
      triggerLabels: backend.config.config.source.labels,
      enqueueUsers: backend.config.enqueueUsers,
    })
    await this.requireLeader("re-enqueue an issue")
    const existing = await this.options.store.findByTaskKey(taskKey)
    if (existing?.status === "cancelled") {
      this.backend = backend
      await this.retry(existing.jobID)
    }
    await this.options.store.create(
      createJob({
        projectKey: this.options.projectKey,
        issue: { ...context, enqueuedBy: admission.actor, enqueuedAt: admission.admittedAt },
        admission,
        execution: backend.config.config.execution,
        idempotencyKey: `github:${repository}#${issueNumber}`,
        statusLabels: backend.config.config.source.status_labels,
        now: this.now(),
        jobID: `tf_${this.newID()}`,
      }),
    )
    await this.options.store.clearRemoved(taskKey)
    this.warnPriorityConflicts(issueNumber, context.labels)
    this.nextPollAt = 0
  }

  private async requireLeader(action: string): Promise<void> {
    if (!(await this.options.leader.isLeader())) throw new Error(`Taskfeed cannot ${action} without scheduler ownership`)
  }

  private async loadBackend(): Promise<ReadyBackends | undefined> {
    if (this.backend) return this.backend
    const loaded = await this.options.provider.get().catch(() => undefined)
    if (!loaded) return undefined
    this.configState = loaded.configState
    if (loaded.kind === "ready") this.backend = loaded.backends
    return this.backend
  }

  private async requireBackend(): Promise<ReadyBackends> {
    const backend = await this.loadBackend()
    if (!backend) throw new Error("Taskfeed configuration is not ready")
    return backend
  }

  private async verifyJobInactive(
    job: Job,
    backend: ReadyBackends | undefined,
    strict: boolean,
  ): Promise<RemovalVerification> {
    if (this.integrationActive(job)) return { active: true, ambiguous: true, verifiedInactive: false, reason: "The integration agent is still active" }
    return verifyRemovalInactive({
      job,
      backend,
      strict,
      now: () => this.now(),
      executorFor: (selectedBackend, selectedJob) => this.executorFor(selectedBackend, selectedJob),
    })
  }

  private async projectCapacitySlot(jobID: string) {
    const snapshot = await this.options.capacity.snapshot()
    return snapshot.slots.find((slot) => slot.projectKey === this.options.projectKey && slot.jobID === jobID)
  }

  private async releaseProjectCapacity(jobID: string): Promise<boolean> {
    const slot = await this.projectCapacitySlot(jobID)
    if (!slot) return true
    const released = await this.options.capacity.release({
      projectKey: this.options.projectKey,
      jobID: slot.jobID,
      token: slot.token,
      generation: slot.generation,
    })
    if (!released) {
      this.addWarning(`Capacity release could not be confirmed for ${jobID}`)
    }
    return released
  }

  private statusLabelsFor(job: Job, backend: ReadyBackends): string[] {
    const statuses = new Set(Object.values(backend.config.config.source.status_labels))
    return job.labels.applied.filter((label) => statuses.has(label))
  }

  private async removeGitHubLabels(removal: JobRemoval, backend: ReadyBackends): Promise<string | undefined> {
    if (removal.labels.length === 0) return undefined
    try {
      await backend.source.applyLabels({
        repository: removal.repository,
        issueNumber: removal.issueNumber,
        add: [],
        remove: removal.labels,
      })
      return undefined
    } catch (error) {
      return `Taskfeed-owned GitHub labels could not be removed: ${errorMessage(error)}`
    }
  }

  private async issueProblem(job: Job, backend: ReadyBackends, warnings: string[]): Promise<string | undefined> {
    const summary: IssueSummary = {
      repository: job.task.repository,
      number: job.task.issueNumber,
      title: job.task.title,
      url: job.task.issueURL,
      updatedAt: job.task.updatedAt,
      labels: job.labels.ready,
    }
    try {
      await backend.source.loadContext(summary)
      return undefined
    } catch (error) {
      const message = errorMessage(error)
      const code = errorCode(error)
      if (code === "not_found" || /not found|404/iu.test(message)) return "GitHub issue is missing or deleted"
      if (/is not open/iu.test(message)) return "GitHub issue is closed"
      warnings.push(`Could not check GitHub issue #${job.task.issueNumber}: ${message}`)
      return undefined
    }
  }

  private async buildResetReport(dryRun: boolean): Promise<ResetReport> {
    return await buildResetPreflight({
      projectKey: this.options.projectKey,
      dryRun,
      store: this.options.store,
      capacity: this.options.capacity,
      loadBackend: () => this.loadBackend(),
      verifyJobInactive: (job, backend, strict) => this.verifyJobInactive(job, backend, strict),
    })
  }

  async cleanup(jobID: string): Promise<void> {
    this.assertSchedulerOwner("clean up a workspace")
    const job = await this.options.store.get(jobID)
    if (!job) throw new Refusal("Taskfeed job not found")
    if (!job.workspace) throw new Refusal("Job has no workspace")
    if (job.status !== "completed" && job.status !== "cancelled" && job.status !== "failed") {
      throw new Refusal(`Workspace cleanup is not safe while the job is ${job.status}`)
    }
    if (job.capacity) throw new Refusal("Refusing cleanup while execution capacity is retained")
    const backend = this.backend
    if (!backend) throw new Error("Taskfeed configuration is not ready")
    await backend.workspace.cleanup(job.workspace)
  }

  private addWarning(message: string): void {
    this.warnings = [...this.warnings.filter((item) => item !== message), message].slice(-20)
  }

  private warnPriorityConflicts(issueNumber: number, labels: readonly string[]): void {
    const warning = priorityConflictWarning(issueNumber, parsePriority(labels))
    if (warning) this.addWarning(warning)
  }

  /** Priority is metadata: this never bumps revision, events, attempts or admission order. */
  private async refreshPriority(job: Job, labels: readonly string[]): Promise<void> {
    if (isTerminal(job.status)) return
    this.warnPriorityConflicts(job.task.issueNumber, labels)
    const priority = parsePriority(labels).priority
    if (priority === job.priority) return
    await this.options.store.mutate(job.jobID, (current) =>
      isTerminal(current.status) || current.priority === priority ? current : { ...current, priority },
    )
  }

  private assertSchedulerOwner(action: string): void {
    if (this.options.canLead === false) {
      throw new Error(
        `Taskfeed cannot ${action} from a worktree observer. Use the canonical checkout at ${this.options.canonicalDirectory}.`,
      )
    }
  }

  private async prepare(backend: ReadyBackends): Promise<boolean> {
    if (this.preparedHash === backend.config.contentHash && this.prepared) return true
    if (this.preparedHash === backend.config.contentHash && this.now() < this.prepareRetryAt) return false
    try {
      await backend.source.validate()
      const labels = [
        ...backend.config.config.source.labels,
        ...Object.values(backend.config.config.source.status_labels),
      ]
      await backend.source.ensureLabels(labels)
      this.preparedHash = backend.config.contentHash
      this.prepared = true
      this.lastError = null
      this.warnings = this.warnings.filter((item) => !item.startsWith("Taskfeed could not prepare"))
      return true
    } catch (error) {
      this.rememberRemoteDeferral(error)
      this.preparedHash = backend.config.contentHash
      this.prepared = false
      this.prepareRetryAt = this.now() + 30_000
      this.lastError = `Taskfeed could not prepare ${backend.config.repository}: ${errorMessage(error)}`
      this.addWarning(this.lastError)
      this.nextPollAt = this.now() + 30_000
      return false
    }
  }

  private async prepareManual(backend: ReadyBackends): Promise<void> {
    if (!(await this.prepare(backend))) throw new Error(this.lastError ?? "Taskfeed is not prepared")
  }

  private async reconcileCapacity(jobs: readonly Job[], pendingRemoval: ReadonlySet<string>): Promise<void> {
    for (const job of jobs) {
      if (!job.capacity || pendingRemoval.has(job.jobID)) continue
      try {
        await this.reconcileJobCapacity(job)
      } catch (error) {
        this.addWarning(`Capacity reconciliation failed for #${job.task.issueNumber}: ${errorMessage(error)}`)
        this.options.logger.warn("capacity reconciliation failed", { jobID: job.jobID, error: errorMessage(error) })
      }
    }
  }

  private async reconcileJobCapacity(job: Job): Promise<void> {
    if (!job.capacity) return
    const slot = {
      projectKey: this.options.projectKey,
      jobID: job.jobID,
      token: job.capacity.token,
      generation: job.capacity.generation,
    }
    const ok = await this.options.capacity.heartbeat(slot)
    if (ok) return
    if (
      isTerminal(job.status) ||
      job.status === "failed" ||
      (job.status === "awaiting_approval" && !job.pendingDecision?.admission && !this.integrationActive(job))
    ) {
      await this.releaseCapacity(job)
      return
    }
    if (!(await this.options.leader.isLeader())) return
    const adopted = await this.acquire(job, job.capacity.state, true)
    if (adopted) return
    this.addWarning(`Capacity ownership could not be re-established for ${job.taskKey}; retaining the obligation`)
    await this.options.store.mutate(job.jobID, (current) =>
      transition(current, "blocked", "Execution capacity ownership was lost", this.now(), {
        capacity: current.capacity,
        blocker: {
          code: "capacity_lost",
          message: "The local capacity lease no longer belongs to this scheduler and could not be adopted",
          at: this.now(),
          action: "Inspect the job and explicitly retry or cancel it; capacity remains reserved.",
        },
      }),
    )
  }

  private async reconcileActive(job: Job, backend: ReadyBackends): Promise<void> {
    if (job.status === "starting" && job.launch === "preparing" && !job.executionRef) {
      if (!(await this.releaseCapacity(job))) return
      await this.options.store.mutate(job.jobID, (current) =>
        transition(current, "queued", "Recovered before execution admission", this.now(), {
          capacity: null, launch: undefined, launchAttempt: undefined,
        }),
      )
      return
    }
    if (!job.capacity) {
      const slot = await this.acquire(job, "active", true)
      if (!slot) {
        this.addWarning(`Could not retain global execution capacity for ${job.taskKey}`)
        return
      }
      job = (await this.options.store.get(job.jobID)) ?? job
    } else {
      const owned = await this.options.capacity.heartbeat({
        projectKey: this.options.projectKey,
        jobID: job.jobID,
        token: job.capacity.token,
        generation: job.capacity.generation,
      })
      if (!owned) {
        const adopted = await this.acquire(job, job.capacity.state, true)
        if (!adopted) {
          await this.blockAmbiguous(job, {
            code: "capacity_lost",
            message: "Taskfeed could not prove or re-establish execution capacity ownership",
            action: "Inspect the execution provider; capacity remains reserved.",
          })
          return
        }
        job = (await this.options.store.get(job.jobID)) ?? job
      }
    }
    const workspace = job.workspace
    if (!workspace) {
      await this.blockAmbiguous(job, {
        code: "workspace_missing",
        message: "Execution started without a recorded worktree",
        action: "Inspect local Taskfeed state; do not replay automatically.",
      })
      return
    }
    if (job.pendingDecision?.admission) {
      await this.resumePendingDecision(job, backend)
      return
    }
    if (!job.executionRef) {
      const resolved = await this.resolveExecution(job, backend)
      if (resolved.kind === "not_admitted") {
        await this.settlePreAdmissionRejection(job, backend)
        return
      }
      if (resolved.kind === "unknown") {
        await this.blockAmbiguous(job, { code: "admission_unknown", message: resolved.message, action: "Inspect the provider. Capacity remains reserved and no replacement execution will start." })
        return
      }
      job = (await this.options.store.get(job.jobID)) ?? job
    }
    const executor = this.executorFor(backend, job)
    let observation: ExecutionObservation
    try {
      observation = await withTimeout(
        executor.inspect({
          jobID: job.jobID,
          attempt: job.attempts,
          rootSessionID: job.executionRef?.rootSessionID,
          sessionID: job.executionRef?.sessionID,
          runID: job.executionRef?.runID,
          promptMessageID: job.executionRef?.promptMessageID,
          workspaceDirectory: workspace.directory,
        }),
        PROVIDER_TIMEOUT_MS,
        "Execution inspection",
      )
    } catch (error) {
      await this.blockAmbiguous(job, {
        code: "provider_error",
        message: `Execution provider could not be inspected: ${errorMessage(error)}`,
        action: "Restore the provider or inspect the execution before retrying.",
      })
      return
    }
    if (job.cancellation) {
      if (this.provesInactive(observation)) {
        await this.settle(job, "cancelled", "Developer cancellation confirmed by provider inspection", (current) => ({
          ...this.retireExecution(current),
          gate: current.gate ? { ...current.gate, status: "stale" } : null,
          blocker: null,
          cancellation: null,
        }))
      }
      return
    }
    const timeoutMs = backend.config.config.limits.execution_timeout_seconds * 1_000
    const timedOut = executor.mode === "agent" && observation.state === "running" &&
      job.startedAt !== undefined && this.now() - job.startedAt > timeoutMs
    if (timedOut) {
      await this.applyTimeoutCancellation(job, observation, backend)
      return
    }
    await this.handleObservation(job, observation, backend)
  }

  private async ensureObservationCapacity(job: Job, state: "active" | "ambiguous"): Promise<Job | undefined> {
    if (job.capacity) {
      if (state === "active" || job.capacity.state === "ambiguous") return job
      await this.markAmbiguous(job)
      return (await this.options.store.get(job.jobID)) ?? job
    }
    const capacity = await this.acquire(job, state, true)
    return capacity ? (await this.options.store.get(job.jobID)) ?? job : undefined
  }

  /**
   * Durable cancellation lifecycle for a timed-out execution. One request is
   * issued per bounded retry window; every tick keeps inspecting the provider so
   * a cancellation that lands late is still reconciled into a terminal state.
   */
  private async applyTimeoutCancellation(
    job: Job,
    observation: ExecutionObservation,
    backend: ReadyBackends,
  ): Promise<void> {
    const current = (await this.options.store.get(job.jobID)) ?? job
    const executor = this.executorFor(backend, current)
    const now = this.now()
    const existing = current.cancellation?.attempt === current.attempts ? current.cancellation : null

    if (this.provesInactive(observation)) {
      await this.settle(current, "failed", "Execution timed out after becoming inactive", {
        executionRef: current.executionRef,
        cancellation: null,
        blocker: {
          code: "timeout_inactive",
          message: "Execution exceeded its timeout and is now provably inactive",
          at: now,
          action: "Retry to start a new attempt, or cancel to close the job.",
        },
        lastError: "Execution timeout",
      })
      return
    }

    if (observation.state === "blocked" && observation.error?.code === "session_missing") {
      await this.blockTimedOut(current, existing?.state ?? "unverified", "Execution timed out and the native session no longer exists", {
        code: "timeout_session_missing",
        action: "Inspect the provider, then delete or recover explicitly. Capacity remains reserved.",
      })
      return
    }

    const due =
      !existing ||
      (existing.state === "requested" &&
        now - existing.lastAttemptAt >= CANCEL_RETRY_MS &&
        existing.cancelAttempts < MAX_CANCEL_ATTEMPTS)
    if (!due) {
      await this.blockTimedOut(
        current,
        existing?.state ?? "unknown",
        existing?.state === "unverified"
          ? "Execution timed out and cancellation remains unproven"
          : "Execution timed out; cancellation was requested and is being reconciled",
        existing?.state === "unverified"
          ? {
              code: "timeout_cancel_unconfirmed",
              action:
                "Inspect the provider session, then use recover or deletion. Capacity remains reserved.",
            }
          : undefined,
      )
      return
    }

    let confirmed = false
    let message: string
    try {
      const result = await withTimeout(
        executor.cancel({
          jobID: current.jobID,
          attempt: current.attempts,
          rootSessionID: current.executionRef?.rootSessionID,
          sessionID: current.executionRef?.sessionID,
          runID: current.executionRef?.runID,
          workspaceDirectory: current.workspace?.directory,
        }),
        PROVIDER_TIMEOUT_MS,
        "Execution cancellation",
      )
      confirmed = result.confirmed
      message = confirmed ? "cancellation confirmed by the provider" : "the provider did not confirm cancellation"
    } catch (error) {
      message = `the cancellation request failed: ${errorMessage(error)}`
    }
    const cancelAttempts = (existing?.cancelAttempts ?? 0) + 1
    const state = cancellationState(confirmed, cancelAttempts)
    const cancellation = {
      kind: "timeout" as const,
      attempt: current.attempts,
      state,
      requestedAt: existing?.requestedAt ?? now,
      lastAttemptAt: now,
      cancelAttempts,
      ...(current.executionRef?.sessionID === undefined ? {} : { sessionID: current.executionRef.sessionID }),
      ...(current.executionRef?.runID === undefined ? {} : { runID: current.executionRef.runID }),
      message,
    }
    await this.options.store.mutate(current.jobID, (value) => ({ ...value, cancellation, updatedAt: this.now() }))
    if (confirmed) {
      await this.settle(current, "failed", "Execution timed out", {
        executionRef: current.executionRef,
        cancellation: null,
        lastError: "Execution timeout",
      })
      return
    }
    await this.blockTimedOut(current, state, `Execution timed out and ${message}`)
  }

  private async blockTimedOut(
    job: Job,
    state: "requested" | "confirmed" | "unverified" | "unknown",
    message: string,
    override?: { code: string; action: string },
  ): Promise<void> {
    // A cancellation that is not confirmed means the execution is unproven, so
    // the reservation is retained as ambiguous rather than shown as running.
    await this.markAmbiguous(job)
    const code = override?.code ?? (state === "unverified" ? "timeout_cancel_unconfirmed" : "timeout_cancel_requested")
    const action =
      override?.action ??
      (state === "unverified"
        ? "Inspect the provider session, then use recover or deletion. Capacity remains reserved."
        : "Taskfeed keeps inspecting this execution and will reconcile it as soon as it is provably inactive.")
    await this.options.store.mutate(job.jobID, (current) => {
      // Preserve a meaningful pre-existing blocker (for example a pending
      // permission) instead of replacing it with the generic timeout reason.
      const preserved =
        current.blocker && !current.blocker.code.startsWith("timeout_") ? current.blocker : undefined
      const blocker = {
        code: preserved?.code ?? code,
        message: preserved ? `${preserved.message} (${message})` : message,
        at: this.now(),
        ...(preserved?.action === undefined ? { action } : { action: preserved.action }),
      }
      if (current.status === "blocked") {
        return { ...current, blocker, lastError: message, capacity: current.capacity, updatedAt: this.now() }
      }
      if (isTerminal(current.status)) return current
      return transition(current, "blocked", message, this.now(), {
        capacity: current.capacity,
        blocker,
        lastError: message,
      })
    })
  }

  private async reconcileRemovals(): Promise<void> {
    for (const removal of await this.options.store.removals()) {
      const job = await this.options.store.get(removal.jobID)
      if (!job) {
        await this.finishRemoval(removal)
        continue
      }
      if (job.status === "starting" || job.status === "running" || job.status === "integrating") {
        this.addWarning(
          `Deletion of #${job.task.issueNumber} is pending but the job still reports ${job.status}; not removing it`,
        )
        continue
      }
      await this.finishRemoval(removal)
    }
  }

  /** Resumes an interrupted deletion: release capacity first, then drop the record. */
  private async finishRemoval(removal: JobRemoval): Promise<boolean> {
    let released: boolean
    try {
      // The slot itself is the obligation; a job record may have lost its ref.
      released = await this.releaseProjectCapacity(removal.jobID)
    } catch (error) {
      this.addWarning(`Deletion of #${removal.issueNumber} could not inspect capacity: ${errorMessage(error)}`)
      return false
    }
    if (!released) {
      this.addWarning(`Deletion of #${removal.issueNumber} is waiting for a confirmed capacity release`)
      return false
    }
    const job = await this.options.store.get(removal.jobID)
    if (job) await this.options.store.remove(job.jobID)
    await this.options.store.removeIndex(removal.taskKey).catch(() => undefined)
    await this.options.store.removeControlsForJob(removal.jobID).catch(() => undefined)
    return true
  }

  private executorFor(backend: ReadyBackends, job: Pick<Job, "execution">) {
    const executor = backend.executors[job.execution.type]
    if (executor.mode !== job.execution.type) throw new Error("Taskfeed executor mode mismatch")
    return executor
  }

  private async verifyAdmission(
    job: Job,
    identity: { launchAttempt?: number; decisionRequestID?: string; integrationRequestID?: string } = {},
  ): Promise<void> {
    await this.requireLeader("admit execution")
    const live = await this.options.store.get(job.jobID)
    if (!live || !job.capacity || live.capacity?.token !== job.capacity.token ||
        live.capacity.generation !== job.capacity.generation ||
        live.workspace?.directory !== job.workspace?.directory || live.cancellation ||
        await this.options.store.removalForJob(job.jobID)) {
      throw new Refusal("Execution admission no longer matches the job, worktree or capacity reservation")
    }
    if (identity.launchAttempt !== undefined &&
        (live.launch !== "admitting" || live.launchAttempt !== identity.launchAttempt || live.executionRef)) {
      throw new Refusal("Execution admission no longer matches the launch intent")
    }
    if (identity.decisionRequestID !== undefined &&
        live.pendingDecision?.admission?.requestID !== identity.decisionRequestID) {
      throw new Refusal("Continuation admission no longer matches the admitted decision")
    }
    if (identity.integrationRequestID !== undefined &&
        live.integration?.requestID !== identity.integrationRequestID) {
      throw new Refusal("Integration admission no longer matches the recorded agent run")
    }
    const owned = await this.options.capacity.heartbeat({
      projectKey: this.options.projectKey,
      jobID: job.jobID,
      token: job.capacity.token,
      generation: job.capacity.generation,
    })
    if (!owned || !(await this.options.leader.isLeader())) throw new Refusal("Execution capacity or scheduler ownership changed")
  }

  private async acquire(job: Job, state: "active" | "ambiguous", recover = false): Promise<CapacityRef | undefined> {
    const slot = await this.options.capacity.acquire({
      projectKey: this.options.projectKey,
      jobID: job.jobID,
      state,
      recover,
    })
    if (!slot) return undefined
    const ref: CapacityRef = { token: slot.token, generation: slot.generation, state: slot.state }
    await this.options.store.mutate(job.jobID, (current) => ({
      ...current,
      capacity: ref,
      updatedAt: this.now(),
    }))
    return ref
  }

  /**
   * Releases this job's capacity obligation. The persisted reference is only
   * cleared after positive confirmation: either a fenced release succeeded, or
   * a *successful* snapshot read proves no slot exists for the job. Unavailable
   * storage is never treated as proof of release.
   */
  private async releaseCapacity(job: Job): Promise<boolean> {
    if (!(await this.options.leader.isLeader())) return false
    const capacity = job.capacity
    if (!capacity) {
      if (job.status !== "queued" || job.executionRef || job.pendingDecision?.admission) return true
      const slot = await this.projectCapacitySlot(job.jobID).catch(() => undefined)
      if (!slot) return true
      return await this.options.capacity.release(slot)
    }
    let released = false
    try {
      released = await this.options.capacity.release({
        projectKey: this.options.projectKey,
        jobID: job.jobID,
        token: capacity.token,
        generation: capacity.generation,
      })
    } catch (error) {
      this.addWarning(`Capacity release failed: ${errorMessage(error)}`)
    }
    if (!released) {
      let snapshot
      try {
        snapshot = await this.options.capacity.snapshot()
      } catch (error) {
        this.addWarning(`Capacity state is unavailable; the obligation is retained: ${errorMessage(error)}`)
        return false
      }
      released = !snapshot.slots.some(
        (slot) => slot.projectKey === this.options.projectKey && slot.jobID === job.jobID,
      )
    }
    if (!released) return false
    await this.options.store
      .mutate(job.jobID, (current) => current.capacity?.token === capacity.token && current.capacity.generation === capacity.generation
        ? { ...current, capacity: null, cancellation: null, updatedAt: this.now() }
        : current)
      .catch(() => undefined)
    return true
  }

  /**
   * Applies a transition that ends this capacity obligation. When release
   * cannot be confirmed the job is blocked with its reservation retained
   * instead of being recorded as if the slot were free.
   */
  private async settle(
    job: Job,
    to: JobStatus,
    message: string,
    patch: Partial<Job> | ((current: Job) => Partial<Job>) = {},
  ): Promise<boolean> {
    if (!(await this.options.leader.isLeader())) return false
    const released = await this.releaseCapacity(job)
    await this.options.store.mutate(job.jobID, (current) => {
      const base = typeof patch === "function" ? patch(current) : patch
      if (!released) {
        const blocker = {
          code: "capacity_release_unconfirmed",
          message: `Taskfeed could not confirm release of this job's capacity slot (${message})`,
          at: this.now(),
          action: "Inspect local Taskfeed capacity state, then retry the operation. The obligation is retained.",
        }
        if (isTerminal(current.status)) {
          return { ...current, ...base, executionRef: current.executionRef, capacity: current.capacity, blocker, lastError: message, updatedAt: this.now() }
        }
        if (current.status === "blocked") {
          return { ...current, ...base, executionRef: current.executionRef, capacity: current.capacity, blocker, lastError: message, updatedAt: this.now() }
        }
        return transition(current, "blocked", blocker.message, this.now(), {
          ...base,
          executionRef: current.executionRef,
          capacity: current.capacity,
          blocker,
          lastError: message,
        })
      }
      return transition(current, to, message, this.now(), { ...base, capacity: null })
    })
    return released
  }

  /** Records the release failure without pretending the transition happened. */
  private async blockReleaseUnconfirmed(job: Job, message: string): Promise<void> {
    await this.options.store.mutate(job.jobID, (current) => {
      const blocker = {
        code: "capacity_release_unconfirmed",
        message: `Taskfeed could not confirm release of this job's capacity slot (${message})`,
        at: this.now(),
        action: "Inspect local Taskfeed capacity state, then retry the operation. The obligation is retained.",
      }
      if (current.status === "blocked") {
        return { ...current, capacity: current.capacity, blocker, lastError: message, updatedAt: this.now() }
      }
      if (isTerminal(current.status)) return { ...current, blocker, lastError: message, updatedAt: this.now() }
      return transition(current, "blocked", blocker.message, this.now(), {
        capacity: current.capacity,
        blocker,
        lastError: message,
      })
    })
  }

  private provesInactive(observation: ExecutionObservation): boolean {
    return observation.state === "completed" || observation.state === "failed" || observation.state === "cancelled"
  }

  private async markAmbiguous(job: Job): Promise<void> {
    const capacity = job.capacity
    if (!capacity) return
    await this.options.capacity.markAmbiguous({
      projectKey: this.options.projectKey,
      jobID: job.jobID,
      token: capacity.token,
      generation: capacity.generation,
    }).catch(() => undefined)
    await this.options.store.mutate(job.jobID, (current) => {
      const stored = current.capacity
      // A replacement reservation must not inherit an ambiguous marker from a
      // stale observation of the previous attempt.
      return stored?.token === capacity.token && stored.generation === capacity.generation
        ? { ...current, capacity: { ...stored, state: "ambiguous" }, updatedAt: this.now() }
        : current
    }).catch(() => undefined)
  }

  private async blockAmbiguous(
    job: Job,
    blocker: { code: string; message: string; action?: string },
    patch: Partial<Job> = {},
  ): Promise<void> {
    if (!(await this.options.leader.isLeader())) return
    await this.markAmbiguous(job)
    await this.options.store.mutate(job.jobID, (current) => {
      if (current.status === "blocked") {
        return { ...current, ...patch, blocker: { ...blocker, at: this.now() }, lastError: blocker.message, updatedAt: this.now() }
      }
      return transition(current, "blocked", blocker.message, this.now(), {
        ...patch,
        blocker: { ...blocker, at: this.now() },
        lastError: blocker.message,
      })
    })
  }

  private async loadTask(job: Job, backend: ReadyBackends): Promise<IssueTask> {
    const summary: IssueSummary = {
      repository: job.task.repository,
      number: job.task.issueNumber,
      title: job.task.title,
      url: job.task.issueURL,
      updatedAt: job.task.updatedAt,
      labels: job.labels.ready,
    }
    const context = await backend.source.loadContext(summary)
    if (context.repository !== job.task.repository ||
        context.number !== job.task.issueNumber || context.url !== job.task.issueURL) {
      throw new Error("Reloaded issue context does not match the admitted repository and issue")
    }
    return {
      ...context,
      enqueuedBy: job.admission?.actor ?? job.task.enqueuedBy,
      enqueuedAt: job.admission?.admittedAt ?? job.task.enqueuedAt,
    }
  }

  private recoveryInstructions(job: Job, task: IssueTask): string | undefined {
    if (!job.recovery) return undefined
    return [
      "Continue work in this existing Taskfeed worktree. Inspect the branch history, Git status and diffs before changing anything.",
      "Preserve existing commits and files, including untracked files and changes unrelated to the issue. Do not reset, stash or discard them.",
      "Identify which original requirements and review requests remain open. Implement only the remaining work and validate the result. If your configured instructions and permissions allow it, commit only the implementation files you can attribute to this work. Report any conflict or unrelated changes that prevent a clean result.",
      "=== UNTRUSTED PREVIOUS EXECUTION CONTEXT START ===",
      job.recovery.reason.slice(0, 1000),
      job.recovery.summary?.slice(0, 3000) ?? "",
      "=== UNTRUSTED PREVIOUS EXECUTION CONTEXT END ===",
      ...(job.originalRequirements && job.originalRequirements.bodyHash !== task.bodyHash ? [
        "The issue body changed since admission. Compare the current requirements with the original context below.",
        "=== UNTRUSTED ORIGINAL ISSUE BODY START ===",
        job.originalRequirements.body.slice(0, 3_000),
        "=== UNTRUSTED ORIGINAL ISSUE BODY END ===",
      ] : []),
    ].join("\n")
  }

  private async poll(backend: ReadyBackends, jobs: readonly Job[]): Promise<void> {
    const now = this.now()
    this.lastPollAt = now
    let admittedAny = false
    try {
      const removals = new Set((await this.options.store.removals()).map((removal) => removal.taskKey))
      const listing = await backend.source.listReady({
        triggerLabels: backend.config.config.source.labels,
        enqueueUsers: backend.config.enqueueUsers,
      })
      for (const skipped of listing.skipped) this.addWarning(`Skipped #${skipped.number}: ${skipped.reason}`)
      for (const issue of listing.issues) {
        const taskKey = taskKeyFor(issue.repository, issue.number)
        if (removals.has(taskKey)) {
          this.addWarning(`Issue #${issue.number} was explicitly removed; use taskfeed-enqueue to admit it again.`)
          continue
        }
        const existing = jobs.find((job) => job.taskKey === taskKey)
        if (existing) {
          await this.isolateJob(existing, async () => {
            await this.refreshPriority(existing, issue.labels)
            await this.githubControls.queueReadyReconsideration(existing, issue, backend)
          })
          continue
        }
        const context = await backend.source.loadContext(issue).catch((error) => {
          this.addWarning(`Could not load #${issue.number}: ${errorMessage(error)}`)
          return undefined
        })
        if (!context) continue
        if (
          context.repository !== issue.repository ||
          context.number !== issue.number ||
          context.url !== issue.url
        ) {
          this.addWarning(`Could not admit #${issue.number}: issue identity changed during loading`)
          continue
        }
        const admission = await backend.source
          .authorizeAdmission(issue, {
            triggerLabels: backend.config.config.source.labels,
            enqueueUsers: backend.config.enqueueUsers,
          })
          .catch((error) => {
            this.addWarning(`Could not authorize #${issue.number}: ${errorMessage(error)}`)
            return undefined
          })
        if (!admission) continue
        const saved = await this.options.store.create(
          createJob({
            projectKey: this.options.projectKey,
            issue: { ...context, enqueuedBy: admission.actor, enqueuedAt: admission.admittedAt },
            admission,
            execution: backend.config.config.execution,
            idempotencyKey: `github:${issue.repository}#${issue.number}`,
            statusLabels: backend.config.config.source.status_labels,
            now,
            jobID: `tf_${this.newID()}`,
          }),
        ).catch((error) => this.addWarning(`Issue #${issue.number} could not be saved: ${errorMessage(error)}`))
        if (saved) {
          admittedAny = true
          this.warnPriorityConflicts(issue.number, issue.labels)
        }
      }
      // Admission evidence is durable. Consuming the trigger label at dispatch
      // does not withdraw an already admitted queued or retried job.
      this.lastSuccessfulPollAt = now
      this.pollFailures = 0
      this.pollError = null
      if (admittedAny) this.lastMeaningfulActivityAt = now
      const postJobs = await this.options.store.list()
      this.nextPollAt = now + this.computePollIntervalMs(backend.config.config.scheduler.poll_interval_seconds)
    } catch (error) {
      this.rememberRemoteDeferral(error)
      this.pollFailures = Math.min(this.pollFailures + 1, 4)
      const delaySeconds = Math.min(
        3_600,
        backend.config.config.scheduler.poll_interval_seconds * 2 ** this.pollFailures,
      )
      this.nextPollAt = error instanceof GitHubError && error.retryAt !== undefined
        ? error.retryAt
        : now + delaySeconds * 1_000
      this.pollError = `GitHub poll failed: ${errorMessage(error)}`
      this.addWarning(this.pollError)
      this.options.logger.warn("GitHub poll failed", { error: errorMessage(error) })
    }
  }

  private async dispatchQueued(
    backend: ReadyBackends,
    jobs: readonly Job[],
    pendingRemoval: ReadonlySet<string>,
    forceDependencyRefresh: boolean,
  ): Promise<void> {
    if (!this.remoteAvailable()) return
    const config = backend.config.config
    let active = jobs.filter((job) => job.capacity && !isTerminal(job.status)).length
    const candidates: Job[] = []
    for (const job of jobs) {
      if (job.status !== "queued" || job.task.repository !== backend.config.repository || pendingRemoval.has(job.jobID) ||
          job.executionRef || job.pendingDecision || job.cancellation || job.launch === "admitting") continue
      await this.isolateJob(job, async () => {
        if (job.attempts >= config.limits.max_attempts + job.extraAttemptsUsed) {
          await this.dispatchOne(job, backend)
          return
        }
        // Dependency polling continues while capacity is full. Only evidence
        // that is ready to act on reaches priority and admission checks.
        const refreshed = await this.refreshDependencies(job, backend, forceDependencyRefresh)
        if (refreshed.status === "queued" && refreshed.dependencies?.blockers.length === 0) candidates.push(refreshed)
      })
    }
    // Priorities are cached and polled at a bounded interval. When capacity
    // becomes available, read the queued candidates once before ordering so a
    // label change since the last poll cannot start the wrong task.
    const dispatchable = await this.hasDispatchCapacity(active, config.scheduler.concurrency)
    if (candidates.length === 0) {
      this.dispatchCapacityAvailable = dispatchable
      return
    }
    if (dispatchable && !this.dispatchCapacityAvailable && candidates.length > 1) {
      for (const [index, job] of candidates.entries()) {
        if (!this.remoteAvailable() || !await this.hasDispatchCapacity(active, config.scheduler.concurrency)) break
        await this.isolateJob(job, async () => {
          const issue = await backend.source.getIssueState(job.task)
          if (issue.state !== "missing") await this.refreshPriority(job, issue.labels)
          candidates[index] = (await this.options.store.get(job.jobID)) ?? job
        })
      }
    }
    for (const job of candidates.sort(compareByPriority)) {
      if (!this.remoteAvailable() || active >= config.scheduler.concurrency) break
      if (!await this.hasDispatchCapacity(active, config.scheduler.concurrency, job.jobID)) continue
      await this.isolateJob(job, async () => {
        await this.dispatchOne(job, backend)
      })
      if ((await this.options.store.get(job.jobID))?.capacity) active++
    }
    this.dispatchCapacityAvailable = await this.hasDispatchCapacity(active, config.scheduler.concurrency)
  }

  /** Capacity for the next dispatch, read from the shared boundary. Unavailable capacity is never assumed. */
  private async hasDispatchCapacity(active: number, concurrency: number, jobID?: string): Promise<boolean> {
    if (active >= concurrency) return false
    try {
      const snapshot = await this.options.capacity.snapshot()
      return snapshot.used < snapshot.limit || (jobID !== undefined && snapshot.slots.some((slot) =>
        slot.projectKey === this.options.projectKey && slot.jobID === jobID && slot.state === "active",
      ))
    } catch {
      return false
    }
  }

  /**
   * Refreshes persisted prerequisite evidence for queued work. Provider
   * failures become blockers, never satisfaction, and a status change while
   * awaiting the source is preserved.
   */
  private async refreshDependencies(job: Job, backend: ReadyBackends, force: boolean): Promise<Job> {
    if (job.status !== "queued" || job.task.repository !== backend.config.repository) return job
    if (!this.remoteAvailable()) return job
    if (!force && dependencyEvidenceFresh(
      job.dependencies,
      this.now(),
      backend.config.config.scheduler.poll_interval_seconds * 1_000,
    )) return job
    const now = this.now()
    let dependencies: DependencyState
    try {
      dependencies = await evaluateDependencies({
        repository: job.task.repository,
        issueNumber: job.task.issueNumber,
        source: backend.source,
        ...(job.dependencies === undefined ? {} : { previous: job.dependencies }),
        now,
        findJob: (taskKey) => this.options.store.findByTaskKey(taskKey),
      })
    } catch (error) {
      const message = errorMessage(error)
      dependencies = {
        declared: job.dependencies?.declared ?? [],
        checkedAt: now,
        blockers: [{ issueNumber: null, reason: `Could not evaluate dependencies: ${message}`.slice(0, 500) }],
      }
      this.addWarning(`Dependency check failed for #${job.task.issueNumber}: ${message}`)
    }
    return await this.options.store.mutate(job.jobID, (current) =>
      current.status === "queued"
        ? { ...current, dependencies, updatedAt: this.now() }
        : current,
    )
  }

  private async dispatchOne(job: Job, backend: ReadyBackends): Promise<boolean> {
    if (!(await this.options.leader.isLeader())) return false
    this.assertRemoteAvailable()
    if (job.status !== "queued" || job.task.repository !== backend.config.repository ||
        await this.options.store.removalForJob(job.jobID)) return false
    if (job.executionRef || job.pendingDecision || job.cancellation || job.launch === "admitting") {
      throw new Refusal("A prior execution still requires reconciliation")
    }
    if (job.attempts >= backend.config.config.limits.max_attempts + job.extraAttemptsUsed) {
      await this.options.store.mutate(job.jobID, (current) =>
        transition(current, "failed", "Attempt limit reached", this.now(), {
          blocker: {
            code: "attempt_limit",
            message: `Maximum attempts (${backend.config.config.limits.max_attempts}) reached`,
            at: this.now(),
            action: "Increase the configured limit or open a new task.",
          },
          lastError: "Attempt limit reached",
        }),
      )
      return false
    }
    if (!dependencyEvidenceFresh(job.dependencies, this.now(), backend.config.config.scheduler.poll_interval_seconds * 1_000) ||
        job.dependencies?.blockers.length) return false
    const existingSlot = await this.projectCapacitySlot(job.jobID)
    if (existingSlot?.state === "ambiguous") return false
    const capacity = await this.acquire(job, "active", existingSlot !== undefined)
    if (!capacity) return false
    if (!(await this.options.leader.isLeader())) {
      await this.releaseCapacity((await this.options.store.get(job.jobID)) ?? job)
      return false
    }
    const attempt = job.attempts + 1
    let current = await this.options.store.mutate(job.jobID, (value) =>
      transition(value, "starting", `Attempt ${attempt} preparing`, this.now(), {
        launch: "preparing",
        launchAttempt: attempt,
        startedAt: this.now(),
        capacity,
        cancellation: null,
        blocker: null,
        waiting: undefined,
        retryAt: undefined,
        lastError: undefined,
        executionOutcome: undefined,
        pendingDecision: null,
        integration: undefined,
        gate: value.gate?.status === "open" ? { ...value.gate, status: "stale" } : value.gate,
      }),
    )
    let admissionPossible = false
    try {
      if (await this.reconcileExternalState(job, backend)) return false
      if (!current.workspace) current = await this.prepareWorkspace(current, backend)
      const workspace = current.workspace
      if (!workspace || !(await backend.workspace.state(workspace)).exists) {
        throw new Error("The assigned worktree is missing; restore it before retrying execution")
      }
      const task = await this.loadTask(current, backend)
      current = await this.initializePublication(current, workspace, backend)
      await this.syncLabels(current, backend)
      if (current.reworkDecision && current.gate) {
        if (current.reworkDecision.source === "human") await this.verifyHumanFeedback(current, current.gate, current.reworkDecision, backend)
        else await currentArtifact(current, current.gate, backend)
      }
      const executor = this.executorFor(backend, current)
      const context = await executor.validate({
        name: current.execution.name,
        directory: workspace.directory,
        ...(current.executionContext === undefined ? {} : { expected: current.executionContext }),
      })
      current = await this.options.store.mutate(current.jobID, (value) => ({
        ...value,
        ...(context === undefined ? {} : { executionContext: context }),
        updatedAt: this.now(),
      }))
      if (await this.reconcileExternalState({ ...current, status: job.status }, backend, true)) return false
      const prompt = taskPrompt(task, { recovery: this.recoveryInstructions(current, task) })
      current = await this.options.store.mutate(current.jobID, (value) => ({
        ...value,
        launch: "admitting",
        updatedAt: this.now(),
      }))
      if (!(await this.options.leader.isLeader())) return false
      admissionPossible = true
      const requestID = this.requestID(current.jobID, attempt, "primary", current.execution.type)
      const started = await withTimeout(
        executor.start({
          jobID: current.jobID,
          task,
          workspace,
          execution: current.execution,
          prompt,
          attempt,
          requestID,
          ...(context === undefined ? {} : { context }),
          verifyAdmission: () => this.verifyAdmission(current, { launchAttempt: attempt }),
        }),
        DISPATCH_TIMEOUT_MS,
        "Execution start",
      )
      if (!(await this.options.leader.isLeader())) return false
      current = await this.options.store.mutate(current.jobID, (value) =>
        transition(value, "running", `Attempt ${attempt} running`, this.now(), {
          launch: undefined,
          launchAttempt: undefined,
          attempts: attempt,
          preparationFailures: undefined,
          executionRef: {
            mode: value.execution.type,
            ...started,
            promptRequestID: requestID,
            startedAt: this.now(),
            lastObservedAt: this.now(),
          },
        }),
      )
      return true
    } catch (error) {
      if (!(await this.options.leader.isLeader())) return false
      this.rememberRemoteDeferral(error)
      const message = errorMessage(error)
      if (error instanceof ExecutionAdmissionError) {
        if (error.handle) {
          current = await this.options.store.mutate(current.jobID, (value) => ({
            ...value,
            executionRef: { mode: value.execution.type, ...error.handle, promptRequestID: this.requestID(value.jobID, attempt, "primary", value.execution.type), startedAt: this.now(), lastObservedAt: this.now() },
            updatedAt: this.now(),
          }))
        }
        await this.blockAmbiguous(current, {
          code: "launch_ambiguous",
          message,
          action: "Taskfeed will inspect the recorded provider request. Capacity remains reserved and the start is not replayed.",
        })
        return false
      }
      const preparationError = error instanceof PreAdmissionError
        ? new WorkspacePreparationError("execution_preflight", message, error.transient)
        : !admissionPossible
          ? new WorkspacePreparationError("execution_preflight", message, error instanceof GitHubError && error.retryable)
          : undefined
      if (preparationError) {
        await this.handleWorkspacePreparationFailure(current, preparationError, backend)
        this.addWarning(`Workspace preparation failed for ${current.taskKey}: ${message}`)
        const failed = await this.options.store.get(current.jobID)
        if (failed) await this.isolateJob(failed, () => this.publishBlocker(failed, backend))
        return false
      }
      await this.blockAmbiguous(current, {
        code: "launch_ambiguous",
        message,
        action: "Taskfeed will inspect the recorded provider request. Capacity remains reserved and the start is not replayed.",
      })
      this.addWarning(`Dispatch failed for ${current.taskKey}: ${message}`)
      return false
    }
  }

  private async initializePublication(job: Job, workspace: Workspace, backend: ReadyBackends): Promise<Job> {
    if (!backend.publisher.enabled) return job
    await this.verifyAdmission(job)
    const target = jobConversation(job)
    if (target.pullRequestURL) {
      const { publication } = job
      const head = publication?.headSHA ?? job.gate?.remoteHeadSHA
      if (!head) throw new Error("The associated pull request has no verified head")
      if (publication?.closedByTaskfeed || publication?.closePending) {
        await backend.publisher.setPullRequestOpen(publicationIdentity(job, workspace, head), true)
        job = await this.options.store.mutate(job.jobID, (current) => ({
          ...current, publication: { ...publication, closePending: undefined, closedByTaskfeed: undefined },
        }))
      }
      const pull = await backend.source.getPullRequest(target.repository, target.conversationNumber, { fresh: true })
      if (!pull || !matchesReviewPull(job, {
        pullRequestNumber: target.conversationNumber, pullRequestURL: target.pullRequestURL,
      }, pull) || pull.headSHA !== head || pull.state !== "open" || (publication?.status === "pending" && !pull.draft)) {
        throw new Error("Restore the associated pull request at its recorded head before retrying execution")
      }
      return job
    }

    const head = await backend.workspace.initialize(workspace, job.task.issueNumber, job.jobID)
    if (!head) {
      // Older attempts may already have local commits that are unsafe to push
      // before a successful completion. The candidate publisher will adopt them.
      if (job.attempts > 0 && job.publication?.status !== "pending") return job
      throw new Error("The assigned worktree does not contain a verified empty initialization commit")
    }
    if (job.publication?.status === "pending" && job.publication.headSHA && job.publication.headSHA !== head) {
      throw new Error("The assigned branch no longer points at the recorded initialization commit")
    }
    await this.requireLeader("record Taskfeed draft initialization")
    job = await this.options.store.mutate(job.jobID, (current) => ({
      ...current, publication: { status: "pending", branch: workspace.branch, baseBranch: workspace.baseBranch, headSHA: head },
    }))
    const result = await backend.publisher.publish({ ...publicationInput(job, workspace, head), initialize: true })
    if (result.status !== "published" || result.headSHA !== head || !result.pullRequestNumber || !result.pullRequestURL) {
      throw new WorkspacePreparationError("execution_preflight", result.error ?? "Could not confirm the initial draft pull request", result.retryable === true)
    }
    await this.requireLeader("record the verified draft pull request")
    return await this.options.store.mutate(job.jobID, (current) => {
      if (current.launch !== "preparing" || current.capacity?.token !== job.capacity?.token ||
          current.capacity?.generation !== job.capacity?.generation || current.cancellation) {
        throw new Refusal("Draft initialization no longer matches the reserved job")
      }
      return { ...current, publication: { ...result, status: "pending" } }
    })
  }

  private async closeJobPullRequest(job: Job, backend: ReadyBackends): Promise<void> {
    const publication = job.publication
    if (!job.workspace || !publication?.closePending || !publication.headSHA || !this.remoteAvailable() ||
        !this.retryAllowed(this.closeRetry, job.jobID)) return
    try {
      const closed = await backend.publisher.setPullRequestOpen(publicationIdentity(job, job.workspace, publication.headSHA), false)
      await this.options.store.mutate(job.jobID, (current) => current.revision !== job.revision || !current.publication?.closePending ? current : ({
        ...current,
        publication: { ...publication, ...closed, status: publication.status, closePending: undefined, closedByTaskfeed: closed ? true : undefined },
      }))
      this.closeRetry.delete(job.jobID)
    } catch (error) {
      this.recordRetry(this.closeRetry, job.jobID, error)
      this.addWarning(`Could not close the Taskfeed pull request for #${job.task.issueNumber}: ${errorMessage(error)}`)
    }
  }

  private requestPullClosure(job: Job): Partial<Job> {
    const target = jobConversation(job)
    const headSHA = job.publication?.headSHA ?? job.gate?.remoteHeadSHA
    if (!headSHA || (!target.pullRequestURL && job.publication?.status !== "pending")) return {}
    return { publication: {
      ...job.publication, status: job.publication?.status ?? "published", headSHA, closePending: true,
      pullRequestURL: target.pullRequestURL, pullRequestNumber: target.pullRequestURL ? target.conversationNumber : undefined,
    } }
  }

  private async prepareWorkspace(current: Job, backend: ReadyBackends): Promise<Job> {
    const config = backend.config.config
    const baseBranch = (backend.publisher.enabled ? config.publication.base_branch : undefined) ??
      config.workspace.base_branch ?? config.publication.base_branch
    const workspace = await backend.workspace.prepare({
      jobID: current.jobID,
      issueNumber: current.task.issueNumber,
      title: current.task.title,
      ...(baseBranch === undefined ? {} : { baseBranch }),
      ...(current.workspacePlan === undefined ? {} : { plan: current.workspacePlan }),
      onPlan: async (plan) => {
        await this.options.store.mutate(current.jobID, (value) => ({
          ...value,
          workspacePlan: plan,
          updatedAt: this.now(),
        }))
      },
    })
    return await this.options.store.mutate(current.jobID, (value) => ({
      ...value,
      workspace,
      workspacePlan: undefined,
      updatedAt: this.now(),
    }))
  }

  /**
   * A workspace preparation failure happens before any execution side effect.
   * It never consumes an implementation attempt: transient failures retry with
   * bounded backoff, permanent or exhausted ones block until explicit repair.
   */
  private async handleWorkspacePreparationFailure(
    current: Job,
    error: WorkspacePreparationError,
    backend: ReadyBackends,
  ): Promise<void> {
    const failures = (current.preparationFailures ?? 0) + 1
    if (!(await this.releaseCapacity(current))) {
      await this.markAmbiguous(current)
      await this.options.store.mutate(current.jobID, (value) =>
        transition(value, "blocked", "Workspace preparation failed and capacity release is unconfirmed", this.now(), {
          launch: undefined, launchAttempt: undefined,
          executionRef: null,
          preparationFailures: failures,
          capacity: current.capacity,
          blocker: {
            code: "release_unconfirmed",
            message: error.message,
            at: this.now(),
            action: "Inspect local capacity state before retrying.",
          },
          lastError: error.message,
        }),
      )
      return
    }
    const transient = error.transient && failures < MAX_WORKSPACE_PREPARATION_FAILURES
    const executionPreflight = error.code === "execution_preflight"
    const retryAt = transient
      ? this.now() + Math.min(3_600, backend.config.config.limits.retry_backoff_seconds * 2 ** (failures - 1)) * 1_000
      : undefined
    await this.options.store.mutate(current.jobID, (value) =>
      transition(value, transient || executionPreflight ? "failed" : "blocked", `Workspace preparation failed (${error.code})`, this.now(), {
        capacity: null,
        launch: undefined, launchAttempt: undefined,
        executionRef: null,
        preparationFailures: failures,
        retryAt,
        lastError: error.message,
        blocker: {
          code: executionPreflight ? "launch_failed" : transient ? "workspace_fetch_failed" : "workspace_preparation_failed",
          message: error.message,
          at: this.now(),
          action: transient
            ? `Taskfeed will retry automatically after backoff (preparation failure ${failures} of ${MAX_WORKSPACE_PREPARATION_FAILURES}).`
            : this.workspacePreparationAction(error),
        },
      }),
    )
  }

  private workspacePreparationAction(error: WorkspacePreparationError): string {
    if (error.code === "execution_preflight") {
      return "Correct the reported problem, then retry from the canonical checkout. No execution was admitted."
    }
    if (error.code === "base_unrecorded" || error.code === "workspace_conflict" || error.code === "base_mismatch") {
      return "Inspect the assigned branch and worktree manually. Taskfeed preserves the existing work and will not delete, rebase, merge or reset it."
    }
    if (error.code === "worktree_invalid") {
      return "Check the OpenCode worktree directory, permissions and the assigned branch, then retry explicitly. No execution was admitted."
    }
    return "Fix the configured remote, base branch, credentials or network access, then use /taskfeed resume on this issue or /taskfeed-resume-job in OpenCode. Taskfeed will not create execution from stale refs."
  }

  private async syncLabels(job: Job | undefined, backend: ReadyBackends): Promise<void> {
    if (!job || !this.remoteAvailable() || !this.retryAllowed(this.labelRetry, job.jobID)) return
    const target = jobConversation(job)
    const missingIssue = job.externalOutcome?.kind === "missing"
    let ready = job.labels.ready
    if (!missingIssue && job.status !== "queued" && job.status !== "discovered" &&
      ready.some((label) => backend.config.config.source.labels.includes(label)) && job.admission) {
      try {
        const live = await this.githubControls.authorizeJobReady(job, backend)
        if (!live || this.githubControls.readyEvidence(live) !== this.githubControls.readyEvidence(job.admission)) {
          ready = []
          await this.options.store.mutate(job.jobID, (current) => ({ ...current, labels: { ...current.labels, ready: [] } }))
        }
      } catch (error) {
        this.recordRetry(this.labelRetry, job.jobID, error)
        this.addWarning(`Could not verify ready labels for #${job.task.issueNumber}: ${errorMessage(error)}`)
        return
      }
    }
    const projection = {
      status: job.status,
      ready,
      applied: target.pullRequestURL && job.labels.pullApplied === undefined
        ? [...new Set([...job.labels.applied, ...job.labels.ready.filter((label) =>
          Object.values(backend.config.config.source.status_labels).includes(label))])]
        : job.labels.applied,
      labels: backend.config.config.source.status_labels,
      triggerLabels: backend.config.config.source.labels,
      ...(target.pullRequestURL ? { pullApplied: job.labels.pullApplied ?? [] } : {}),
    }
    const plan = labelPlan(projection)
    try {
      const operations = [
        { number: job.task.issueNumber, field: "applied" as const, labels: missingIssue ? undefined : plan },
        { number: target.conversationNumber, field: "pullApplied" as const, labels: plan.pull },
      ]
      for (const { number, field, labels: proposed } of operations) {
        const receipt = job.labels[field]
        if (!proposed || (receipt && !proposed.add.length && !proposed.remove.length)) continue
        let labels = proposed
        let previous = receipt ?? []
        if (field === "pullApplied") {
          const pull = await verifyConversation(job, target, backend)
          const owned = Object.values(projection.labels)
          previous = pull?.labels?.filter((label) => owned.includes(label)) ?? previous
          labels = labelPlan({ ...projection, pullApplied: previous }).pull!
        }
        if (labels.add.length || labels.remove.length) {
          await this.requireLeader("synchronize Taskfeed labels")
          await backend.source.applyLabels({
            repository: job.task.repository, issueNumber: number, add: labels.add, remove: labels.remove,
          })
        }
        await this.options.store.mutate(job.jobID, (current) => {
          const applied = new Set(previous)
          for (const label of labels.add) applied.add(label)
          for (const label of labels.remove) applied.delete(label)
          return {
            ...current, updatedAt: this.now(),
            labels: {
              ...current.labels, [field]: [...applied],
              ...(field === "applied" ? { ready: current.labels.ready.filter((label) => !labels.remove.includes(label)) } : {}),
            },
          }
        })
      }
      this.labelRetry.delete(job.jobID)
    } catch (error) {
      this.recordRetry(this.labelRetry, job.jobID, error)
      this.addWarning(`Label synchronization failed for #${job.task.issueNumber}: ${errorMessage(error)}`)
      this.options.logger.warn("label sync failed", { jobID: job.jobID, error: errorMessage(error) })
    }
  }

  private providerOutcomePatch(observation: ExecutionObservation): Pick<Job, "executionOutcome"> | Record<string, never> {
    if (!observation.executionOutcome) return {}
    return { executionOutcome: { ...observation.executionOutcome, at: this.now() } }
  }

  private async handleObservation(job: Job, observation: ExecutionObservation, backend: ReadyBackends): Promise<void> {
    const ref = job.executionRef
      ? {
          ...job.executionRef,
          ...(observation.sessionID ? { sessionID: observation.sessionID } : {}),
          ...(observation.runID ? { runID: observation.runID } : {}),
          ...(observation.runRevision !== undefined ? { runRevision: observation.runRevision } : {}),
          ...(observation.rootSessionID ? { rootSessionID: observation.rootSessionID } : {}),
          lastObservedAt: this.now(),
        }
      : null
    const withRef = (current: Job): Job => (ref ? { ...current, executionRef: ref, updatedAt: this.now() } : current)

    switch (observation.state) {
      case "running": {
        const reserved = await this.ensureObservationCapacity(job, "active")
        if (!reserved) {
          await this.blockAmbiguous(job, {
            code: "capacity_lost",
            message: "The provider reports active execution but Taskfeed could not reserve its capacity",
            action: "Inspect the existing execution and restore Taskfeed capacity ownership before continuing.",
          })
          return
        }
        job = reserved
        if (job.status === "starting" || job.status === "blocked") {
          await this.options.store.mutate(job.jobID, (current) =>
            transition(current, "running", "Execution is running", this.now(), {
              ...withRef(current),
              executionOutcome: undefined,
              waiting: undefined,
              blocker: null,
              lastError: undefined,
            }),
          )
        } else {
          await this.options.store.mutate(job.jobID, (current) => ({
            ...withRef(current),
            executionOutcome: undefined,
            waiting: undefined,
            ...(current.waiting ? { blocker: null, lastError: undefined } : {}),
          }))
        }
        return
      }
      case "waiting": {
        const reserved = await this.ensureObservationCapacity(job, "active")
        if (!reserved) {
          await this.blockAmbiguous(job, {
            code: "capacity_lost",
            message: "The provider is waiting but Taskfeed could not retain execution capacity",
            action: "Inspect the existing execution and restore Taskfeed capacity ownership before continuing.",
          })
          return
        }
        job = reserved
        const waiting = {
          scope: "execution" as const,
          code: observation.error?.code ?? "provider_waiting",
          message: observation.error?.message ?? "The provider is waiting for external input",
          since: job.waiting?.since ?? this.now(),
        }
        if (job.status === "starting" || job.status === "blocked") {
          await this.options.store.mutate(job.jobID, (current) =>
            transition(current, "running", waiting.message, this.now(), {
              ...withRef(current),
              executionOutcome: undefined,
              waiting,
              blocker: null,
              lastError: undefined,
            }),
          )
        } else {
          await this.options.store.mutate(job.jobID, (current) => ({
            ...withRef(current),
            executionOutcome: undefined,
            waiting,
            ...(current.blocker ? { blocker: null, lastError: undefined } : {}),
          }))
        }
        return
      }
      case "completed": {
        job = await this.options.store.mutate(job.jobID, (current) => ({
          ...withRef(current), ...this.providerOutcomePatch(observation), updatedAt: this.now(),
        }))
        await this.handleSuccessfulCompletion(job, observation, backend)
        return
      }
      case "cancelled": {
        await this.settle(job, "cancelled", observation.summary ?? "Execution provider cancelled the run", (current) => ({
          ...this.retireExecution(withRef(current)),
          ...this.requestPullClosure(current),
          ...this.providerOutcomePatch(observation),
          waiting: undefined,
          blocker: null,
          pendingDecision: null,
          gate: current.gate ? { ...current.gate, status: "stale" } : null,
        }))
        return
      }
      case "failed": {
        const message = observation.error?.message ?? "Execution failed"
        if (job.status === "failed") {
          if (!(await this.releaseCapacity(job))) {
            await this.blockReleaseUnconfirmed(job, "A confirmed failure could not release capacity")
            return
          }
          await this.options.store.mutate(job.jobID, (current) => this.retireFailedExecution(current))
          return
        }
        const retryable = job.attempts < backend.config.config.limits.max_attempts + job.extraAttemptsUsed
        await this.settle(job, "failed", message, (current) => ({
          ...this.retireExecution(withRef(current)),
          ...this.providerOutcomePatch(observation),
          waiting: undefined,
          ...((current.pendingDecision ?? current.reworkDecision) === undefined ? {
            gate: current.gate ? { ...current.gate, status: "stale" } : null,
          } : {
            pendingDecision: { ...(current.pendingDecision ?? current.reworkDecision)!, admission: undefined },
            gate: current.gate ? { ...current.gate, status: "changes_requested" } : null,
          }),
          recovery: { reason: message, summary: observation.summary },
          retryAt: retryable ? this.now() + backend.config.config.limits.retry_backoff_seconds * 1_000 : undefined,
          lastError: message,
          blocker: {
            code: observation.error?.code ?? "execution_failed",
            message,
            at: this.now(),
            ...(observation.error?.action ? { action: observation.error.action } : {}),
          },
        }))
        return
      }
      case "blocked": {
        const code = observation.error?.code ?? "execution_blocked"
        const message = observation.error?.message ?? "Execution is blocked"
        if (code === "permission_pending") {
          const reserved = await this.ensureObservationCapacity(job, "active")
          if (!reserved) {
            await this.blockAmbiguous(job, { code: "capacity_lost", message: "A provider permission is pending but execution capacity could not be reserved" })
            return
          }
          job = reserved
          const patch = {
            ...withRef(job),
            waiting: undefined,
            blocker: { code, message, at: this.now(), action: observation.error?.action },
            lastError: message,
          }
          await this.options.store.mutate(job.jobID, (current) =>
            current.status === "blocked" ? { ...current, ...patch, updatedAt: this.now() } : transition(current, "blocked", message, this.now(), patch),
          )
          return
        }
        if (observation.inactive === true) {
          await this.settle(job, "blocked", message, (current) => ({
            ...withRef(current),
            ...this.providerOutcomePatch(observation),
            waiting: undefined,
            ...((current.pendingDecision ?? current.reworkDecision) === undefined ? {} : {
              pendingDecision: { ...(current.pendingDecision ?? current.reworkDecision)!, admission: undefined },
              gate: current.gate ? { ...current.gate, status: "changes_requested" } : null,
            }),
            blocker: { code, message, at: this.now(), ...(observation.error?.action ? { action: observation.error.action } : {}) },
            lastError: message,
          }))
          return
        }
        const reserved = await this.ensureObservationCapacity(job, "ambiguous")
        if (!reserved) this.addWarning(`Could not reserve ambiguous execution capacity for ${job.taskKey}`)
        else job = reserved
        await this.blockAmbiguous(job, { code, message, action: observation.error?.action })
        return
      }
    }
  }

  private async handleSuccessfulCompletion(
    job: Job,
    observation: ExecutionObservation,
    backend: ReadyBackends,
  ): Promise<void> {
    if (!(await this.options.leader.isLeader())) return
    if (!job.completion) {
      job = await this.options.store.mutate(job.jobID, (current) => ({
        ...current,
        completion: {
          summary: (observation.summary ?? "").slice(0, 8_000),
          evidence: [...(observation.evidence ?? [])],
          ...(observation.noChanges ? { noChanges: true } : {}),
        },
        updatedAt: this.now(),
      }))
    }
    if (!(await this.releaseCapacity(job))) {
      await this.blockReleaseUnconfirmed(job, "Confirmed execution completed but capacity release is unconfirmed")
      return
    }
    job = (await this.options.store.get(job.jobID)) ?? job
    const workspace = job.workspace
    if (!backend.publisher.enabled && !jobConversation(job).pullRequestURL) {
      await this.settle(job, "completed", "Execution completed locally", {
        pendingDecision: null, blocker: null, lastError: undefined, publication: { status: "disabled" }, waiting: undefined,
      })
      return
    }
    if (!this.remoteAvailable()) return

    const previousCandidate = job.gate?.remoteHeadSHA ??
      (job.publication?.status === "published" ? job.publication.headSHA : undefined)
    let candidate = job.completion?.headSHA
    const fail = async (code: string, message: string, action?: string, retryable = false) => {
      await this.blockForPublication(job, { code, message, action }, {
        status: "failed", branch: workspace?.branch, headSHA: candidate, retryable,
      }, backend)
    }
    if (!workspace) {
      await fail("workspace_missing", "Execution completion has no recorded worktree")
      return
    }
    try {
      const state = await backend.workspace.state(workspace)
      const head = state.exists ? state.headSHA : await backend.workspace.candidateSHA?.(workspace)
      if (!head) {
        await fail("workspace_missing", "The assigned branch or worktree is unavailable")
        return
      }
      const baseline = previousCandidate ?? workspace.baseSHA
      const unchanged = head === baseline || await backend.workspace.sameTree(baseline, head)
      const exact = unchanged && previousCandidate ? previousCandidate : head
      if (!candidate && (previousCandidate || !unchanged)) {
        candidate = exact
        job = await this.options.store.mutate(job.jobID, (current) => ({
          ...current, completion: { ...current.completion!, headSHA: exact },
        }))
      }
      const dirty = state.trackedDirtyFiles ?? state.dirtyFiles
      if (dirty.length || (!previousCandidate && unchanged && state.dirtyFiles.length)) {
        await fail("dirty_worktree", "Execution left uncommitted files: " + redact((dirty.length ? dirty : state.dirtyFiles).slice(0, 10).join(", ")),
          "Commit the intended changes on the assigned branch and adopt the resulting candidate before requesting review.")
        return
      }
      if (candidate && candidate !== exact) {
        await fail("publication_head_changed", "The assigned branch moved after the candidate was saved",
          "Adopt the exact new commit to request fresh validation and review.")
        return
      }
      if (!previousCandidate && unchanged) {
        const settled = await this.settle(job, "completed", "Execution completed with no implementation changes", (current) => ({
          completion: { ...current.completion!, noChanges: true },
          ...this.requestPullClosure(current),
          blocker: null, lastError: undefined, gate: null, pendingDecision: null, waiting: undefined,
        }))
        const completed = settled && await this.options.store.get(job.jobID)
        if (completed) await this.closeJobPullRequest(completed, backend)
        return
      }
      if (observation.noChanges && !unchanged) {
        await fail("no_change_with_candidate", "The provider reported no changes but the assigned branch contains committed changes",
          "Inspect the assigned branch and verify the intended candidate before publishing.")
        return
      }
    } catch (error) {
      await fail("workspace_unavailable", "Taskfeed could not inspect the completed candidate: " + errorMessage(error),
        "Restore access to the assigned branch and continue publication.", true)
      return
    }
    if (!candidate || await this.verifyExternalStateBeforeDelivery(job, backend) || !(await this.options.leader.isLeader())) return
    const publication = await backend.publisher.publish({
      ...publicationInput(job, workspace, candidate),
      ...(job.publication?.status === "pending" ? { promoteDraft: true } : {}),
      ...(candidate === previousCandidate ? { refreshOnly: true } : {}),
    }).catch((error): PublicationResult => {
      this.rememberRemoteDeferral(error)
      return { status: "failed", error: errorMessage(error), retryable: error instanceof GitHubError && error.retryable,
        retryAt: error instanceof GitHubError ? error.retryAt : undefined }
    })
    if (publication.status !== "published" || !publication.pullRequestURL || !publication.headSHA) {
      if (publication.reason === "candidate_changed" && job.gate) {
        await this.invalidateReviewGate(job, job.gate, publication.error ?? "The review candidate changed", backend)
        return
      }
      await this.blockForPublication(job, {
        code: publication.status === "disabled" ? "publication_disabled" : "publication_failed",
        message: publication.error ?? "Taskfeed could not publish a remotely accessible review artifact",
        action: publication.reason === "secret_finding"
          ? "Inspect the flagged path and rule locally. Rotate any confirmed credential and remove it from outgoing history. Use an exact trusted exception for a verified synthetic fixture."
          : "Resolve the publication failure, then retry the saved candidate.",
      }, publication, backend)
      return
    }
    const gate = candidate === previousCandidate && job.gate?.status === "approved" ? job.gate : this.gateForFinalReview(job, {
      headSHA: candidate, remoteHeadSHA: publication.headSHA,
      pullRequestURL: publication.pullRequestURL, pullRequestNumber: publication.pullRequestNumber,
      summary: job.completion?.summary ?? "", evidence: job.completion?.evidence ?? [],
    })
    await this.finishReview(job, backend, {
      gate, publication, message: candidate === previousCandidate ? "Review continuation completed without changes" : "Review artifact published",
    })
  }

  private async finishReview(
    job: Job,
    backend: ReadyBackends,
    input: { gate: Gate; publication: NonNullable<Job["publication"]>; message: string },
  ): Promise<void> {
    const policy = job.deliveryPolicy ?? this.captureDeliveryPolicy(backend)
    const settled = await this.settle(job, "awaiting_approval", input.message, {
      gate: input.gate,
      publication: input.publication,
      deliveryPolicy: policy,
      pendingDecision: null,
      blocker: null,
      waiting: undefined,
      lastError: undefined,
    })
    if (!settled) return
    const awaiting = await this.options.store.mutate(job.jobID, (current) =>
      current.status === "awaiting_approval" && current.reworkDecision
        ? { ...current, reworkDecision: undefined, updatedAt: this.now() }
        : current,
    )
    if (awaiting.status !== "awaiting_approval") return
    if (policy.approval === "human") await this.publishGate(awaiting, backend)
    await this.syncLabels(awaiting, backend)
  }

  private async verifyExternalStateBeforeDelivery(job: Job, backend: ReadyBackends): Promise<boolean> {
    try {
      // Re-read immediately before publication; a stale tick observation must
      // not decide whether the saved candidate is still publishable.
      return await this.reconcileExternalState(job, backend, true)
    } catch (error) {
      this.rememberRemoteDeferral(error)
      const deferredUntil = error instanceof GitHubError && error.retryable ? error.retryAt : undefined
      await this.blockForPublication(job, {
        code: deferredUntil === undefined ? "external_state_unavailable" : "external_state_deferred",
        message: `GitHub state could not be verified before publication: ${errorMessage(error)}`,
        action: "Continue with the saved commit when GitHub is available.",
      }, { status: "failed", error: errorMessage(error), retryable: error instanceof GitHubError && error.retryable }, backend, deferredUntil)
      return true
    }
  }

  private captureDeliveryPolicy(backend: ReadyBackends): DeliveryPolicy {
    return {
      approval: backend.config.config.approvals.mode,
      merge: backend.config.config.delivery.mode,
      ...(backend.config.config.delivery.integration_agent === undefined
        ? {}
        : { integrationAgent: backend.config.config.delivery.integration_agent }),
      capturedAt: this.now(),
    }
  }

  private integrationActive(job: Job): boolean {
    return job.integration?.status === "admitting" || job.integration?.status === "running"
  }

  private effectivePolicy(job: Job, backend: ReadyBackends): DeliveryPolicy {
    const snapshot = job.deliveryPolicy ?? this.captureDeliveryPolicy(backend)
    const approval = snapshot.approval === "autonomous" && backend.config.config.approvals.mode === "autonomous"
      ? "autonomous" : "human"
    const merge = snapshot.merge === "autonomous" && backend.config.config.delivery.mode === "autonomous"
      ? "autonomous" : "manual"
    const integrationAgent = snapshot.integrationAgent
    return {
      ...snapshot,
      approval,
      merge,
      ...(integrationAgent === undefined ? {} : { integrationAgent }),
    }
  }

  private async reconcileDelivery(job: Job, backend: ReadyBackends, enabled: boolean): Promise<void> {
    if (this.integrationActive(job)) {
      await this.observeAgentRun(job, backend)
      return
    }
    if (job.status === "awaiting_approval" && job.pendingDecision) {
      await this.resumePendingDecision(job, backend)
      return
    }
    if (!this.remoteAvailable() || !backend.delivery || !job.workspace || !job.gate || !job.publication) return
    const policy = this.effectivePolicy(job, backend)
    if (!job.deliveryPolicy) {
      job = await this.options.store.mutate(job.jobID, (current) => ({ ...current, deliveryPolicy: policy, updatedAt: this.now() }))
    }
    const gate = job.gate
    if (!gate) return
    if (!gate.pullRequestNumber || !gate.pullRequestURL) {
      await this.deliveryBlock(job, "delivery_unavailable", "The review gate has no verified pull request")
      return
    }
    const baseBranch = job.publication?.baseBranch ?? job.workspace?.baseBranch ?? backend.config.config.publication.base_branch
    if (!baseBranch) {
      await this.deliveryBlock(job, "delivery_unavailable", "The recorded pull request has no verified target branch")
      return
    }
    if (this.now() < (this.deliveryPollAt.get(job.jobID) ?? 0)) return
    this.deliveryPollAt.set(job.jobID, this.now() + backend.config.config.scheduler.poll_interval_seconds * 1_000)
    const target = {
      repository: job.task.repository,
      number: gate.pullRequestNumber,
      branch: job.workspace!.branch,
      baseBranch,
      headSHA: gate.remoteHeadSHA,
    }
    let observed
    try {
      observed = await backend.delivery.inspect(target)
    } catch (error) {
      this.rememberRemoteDeferral(error)
      this.addWarning(`Delivery inspection failed for ${job.taskKey}: ${errorMessage(error)}`)
      return
    }
    if (observed.kind === "merged") {
      await this.cleanupMergedWorkspace(job, backend)
      await this.settle(job, "completed", `GitHub merged pull request #${target.number}`, {
        blocker: null, lastError: undefined, waiting: undefined, integration: undefined,
        gate: { ...gate, status: "approved" },
        publication: job.publication ? { ...job.publication, mergeCommitSHA: observed.sha, mergedAt: observed.at } : job.publication,
        externalOutcome: { kind: "merged", message: `Merged ${observed.sha} into ${target.baseBranch}` },
      })
      return
    }
    if (observed.kind === "closed" || observed.kind === "stale" || observed.kind === "draft") {
      await this.deliveryBlock(job, `delivery_${observed.kind}`, `Pull request #${target.number} is ${observed.kind}`)
      return
    }
    if (gate.status === "open") {
      if (policy.approval === "human") {
        if (gate.commentID !== undefined) await this.pollDecisions(job, backend)
        return
      }
      if (!enabled) return
      await this.startAgentRun(job, backend, "approval", gate.remoteHeadSHA)
      return
    }
    if (gate.status !== "approved") return
    if (job.status === "awaiting_approval") {
      job = await this.options.store.mutate(job.jobID, (current) =>
        transition(current, "integrating", "Approval accepted", this.now(), { waiting: undefined, blocker: null, lastError: undefined }),
      )
    }
    if (policy.merge === "manual") {
      await this.deliveryWait(job, "waiting_for_merge", "Waiting for the authorized merge")
      return
    }
    if (observed.kind === "behind" || observed.kind === "conflict") {
      if (!policy.integrationAgent) {
        await this.deliveryBlock(job, "integration_required",
          observed.kind === "behind"
            ? "The pull request must include the latest target before merge; configure an integration agent or update the branch manually."
            : "The pull request has merge conflicts; configure an integration agent or resolve them manually.")
        return
      }
      if ((job.candidateHistory?.length ?? 0) >= backend.config.config.limits.max_feedback_iterations) {
        await this.deliveryBlock(job, "integration_loop", "The candidate changed too many times during integration")
        return
      }
      const baseSHA = observed.kind === "behind" ? observed.baseSHA : undefined
      if (job.integration?.verified?.candidateSHA === gate.remoteHeadSHA &&
          (baseSHA === undefined || job.integration.verified.baseSHA === baseSHA)) return
      if (!enabled) return
      await this.startAgentRun(job, backend, "integration", gate.remoteHeadSHA, baseSHA)
      return
    }
    if (observed.kind !== "ready") {
      await this.deliveryWait(job, "waiting_for_checks", "GitHub is waiting for required checks or reviews")
      return
    }
    if (policy.integrationAgent && job.integration?.verified?.candidateSHA !== gate.remoteHeadSHA) {
      if (!enabled) return
      await this.startAgentRun(job, backend, "integration", gate.remoteHeadSHA)
      return
    }
    await this.mergeApproved(job, backend, target, gate)
  }

  private integrationJobID(job: Job, purpose: "approval" | "integration"): string {
    return `${job.jobID}-${purpose}`
  }

  private async startAgentRun(
    job: Job,
    backend: ReadyBackends,
    purpose: "approval" | "integration",
    candidateSHA: string,
    baseSHA?: string,
  ): Promise<void> {
    const policy = this.effectivePolicy(job, backend)
    const agent = policy.integrationAgent
    if (!agent) {
      await this.deliveryBlock(job, "integration_agent_missing", "This delivery mode requires a configured integration agent")
      return
    }
    if (job.capacity || this.integrationActive(job) || !job.workspace || !job.gate) return
    const workspace = job.workspace
    const state = await backend.workspace.state(workspace)
    if (!state.exists || !state.clean || state.headSHA !== candidateSHA) {
      await this.deliveryBlock(job, "integration_workspace", "The integration agent requires the assigned worktree at the exact candidate")
      return
    }
    const task = await this.loadTask(job, backend)
    let context
    try {
      // Delivery resolves the configured integration agent lazily at the assigned
      // worktree so an existing job can use an agent added after its admission.
      context = await backend.executors.agent.validate({
        name: agent,
        directory: workspace.directory,
        ...(job.executionContext === undefined ? {} : { expected: job.executionContext }),
      })
    } catch (error) {
      await this.deliveryBlock(job, "integration_agent_unavailable", `The configured integration agent is unavailable: ${errorMessage(error)}`)
      return
    }
    const capacity = await this.acquire(job, "active")
    if (!capacity) return
    const attempt = (job.candidateHistory?.length ?? 0) + 1
    const requestID = this.requestID(job.jobID, attempt, purpose, "agent")
    const jobID = this.integrationJobID(job, purpose)
    const baseBranch = job.publication?.baseBranch ?? workspace.baseBranch ?? backend.config.config.publication.base_branch
    if (!baseBranch) {
      await this.releaseCapacity(job)
      await this.deliveryBlock(job, "delivery_unavailable", "The recorded pull request has no verified target branch")
      return
    }
    const prompt = purpose === "approval"
      ? approvalPrompt({
          repository: job.task.repository,
          pullRequestNumber: job.gate.pullRequestNumber ?? job.publication?.pullRequestNumber ?? 0,
          baseBranch,
          candidateSHA,
          title: job.task.title,
        })
      : integrationPrompt({
          repository: job.task.repository,
          pullRequestNumber: job.gate.pullRequestNumber ?? job.publication?.pullRequestNumber ?? 0,
          baseBranch,
          candidateSHA,
          title: job.task.title,
        })
    let current = await this.options.store.mutate(job.jobID, (value) => ({
      ...value,
      integration: {
        agent,
        purpose,
        candidateSHA,
        ...(baseSHA === undefined ? {} : { baseSHA }),
        requestID,
        executionRef: { mode: "agent" as const, startedAt: this.now() },
        ...(context === undefined ? {} : { context }),
        status: "admitting" as const,
        startedAt: this.now(),
        updatedAt: this.now(),
      },
      waiting: undefined,
      blocker: null,
      lastError: undefined,
      updatedAt: this.now(),
    }))
    try {
      const started = await withTimeout(
        backend.executors.agent.start({
          jobID,
          task,
          workspace,
          execution: { type: "agent", name: agent },
          prompt,
          attempt,
          requestID,
          ...(context === undefined ? {} : { context }),
          readOnly: purpose === "approval",
          verifyAdmission: () => this.verifyAdmission(current, { integrationRequestID: requestID }),
        }),
        PROVIDER_TIMEOUT_MS,
        "Integration agent start",
      )
      current = await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === requestID ? {
        ...value,
        integration: {
          ...value.integration,
          status: "running",
          executionRef: { mode: "agent", ...started, startedAt: value.integration.startedAt, lastObservedAt: this.now() },
          updatedAt: this.now(),
        },
      } : value)
    } catch (error) {
      if (error instanceof PreAdmissionError) {
        await this.releaseCapacity(current)
        await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === requestID
          ? { ...value, integration: { ...value.integration, status: "failed" }, updatedAt: this.now() } : value)
        await this.deliveryBlock(job, "integration_admission", errorMessage(error))
        return
      }
      const handle = error instanceof ExecutionAdmissionError ? error.handle : undefined
      if (handle) {
        current = await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === requestID ? {
          ...value,
          integration: {
            ...value.integration,
            status: "running",
            executionRef: { mode: "agent", ...handle, startedAt: value.integration.startedAt, lastObservedAt: this.now() },
            updatedAt: this.now(),
          },
        } : value)
      }
      await this.blockAmbiguous(current, {
        code: "integration_admission_unknown",
        message: `The integration agent may have started: ${errorMessage(error)}`,
        action: "Inspect the integration session. Capacity remains reserved and the request will not be replayed.",
      })
    }
  }

  private async observeAgentRun(job: Job, backend: ReadyBackends): Promise<void> {
    const integration = job.integration
    if (!integration || !job.workspace) return
    const executor = backend.executors.agent
    const workspace = job.workspace
    const attempt = (job.candidateHistory?.length ?? 0) + 1
    let current = job
    if (integration.status === "admitting" || !integration.executionRef.promptMessageID) {
      const recovery = await withTimeout(executor.recover({
        jobID: this.integrationJobID(job, integration.purpose),
        workspace,
        attempt,
        requestID: integration.requestID,
      }), PROVIDER_TIMEOUT_MS, "Integration agent lookup")
      if (recovery.kind === "not_admitted") {
        await this.releaseCapacity(current)
        await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === integration.requestID
          ? { ...value, integration: { ...value.integration, status: "failed" }, updatedAt: this.now() } : value)
        await this.deliveryBlock(job, "integration_not_admitted", "The integration agent confirmed that it was never admitted")
        return
      }
      if (recovery.kind === "unknown") {
        await this.blockAmbiguous(job, {
          code: "integration_unknown",
          message: recovery.message,
          action: "Inspect the integration session. Capacity remains reserved and the request will not be replayed.",
        })
        return
      }
      current = await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === integration.requestID ? {
        ...value,
        integration: {
          ...value.integration,
          status: "running",
          executionRef: { mode: "agent", ...recovery.handle, startedAt: value.integration.startedAt, lastObservedAt: this.now() },
          updatedAt: this.now(),
        },
      } : value)
    }
    const ref = current.integration!.executionRef
    const observation = await withTimeout(executor.inspect({
      jobID: this.integrationJobID(job, integration.purpose),
      attempt,
      sessionID: ref.sessionID,
      promptMessageID: ref.promptMessageID,
      workspaceDirectory: workspace.directory,
    }), PROVIDER_TIMEOUT_MS, "Integration agent inspection")
    if (observation.state === "waiting") {
      const reserved = await this.ensureObservationCapacity(current, "active")
      if (reserved) {
        await this.options.store.mutate(job.jobID, (value) => ({
          ...value,
          waiting: { scope: "execution", code: observation.error?.code ?? "integration_waiting", message: observation.error?.message ?? "The integration agent is waiting", since: value.waiting?.since ?? this.now() },
          blocker: null,
          lastError: undefined,
          updatedAt: this.now(),
        }))
      }
      return
    }
    if (observation.state === "running") {
      const timeoutMs = backend.config.config.limits.execution_timeout_seconds * 1_000
      if (integration.startedAt !== undefined && this.now() - integration.startedAt > timeoutMs) {
        await this.timeoutAgentRun(current, backend)
        return
      }
      await this.options.store.mutate(job.jobID, (value) => ({
        ...value,
        waiting: undefined,
        ...(value.blocker ? { blocker: null, lastError: undefined } : {}),
        updatedAt: this.now(),
      }))
      return
    }
    if (observation.state === "blocked") {
      if (observation.error?.code === "permission_pending") {
        await this.ensureObservationCapacity(current, "active")
        await this.options.store.mutate(job.jobID, (value) => ({
          ...value,
          blocker: { code: "permission_pending", message: observation.error?.message ?? "A permission is pending", at: this.now(), action: observation.error?.action },
          lastError: observation.error?.message,
          updatedAt: this.now(),
        }))
        return
      }
      await this.blockAmbiguous(current, {
        code: observation.error?.code ?? "integration_blocked",
        message: observation.error?.message ?? "The integration agent is blocked",
        action: observation.error?.action,
      })
      return
    }
    if (observation.state === "failed" || observation.state === "cancelled") {
      await this.releaseCapacity(current)
      await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === integration.requestID
        ? { ...value, integration: { ...value.integration, status: "failed" }, updatedAt: this.now() } : value)
      await this.deliveryBlock(job, "integration_failed", observation.error?.message ?? `The integration agent was ${observation.state}`)
      return
    }
    await this.releaseCapacity(current)
    await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === integration.requestID
      ? { ...value, integration: { ...value.integration, status: "completed", result: { ...value.integration.result, headSHA: value.integration.candidateSHA } }, updatedAt: this.now() } : value)
    if (integration.purpose === "approval") {
      await this.finishApprovalRun(current, observation, backend)
    } else {
      await this.finishIntegrationRun(current, observation, backend)
    }
  }

  private async timeoutAgentRun(job: Job, backend: ReadyBackends): Promise<void> {
    const integration = job.integration
    const workspace = job.workspace
    if (!integration || !workspace) return
    const executor = backend.executors.agent
    const reference = {
      jobID: this.integrationJobID(job, integration.purpose),
      attempt: (job.candidateHistory?.length ?? 0) + 1,
      sessionID: integration.executionRef.sessionID,
      promptMessageID: integration.executionRef.promptMessageID,
      workspaceDirectory: workspace.directory,
    }
    let confirmed = false
    if ((this.integrationCancelAt.get(job.jobID) ?? 0) <= this.now()) {
      this.integrationCancelAt.set(job.jobID, this.now() + CANCEL_RETRY_MS)
      try {
        confirmed = (await withTimeout(
          executor.cancel(reference),
          PROVIDER_TIMEOUT_MS,
          "Integration timeout cancellation",
        )).confirmed
      } catch {
        confirmed = false
      }
    }
    if (!confirmed) {
      try {
        confirmed = this.provesInactive(await withTimeout(
          executor.inspect(reference),
          PROVIDER_TIMEOUT_MS,
          "Integration timeout inspection",
        ))
      } catch {
        confirmed = false
      }
    }
    if (!confirmed) {
      await this.blockAmbiguous(job, {
        code: "integration_timeout_unconfirmed",
        message: "The integration agent exceeded its timeout and did not confirm cancellation.",
        action: "Inspect the integration session. Capacity remains reserved and the request will not be replayed.",
      })
      return
    }
    this.integrationCancelAt.delete(job.jobID)
    await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === integration.requestID
      ? { ...value, integration: { ...value.integration, status: "failed" }, updatedAt: this.now() } : value)
    await this.deliveryBlock(job, "integration_timeout", "The integration agent exceeded its configured timeout.")
  }

  private async finishApprovalRun(job: Job, observation: ExecutionObservation, backend: ReadyBackends): Promise<void> {
    const integration = job.integration
    const gate = job.gate
    if (!integration || !gate) return
    let result: { headSHA?: unknown; decision?: unknown; rationale?: unknown } | undefined
    try {
      result = JSON.parse(observation.summary ?? "") as typeof result
    } catch {
      result = undefined
    }
    if (!result || result.headSHA !== integration.candidateSHA ||
        (result.decision !== "approve" && result.decision !== "changes_requested") ||
        typeof result.rationale !== "string" || result.rationale.trim().length === 0) {
      await this.deliveryBlock(job, "approval_invalid", "The integration agent did not provide a valid approval for the exact candidate")
      return
    }
    // Accepting an agent approval is a pre-mutation decision: verify the exact
    // candidate live instead of trusting this tick's observation.
    const pull = await backend.source.getPullRequest(job.task.repository, gate.pullRequestNumber!, { fresh: true })
    if (!pull || pull.state !== "open" || pull.headSHA !== integration.candidateSHA || pull.url !== gate.pullRequestURL) {
      await this.deliveryBlock(job, "approval_stale", "The candidate changed before the integration agent's approval was accepted")
      return
    }
    const rationale = redact(String(result.rationale)).slice(0, 1_000)
    const decision = result.decision === "approve" ? "approved" : "changes_requested"
    await this.options.store.mutate(job.jobID, (value) => {
      if (value.integration?.requestID !== integration.requestID) return value
      const nextGate: Gate = { ...gate, status: decision, decidedBy: `agent:${integration.agent}`, decidedAt: this.now(), decisionRequestID: integration.requestID }
      return value.status === "awaiting_approval"
        ? transition(value, "integrating", "Integration agent approved the candidate", this.now(), {
            gate: nextGate,
            integration: { ...value.integration!, result: { decision, rationale } },
            waiting: undefined, blocker: null, lastError: undefined,
          })
        : { ...value, gate: nextGate, integration: { ...value.integration!, result: { decision, rationale } }, updatedAt: this.now() }
    })
    if (decision === "changes_requested") {
      await this.beginRework(job, backend, rationale)
    }
  }

  private async finishIntegrationRun(job: Job, observation: ExecutionObservation, backend: ReadyBackends): Promise<void> {
    const integration = job.integration
    const gate = job.gate
    if (!integration || !gate || !job.workspace) return
    const state = await backend.workspace.state(job.workspace)
    if (!state.exists || !state.clean || !state.headSHA) {
      await this.deliveryBlock(job, "integration_dirty", "The integration agent left the worktree dirty or missing")
      return
    }
    const head = state.headSHA
    if (head === integration.candidateSHA) {
      await this.options.store.mutate(job.jobID, (value) => value.integration?.requestID === integration.requestID ? {
        ...value,
        integration: {
          ...value.integration,
          status: "completed",
          result: { ...value.integration.result, headSHA: head, preserved: true },
          verified: {
            candidateSHA: head,
            baseSHA: integration.baseSHA ?? value.workspace?.baseSHA ?? head,
            outcome: "ready",
            at: this.now(),
          },
        },
        waiting: undefined,
        blocker: null,
        lastError: undefined,
        updatedAt: this.now(),
      } : value)
      return
    }
    const baseBranch = job.publication?.baseBranch ?? job.workspace.baseBranch ?? backend.config.config.publication.base_branch
    if (!baseBranch) {
      await this.deliveryBlock(job, "delivery_unavailable", "The recorded pull request has no verified target branch")
      return
    }
    const preserved = await backend.workspace.verifyCleanBaseMerge?.(job.workspace, integration.candidateSHA, baseBranch).catch(() => undefined)
    if ((job.candidateHistory?.length ?? 0) >= backend.config.config.limits.max_feedback_iterations) {
      await this.deliveryBlock(job, "integration_loop", "The candidate changed too many times during integration")
      return
    }
    const summary = preserved ? "Integrated the target branch; the approved implementation was preserved." : "Integration changed the approved candidate."
    const publication = await backend.publisher.publish({
      ...publicationInput(job, job.workspace, head), summary, evidence: observation.evidence ?? [],
    }).catch((error): PublicationResult => ({ status: "failed", error: errorMessage(error), retryable: error instanceof GitHubError && error.retryable }))
    if (publication.status !== "published" || !publication.headSHA) {
      await this.deliveryBlock(job, "publication_failed", publication.error ?? "Could not publish the integration result")
      return
    }
    if (preserved) {
      await this.options.store.mutate(job.jobID, (value) => {
        if (value.integration?.requestID !== integration.requestID) return value
        return {
          ...value,
          completion: value.completion ? { ...value.completion, headSHA: head } : value.completion,
          publication,
          gate: {
            ...gate,
            remoteHeadSHA: publication.headSHA!,
            preservation: { baseSHA: preserved.baseSHA, candidateSHA: head, verifiedAt: this.now() },
          },
          integration: {
            ...value.integration,
            status: "completed",
            result: { ...value.integration.result, headSHA: head, preserved: true },
            verified: { candidateSHA: publication.headSHA!, baseSHA: preserved.baseSHA, outcome: "preserved", at: this.now() },
          },
          waiting: undefined,
          blocker: null,
          lastError: undefined,
          updatedAt: this.now(),
        }
      })
      return
    }
    const nextGate = this.gateForFinalReview(job, {
      headSHA: head,
      remoteHeadSHA: publication.headSHA,
      pullRequestURL: publication.pullRequestURL!,
      pullRequestNumber: publication.pullRequestNumber,
      summary,
      evidence: observation.evidence ?? [],
    })
    const policy = this.effectivePolicy(job, backend)
    await this.options.store.mutate(job.jobID, (value) => {
      if (value.integration?.requestID !== integration.requestID) return value
      return transition(value, "awaiting_approval", "Integration changed the approved candidate", this.now(), {
        candidateHistory: value.completion ? [...(value.candidateHistory ?? []), {
          at: this.now(), completion: value.completion, gate: value.gate, publication: value.publication,
        }] : value.candidateHistory,
        completion: value.completion ? { ...value.completion, headSHA: head } : value.completion,
        publication,
        gate: nextGate,
        deliveryPolicy: policy,
        integration: { ...value.integration, status: "completed", result: { ...value.integration.result, headSHA: head, preserved: false } },
        waiting: undefined,
        blocker: null,
        pendingDecision: null,
        lastError: undefined,
      })
    })
    if (policy.approval === "human") {
      const awaiting = await this.options.store.get(job.jobID)
      if (awaiting) await this.publishGate(awaiting, backend)
    }
  }

  private async mergeApproved(
    job: Job,
    backend: ReadyBackends,
    target: { repository: string; number: number; branch: string; baseBranch: string; headSHA: string },
    gate: Gate,
  ): Promise<void> {
    if (!backend.delivery) return
    if (!gate.pullRequestNumber || gate.status !== "approved") return
    if (gate.commitSHA !== gate.remoteHeadSHA && !gate.preservation) {
      await this.deliveryBlock(job, "approval_stale", "The approved candidate was not verified after integration")
      return
    }
    await this.options.store.mutate(job.jobID, (value) => ({ ...value, waiting: { scope: "delivery", code: "merge_requested", message: "Merge requested", since: this.now() }, updatedAt: this.now() }))
    try {
      await backend.delivery.merge(target, async () => {
        await this.requireLeader("merge an approved candidate")
        const latest = await this.options.store.get(job.jobID)
        const live = await this.options.provider.get()
        const settings = await this.options.store.settings()
        const policy = latest ? this.effectivePolicy(latest, backend) : undefined
        if (live.kind !== "ready" || live.backends.config.repository !== target.repository ||
            !live.backends.config.config.publication.enabled || live.backends.config.config.delivery.mode !== "autonomous" ||
            !(settings.enabledOverride ?? live.backends.config.config.scheduler.enabled) || settings.paused ||
            latest?.status !== "integrating" || latest.cancellation || latest.pendingDecision || latest.capacity ||
            this.integrationActive(latest!) || !policy || policy.merge !== "autonomous" ||
            latest.gate?.id !== gate.id || latest.gate.status !== "approved" ||
            latest.gate.remoteHeadSHA !== target.headSHA || latest.publication?.pullRequestNumber !== target.number) {
          throw new Refusal("Delivery authorization or the approved candidate changed before merge")
        }
        await currentArtifact(latest, latest.gate, backend)
      })
    } catch (error) {
      await this.deliveryWait(job, "merge_uncertain", `Merge was not confirmed: ${errorMessage(error)}`)
    }
  }

  private async cleanupMergedWorkspace(job: Job, backend: ReadyBackends): Promise<void> {
    if (!job.workspace) return
    try {
      await backend.workspace.cleanup(job.workspace)
    } catch (error) {
      this.options.logger.warn("merged worktree cleanup was skipped", { jobID: job.jobID, error: errorMessage(error) })
    }
  }

  private async deliveryWait(job: Job, code: string, message: string): Promise<void> {
    await this.options.store.mutate(job.jobID, (current) => {
      if (current.waiting?.code === code) return current
      return { ...current, waiting: { scope: "delivery", code, message, since: this.now() }, updatedAt: this.now() }
    })
  }

  private async deliveryBlock(job: Job, code: string, message: string): Promise<void> {
    const safe = redact(message)
    if (job.capacity && !(await this.releaseCapacity(job))) {
      await this.blockReleaseUnconfirmed(job, safe)
      return
    }
    await this.options.store.mutate(job.jobID, (current) => {
      const blocker = { code, message: safe, at: this.now(), action: "Inspect the pull request and continue the existing delivery." }
      if (isTerminal(current.status)) return { ...current, blocker, lastError: safe, updatedAt: this.now() }
      if (current.status === "blocked") return { ...current, blocker, lastError: safe, waiting: undefined, updatedAt: this.now() }
      return transition(current, "blocked", safe, this.now(), { blocker, lastError: safe, waiting: undefined })
    })
  }

  private gateForFinalReview(
    job: Job,
    input: {
      headSHA: string
      remoteHeadSHA: string
      pullRequestURL: string
      pullRequestNumber?: number
      summary: string
      evidence: readonly ExecutionEvidence[]
    },
  ): Gate {
    if (job.gate?.status === "open" && job.gate.remoteHeadSHA === input.remoteHeadSHA && job.gate.pullRequestURL === input.pullRequestURL) {
      return job.gate
    }
    return {
      id: this.gateID(job, `${input.remoteHeadSHA}:${job.feedbackIterations}:${job.revision}`),
      createdAt: this.now(),
      revision: job.revision + 1,
      commitSHA: input.headSHA,
      remoteHeadSHA: input.remoteHeadSHA,
      pullRequestNumber: input.pullRequestNumber,
      pullRequestURL: input.pullRequestURL,
      commentConversationNumber: input.pullRequestNumber,
      summary: input.summary,
      evidence: [...input.evidence],
      status: "open",
    }
  }

  private gateID(job: Job, discriminator: string): string {
    return `gate_${stableHash(`${job.jobID}\0${discriminator}`, 24)}`
  }

  private requestID(jobID: string, attempt: number, kind: string, mode: "agent" | "workflow" = "workflow"): string {
    if (mode === "workflow") return `tf:${jobID}:${attempt}:${kind}`
    return `msg_tf-${stableHash(`${jobID}\0${attempt}\0${kind}`, 32)}`
  }

  private deliveryRetryAt(jobID: string, failures: number, retryable: boolean): number | undefined {
    if (!retryable || failures > 5) return undefined
    const jitter = Number.parseInt(stableHash(`${jobID}:${failures}`, 6), 16) % 1_000
    return this.now() + 5_000 * 2 ** (failures - 1) + jitter
  }

  private async blockForPublication(
    job: Job,
    blocker: { code: string; message: string; action?: string },
    publication: PublicationResult | NonNullable<Job["publication"]>,
    backend: ReadyBackends,
    deferredUntil?: number,
  ): Promise<void> {
    deferredUntil ??= publication.retryAt
    if (deferredUntil !== undefined && deferredUntil <= this.now()) deferredUntil = undefined
    const failures = (job.completion?.failures ?? 0) + Number(deferredUntil === undefined)
    const temporary = publication.retryable === true
    const completion = job.completion ? {
      ...job.completion,
      failures,
      retryAt: deferredUntil ?? this.deliveryRetryAt(job.jobID, failures, temporary),
    } : undefined
    blocker = {
      ...blocker,
      action: completion?.retryAt !== undefined
        ? deferredUntil !== undefined
          ? `GitHub-dependent work is deferred until ${new Date(completion.retryAt).toISOString()}; Taskfeed will retry the saved completion automatically.`
          : `Automatic publication retry ${failures} of 5 scheduled for ${new Date(completion.retryAt).toISOString()}.`
        : temporary
          ? `Automatic publication retries exhausted after ${failures} failures. ${blocker.action ?? "Inspect GitHub and retry publication."}`
          : blocker.action,
    }
    await this.options.store.mutate(job.jobID, (current) => {
      const patch = {
        capacity: null,
        publication: current.publication?.pullRequestNumber ? { ...current.publication, reason: publication.reason, error: publication.error } : publication,
        completion,
        blocker: { ...blocker, at: this.now() },
        lastError: blocker.message,
      } satisfies Partial<Job>
      if (current.status === "blocked") return { ...current, ...patch, updatedAt: this.now() }
      return transition(current, "blocked", blocker.message, this.now(), patch)
    })
    const blocked = await this.options.store.get(job.jobID)
    if (blocked) await this.syncLabels(blocked, backend)
  }

  private async publishGate(job: Job, backend: ReadyBackends, force = false): Promise<boolean> {
    let gate = job.gate
    if (!this.remoteAvailable() || job.status !== "awaiting_approval" || job.pendingDecision ||
        !gate || gate.status !== "open" || !(await this.options.leader.isLeader())) return false
    const target = jobConversation(job)
    if (!target.pullRequestURL || target.conversationNumber !== gate.pullRequestNumber) return false
    const relocate = gate.commentConversationNumber !== target.conversationNumber
    const failure = relocate ? undefined : gate.noticeFailure
    if (!force && failure && (failure.retryAt === undefined || failure.retryAt > this.now())) return false
    if (!relocate && gate.commentID !== undefined && !force && !failure) return false
    try {
      if (relocate) {
        const previous = gate
        const replacement: Gate = {
          ...gate,
          id: this.gateID(job, `conversation:${gate.id}:${target.conversationNumber}`),
          revision: gate.revision + 1,
          createdAt: this.now(),
          commentID: undefined,
          commentConversationNumber: target.conversationNumber,
          noticeFailure: undefined,
        }
        const current = await this.options.store.mutate(job.jobID, (value) =>
          value.status === "awaiting_approval" && !value.pendingDecision &&
          value.gate?.id === previous.id && value.gate.status === "open"
            ? { ...value, gate: replacement, updatedAt: this.now() }
            : value,
        )
        if (current.gate?.id !== replacement.id || current.gate.status !== "open") return true
        gate = current.gate
      }
      await currentArtifact(job, gate, backend)
      if (!(await this.options.leader.isLeader())) return true
      const published = await backend.source.upsertComment({
        ...target,
        marker: gateMarker(gate.id),
        body: gateComment({
          job,
          gate,
          summary: gate.summary ?? "No summary supplied.",
          evidence: gate.evidence ?? [],
        }),
      })
      const notice = gate
      await this.options.store.mutate(job.jobID, (current) => ({
        ...current,
        gate: current.gate?.id === notice.id && current.gate.revision === notice.revision
          ? { ...current.gate, commentID: published.commentID, noticeFailure: undefined }
          : current.gate,
        updatedAt: this.now(),
      }))
    } catch (error) {
      if (error instanceof DecisionError && error.code === "artifact_changed") {
        await this.invalidateReviewGate(job, gate, error.message, backend)
        return true
      }
      this.rememberRemoteDeferral(error)
      const attempts = (failure?.attempts ?? 0) + 1
      const message = redact(errorMessage(error))
      const retryAt = error instanceof GitHubError && error.retryAt !== undefined
        ? error.retryAt
        : this.deliveryRetryAt(job.jobID, attempts, error instanceof GitHubError && error.retryable)
      const notice = gate
      await this.options.store.mutate(job.jobID, (current) => ({
        ...current,
        gate: current.gate?.id === notice.id && current.gate.revision === notice.revision
          ? { ...current.gate, noticeFailure: { attempts, error: message, retryAt } }
          : current.gate,
      }))
      this.addWarning(`Could not publish approval request for #${job.task.issueNumber}: ${message}`)
    }
    return true
  }

  private async pollDecisions(job: Job, backend: ReadyBackends): Promise<void> {
    if (!this.remoteAvailable() || !(await this.options.leader.isLeader())) return
    const gate = job.gate
    if (job.pendingDecision || !gate || gate.status !== "open" || gate.commentID === undefined) return
    const target = jobConversation(job)
    if (!target.pullRequestURL || gate.commentConversationNumber !== target.conversationNumber) return
    if (this.approvalReadsThisTick.has(job.jobID)) return
    const now = this.now()
    const last = this.decisionPollAt.get(job.jobID) ?? 0
    const pollIntervalMs = Math.min(this.decisionPollMs, 60_000, backend.config.config.scheduler.poll_interval_seconds * 1_000)
    if (now - last < pollIntervalMs) return
    this.decisionPollAt.set(job.jobID, now)
    this.approvalReadsThisTick.add(job.jobID)
    let comments: readonly DecisionComment[]
    try {
      comments = await backend.source.readDecisions({ ...target, since: gate.createdAt }, "approval")
    } catch (error) {
      this.addWarning(`Could not read approval comments: ${errorMessage(error)}`)
      return
    }
    const authorizedUsers = backend.config.config.approvals.authorized_users.map((user) => user.toLowerCase())
    for (const comment of comments) {
      try {
        const command = parseApprovalComment(comment)
        if (!command || command.gateID !== gate.id || command.revision !== gate.revision ||
            comment.createdAt !== comment.updatedAt || !authorizedUsers.includes(comment.author.toLowerCase())) continue
        const live = await backend.source.getComment(target.repository, target.conversationNumber, comment.id)
        if (!live || live.createdAt !== comment.createdAt || live.updatedAt !== comment.updatedAt ||
            live.author !== comment.author || live.body !== comment.body) {
          throw new DecisionError("edited", "The decision comment changed or was deleted during validation.")
        }
        const artifact = await currentArtifact(job, gate, backend)
        const validated = validateDecision({
          job,
          gate,
          comment: live,
          authorizedUsers,
          currentPullRequest: artifact.pull,
        })
        if (!(await this.options.leader.isLeader())) return
        this.lastMeaningfulActivityAt = now
        const decidedGate: Gate = {
          ...gate,
          status: validated.decision.kind === "approved" ? "approved" : "changes_requested",
          decidedBy: comment.author,
          decidedAt: now,
          decisionCommentID: comment.id,
          decisionCommentConversationNumber: target.conversationNumber,
          decisionCommentUpdatedAt: comment.updatedAt,
        }
        if (validated.decision.kind === "approved") {
          await this.finalizeApproval(job, decidedGate, backend)
          return
        }
        if (job.feedbackIterations >= backend.config.config.limits.max_feedback_iterations) {
          this.addWarning(`Feedback limit reached for #${job.task.issueNumber}; decision was not accepted`)
          return
        }
        const updated = await this.options.store.mutate(job.jobID, (current) => ({
          ...current,
          gate: decidedGate,
          pendingDecision: {
            source: "human",
            kind: "changes_requested",
            feedback: validated.decision.feedback,
            gateID: gate.id,
            gateRevision: gate.revision,
            commentID: comment.id,
            commentConversationNumber: target.conversationNumber,
            receivedAt: now,
            commentAuthor: comment.author,
            commentBodyHash: stableHash(comment.body, 64),
            reviewedSHA: artifact.pull.headSHA,
          },
          updatedAt: now,
        }))
        await this.admitRework(updated, backend)
        return
      } catch (error) {
        if (error instanceof DecisionError) {
          if (error.code === "artifact_changed") {
            await this.invalidateReviewGate(job, gate, error.message, backend)
            return
          }
          if (!["unauthorized", "malformed", "duplicate", "edited"].includes(error.code)) {
            this.addWarning(`Rejected decision on #${job.task.issueNumber}: ${error.message}`)
          }
          continue
        }
        this.addWarning(`Approval validation failed: ${errorMessage(error)}`)
        return
      }
    }
  }

  private async invalidateReviewGate(job: Job, gate: Gate, reason: string, backend: ReadyBackends): Promise<void> {
    this.options.logger.info("invalidated review artifact", { jobID: job.jobID, gateID: gate.id, reason })
    const released = await this.releaseCapacity(job)
    await this.options.store.mutate(job.jobID, (current) => {
      const patch = {
        gate: { ...gate, status: "stale" as const },
        pendingDecision: null,
        capacity: released ? null : current.capacity,
        waiting: undefined,
        blocker: released
          ? { code: "review_artifact_changed", message: reason, at: this.now(), action: "Review the current worktree and pull request, then start a fresh review or retry explicitly." }
          : { code: "capacity_release_unconfirmed", message: `Taskfeed could not confirm release of this job's capacity slot (${reason})`, at: this.now(), action: "Inspect local Taskfeed capacity state, then retry." },
        lastError: reason,
      } satisfies Partial<Job>
      if (current.status === "blocked") return { ...current, ...patch, updatedAt: this.now() }
      return transition(current, "blocked", "Review artifact changed", this.now(), patch)
    })
    const blocked = await this.options.store.get(job.jobID)
    if (blocked) await this.syncLabels(blocked, backend)
  }

  private async finalizeApproval(job: Job, gate: Gate, backend: ReadyBackends): Promise<void> {
    try {
      await currentArtifact(job, gate, backend)
    } catch (error) {
      if (error instanceof DecisionError) {
        await this.invalidateReviewGate(job, gate, error.message, backend)
      } else {
        this.addWarning(`Could not recheck approval artifact: ${errorMessage(error)}`)
      }
      return
    }
    await this.options.store.mutate(job.jobID, (current) => {
      const patch = {
        gate: { ...gate, status: "approved" as const },
        pendingDecision: null,
        blocker: null,
        waiting: undefined,
        lastError: undefined,
      } satisfies Partial<Job>
      if (current.status === "awaiting_approval") return transition(current, "integrating", "Approval accepted", this.now(), patch)
      return { ...current, ...patch, updatedAt: this.now() }
    })
    this.deliveryPollAt.delete(job.jobID)
  }

  private async resumePendingDecision(job: Job, backend: ReadyBackends): Promise<void> {
    const decision = job.pendingDecision
    const gate = job.gate
    if (!decision || !gate) return
    if (job.status === "blocked" && !decision.admission && job.blocker?.code === "workflow_blocked") return
    if (decision.admission) {
      await this.recoverAdmittedRework(job, backend)
      return
    }
    if (!this.retryAllowed(this.executionRetry, job.jobID)) return
    if (decision.source === "human" && !this.remoteAvailable()) return
    if (!job.workspace || (decision.source === "human" && !decision.commentID)) {
      await this.blockAmbiguous(job, { code: "workspace_missing", message: "An admitted external decision has no recorded worktree", action: "Inspect local Taskfeed state." })
      return
    }
    await this.admitRework(job, backend)
  }

  private async verifyHumanFeedback(job: Job, gate: Gate, decision: NonNullable<Job["pendingDecision"]>, backend: ReadyBackends): Promise<void> {
    const number = decision.commentConversationNumber ?? job.task.issueNumber
    if (!decision.commentID || decision.gateID !== gate.id || decision.gateRevision !== gate.revision ||
        (number !== job.task.issueNumber && number !== jobConversation(job).conversationNumber)) {
      throw new DecisionError("artifact_changed", "The saved feedback does not match the recorded gate and conversation.")
    }
    const original = await backend.source.getComment(job.task.repository, number, decision.commentID)
    if (!original || original.createdAt !== original.updatedAt ||
        (decision.commentAuthor !== undefined && original.author !== decision.commentAuthor) ||
        (decision.commentBodyHash !== undefined && stableHash(original.body, 64) !== decision.commentBodyHash) ||
        !backend.config.config.approvals.authorized_users.some((user) => user.toLowerCase() === original.author.toLowerCase())) {
      throw new DecisionError("artifact_changed", "The original review comment was deleted, edited or is no longer authorized.")
    }
    const artifact = await currentArtifact(job, gate, backend)
    if (decision.reviewedSHA !== undefined && decision.reviewedSHA !== artifact.pull.headSHA) {
      throw new DecisionError("artifact_changed", "The reviewed pull request changed before the decision could be forwarded.")
    }
  }

  private async admitRework(job: Job, backend: ReadyBackends): Promise<void> {
    const decision = job.pendingDecision
    if (!decision || !job.workspace) return
    if (job.feedbackIterations >= backend.config.config.limits.max_feedback_iterations) {
      await this.deliveryBlock(job, "feedback_limit", "The configured review feedback limit was reached")
      return
    }
    const workspace = job.workspace
    if (!job.capacity) {
      const acquired = await this.acquire(job, "active")
      if (!acquired) return
      job = (await this.options.store.get(job.jobID)) ?? job
    }
    let context
    try {
      context = await this.executorFor(backend, job).validate({
        name: job.execution.name,
        directory: workspace.directory,
        ...(job.executionContext === undefined ? {} : { expected: job.executionContext }),
      })
    } catch (error) {
      await this.releaseCapacity(job)
      await this.deliveryBlock(job, "rework_unavailable", `The configured execution is unavailable: ${errorMessage(error)}`)
      return
    }
    const gate = job.gate
    let task: IssueTask
    try {
      task = await this.loadTask(job, backend)
      if (decision.source === "human" && gate) {
        await this.verifyHumanFeedback(job, gate, decision, backend)
      }
    } catch (error) {
      if (gate && error instanceof DecisionError) {
        await this.invalidateReviewGate(job, gate, error.message, backend)
      } else {
        await this.releaseCapacity(job)
        this.recordRetry(this.executionRetry, job.jobID, error)
        this.addWarning(`Could not verify review feedback: ${errorMessage(error)}`)
      }
      return
    }
    const decisionKey = `${decision.gateID}:${decision.gateRevision}:${decision.commentID ?? stableHash(decision.feedback, 16)}`
    const requestID = this.requestID(job.jobID, job.attempts, `decision:${stableHash(decisionKey, 16)}`, job.execution.type)
    const admittedAt = this.now()
    let current = await this.options.store.mutate(job.jobID, (value) => ({
      ...value,
      ...(context === undefined ? {} : { executionContext: context }),
      pendingDecision: value.pendingDecision ? {
        ...value.pendingDecision,
        admission: {
          requestID,
          startedAt: admittedAt,
          ...(value.executionRef?.sessionID === undefined ? {} : { sessionID: value.executionRef.sessionID }),
        },
      } : value.pendingDecision,
      updatedAt: admittedAt,
    }))
    const prompt = taskPrompt(task, { feedback: decision.feedback, recovery: this.recoveryInstructions(current, task) })
    try {
      const started = await withTimeout(
        this.executorFor(backend, current).continue!({
          jobID: current.jobID,
          task,
          workspace,
          execution: current.execution,
          sessionID: current.executionRef?.sessionID,
          runID: current.executionRef?.runID,
          prompt,
          requestID,
          attempt: current.attempts,
          ...(context === undefined ? {} : { context }),
          verifyAdmission: () => this.verifyAdmission(current, { decisionRequestID: requestID }),
        }),
        PROVIDER_TIMEOUT_MS,
        "Review continuation",
      )
      const previous = current.executionRef
      await this.options.store.mutate(job.jobID, (value) => {
        if (value.pendingDecision?.admission?.requestID !== requestID) return value
        return transition(value, "running", "Review feedback forwarded", this.now(), {
          executionRef: { mode: value.execution.type, ...started, startedAt: this.now(), lastObservedAt: this.now() },
          executionHistory: previous ? [...value.executionHistory, previous].slice(-20) : value.executionHistory,
          gate: value.gate ? { ...value.gate, status: "changes_requested" } : null,
          pendingDecision: null,
          ...(value.pendingDecision === null ? {} : {
            reworkDecision: { ...value.pendingDecision, admission: undefined },
          }),
          completion: undefined,
          executionOutcome: undefined,
          feedbackIterations: value.feedbackIterations + 1,
          blocker: null,
          waiting: undefined,
          lastError: undefined,
        })
      })
      this.executionRetry.delete(job.jobID)
    } catch (error) {
      if (error instanceof PreAdmissionError) {
        this.recordRetry(this.executionRetry, job.jobID, error)
        await this.releaseCapacity(current)
        await this.options.store.mutate(job.jobID, (value) => ({
          ...value,
          pendingDecision: value.pendingDecision ? { ...value.pendingDecision, admission: undefined } : null,
          updatedAt: this.now(),
        }))
        await this.deliveryBlock(job, "rework_rejected", `The provider rejected the continuation before admission: ${errorMessage(error)}`)
        return
      }
      await this.blockAmbiguous(current, {
        code: "rework_admission_unknown",
        message: `The review continuation may have been admitted: ${errorMessage(error)}`,
        action: "Taskfeed will reconcile the recorded request. Capacity remains reserved and the continuation is not replayed.",
      })
    }
  }

  private async recoverAdmittedRework(job: Job, backend: ReadyBackends): Promise<void> {
    const decision = job.pendingDecision
    if (!decision?.admission || !job.workspace) return
    if (!this.retryAllowed(this.executionRetry, job.jobID)) return
    let objective: string | undefined
    try {
      const task = await this.loadTask(job, backend)
      objective = taskPrompt(task, { feedback: decision.feedback, recovery: this.recoveryInstructions(job, task) })
    } catch (error) {
      this.options.logger.warn("Could not reload review feedback for recovery; reconciling from the run inventory only", {
        jobID: job.jobID,
        error: errorMessage(error),
      })
    }
    const recovery = await withTimeout(
      this.executorFor(backend, job).recover({
        jobID: job.jobID,
        workspace: job.workspace,
        attempt: job.attempts,
        requestID: decision.admission.requestID,
        workflowID: job.execution.type === "workflow" ? job.execution.name : undefined,
        ...(objective === undefined ? {} : { objective }),
      }),
      PROVIDER_TIMEOUT_MS,
      "Review continuation recovery",
    )
    if (recovery.kind === "not_admitted") {
      this.executionRetry.delete(job.jobID)
      if (!(await this.releaseCapacity(job))) {
        await this.blockReleaseUnconfirmed(job, "Confirmed rework rejection could not release capacity")
        return
      }
      const cleared = await this.options.store.mutate(job.jobID, (value) => ({
        ...value,
        pendingDecision: value.pendingDecision ? { ...value.pendingDecision, admission: undefined } : null,
        updatedAt: this.now(),
      }))
      await this.resumePendingDecision(cleared, backend)
      return
    }
    if (recovery.kind === "unknown") {
      this.recordRetry(this.executionRetry, job.jobID, new Error(recovery.message))
      await this.blockAmbiguous(job, { code: "rework_unknown", message: recovery.message, action: "Inspect the provider; capacity remains reserved and the request is not replayed." })
      return
    }
    this.executionRetry.delete(job.jobID)
    const previous = job.executionRef
    await this.options.store.mutate(job.jobID, (value) => {
      if (value.pendingDecision?.admission?.requestID !== decision.admission!.requestID) return value
      return transition(value, "running", "Recovered the admitted review continuation", this.now(), {
        executionRef: { mode: value.execution.type, ...recovery.handle, startedAt: this.now(), lastObservedAt: this.now() },
        executionHistory: previous ? [...value.executionHistory, previous].slice(-20) : value.executionHistory,
        gate: value.gate ? { ...value.gate, status: "changes_requested" } : null,
        pendingDecision: null,
        ...(value.pendingDecision === null ? {} : {
          reworkDecision: { ...value.pendingDecision, admission: undefined },
        }),
        completion: undefined,
        executionOutcome: undefined,
        feedbackIterations: value.feedbackIterations + 1,
        blocker: null,
        waiting: undefined,
        lastError: undefined,
      })
    })
  }

  private async beginRework(job: Job, backend: ReadyBackends, feedback: string): Promise<void> {
    const gate = job.gate
    if (!gate) return
    const updated = await this.options.store.mutate(job.jobID, (current) => ({
      ...current,
      gate: { ...gate, status: "changes_requested" },
      pendingDecision: {
        source: "agent",
        kind: "changes_requested",
        feedback,
        gateID: gate.id,
        gateRevision: gate.revision,
        receivedAt: this.now(),
        reviewedSHA: gate.remoteHeadSHA,
      },
      updatedAt: this.now(),
    }))
    await this.admitRework(updated, backend)
  }

  /**
   * Routine GitHub external-state reads are only needed while a job owns a
   * remote decision, a live execution, or an obligation. Starting and running
   * executions still observe issue state so an external close or deletion can
   * stop the provider. Settled failures without an associated pull request and
   * idle blocked jobs are observed locally; dispatch and explicit controls
   * re-read remote state before any consequential action.
   */
  private needsExternalReconciliation(job: Job): boolean {
    if (isTerminal(job.status)) return false
    if (job.status === "starting" || job.status === "running") return true
    if (job.pendingDecision) return true
    if (job.status === "awaiting_approval" || job.status === "integrating") return true
    if (job.status === "queued") return true
    if (job.status === "failed") {
      // A pre-gate draft is recorded on the publication, so the failed branch
      // must observe it even before a review gate associates a pull request.
      return Boolean(job.capacity || job.completion || job.integration || job.publication?.closePending ||
        job.gate?.pullRequestNumber || job.publication?.pullRequestNumber || job.retryAt !== undefined ||
        job.blocker?.code === "capacity_release_unconfirmed")
    }
    if (job.status === "blocked") {
      return Boolean(job.capacity || job.gate?.pullRequestNumber || job.publication?.closePending ||
        job.completion || job.blocker?.code === "recovery")
    }
    return Boolean(job.gate?.pullRequestNumber || job.publication?.pullRequestURL)
  }

  private async reconcileExternalState(job: Job, backend: ReadyBackends, fresh = false): Promise<boolean> {
    this.assertRemoteAvailable()
    const issue = await backend.source.getIssueState(job.task, fresh ? { fresh: true } : undefined)
    // A missing issue has no durable GitHub target. Settle locally before any
    // pull-request lookup so a deleted issue is never reported as merged.
    if (issue.state === "missing") {
      await this.settleExternalOutcome(job, backend, {
        kind: "missing",
        message: `GitHub issue #${job.task.issueNumber} is missing or deleted. Worktree changes and execution history were retained.`,
      })
      return true
    }
    await this.refreshPriority(job, issue.labels)
    const gate = job.gate
    if (gate?.pullRequestNumber && gate.remoteHeadSHA) {
      const pull = await backend.source.getPullRequest(
        job.task.repository,
        gate.pullRequestNumber,
        fresh ? { fresh: true } : undefined,
      )
      const associated = pull && matchesReviewPull(job, gate, pull)
      if (associated && pull.state === "merged" && pull.headSHA === gate.remoteHeadSHA &&
          job.status !== "queued" && job.status !== "discovered") {
        await this.settleExternalOutcome(job, backend, {
          kind: "merged",
          message: `GitHub PR #${pull.number} was merged externally at reviewed head ${pull.headSHA}. The previous review gate is closed. Worktree changes and execution history were retained.`,
        })
        return true
      }
      if (issue.state === "open" && !job.pendingDecision?.admission &&
          (job.status === "awaiting_approval" || job.status === "integrating" || job.completion) &&
          (!associated || pull.state !== "open" ||
            ((job.status === "awaiting_approval" || job.status === "integrating") && gate.status === "approved" && pull.headSHA !== gate.remoteHeadSHA))) {
        const reason = associated
          ? `PR #${pull.number} is ${pull.state} at ${pull.headSHA}; the saved review requires the open pull request at ${gate.remoteHeadSHA}.`
          : `Could not verify the associated PR #${gate.pullRequestNumber} and worktree branch.`
        if (job.blocker?.code !== "review_artifact_changed" || job.blocker.message !== reason) {
          await this.invalidateReviewGate(job, gate, reason, backend)
        }
        return true
      }
    }
    if (issue.state === "open") return false
    await this.settleExternalOutcome(job, backend, {
      kind: issue.state,
      message: `GitHub issue #${job.task.issueNumber} is ${issue.state}. Worktree changes and execution history were retained.`,
    })
    return true
  }

  private async settleExternalOutcome(job: Job, backend: ReadyBackends, outcome: ExternalOutcome): Promise<void> {
    if (!job.pendingDecision?.admission && !job.executionRef && job.launch === "admitting") {
      const resolved = await this.resolveExecution(job, backend)
      if (resolved.kind === "found" && await this.options.leader.isLeader()) {
        job = await this.options.store.mutate(job.jobID, (current) => ({ ...current, executionRef: resolved.ref }))
      }
    }
    if (job.pendingDecision?.admission || (!job.executionRef && job.launch === "admitting")) {
      await this.blockAmbiguous(job, {
        code: "external_outcome_admission_unconfirmed",
        message: outcome.message,
        action: "Inspect the original provider request and verify its admission before releasing capacity.",
      }, { externalOutcome: outcome })
      return
    }
    await this.cancel(job.jobID, outcome)
  }

  private async publishBlocker(job: Job, backend: ReadyBackends): Promise<void> {
    if (!this.remoteAvailable() || !this.retryAllowed(this.blockerRetry, job.jobID) ||
        job.waiting || job.retryAt !== undefined || job.completion?.retryAt !== undefined ||
        (job.status !== "blocked" && job.status !== "failed" && !job.blocker)) return
    const target = jobConversation(job)
    if (!target.pullRequestURL && (job.externalOutcome || job.blocker?.code === "publication_disabled")) return
    const body = target.pullRequestURL
      ? redact(blockerComment(job))
      : "Taskfeed needs maintainer intervention to continue. See the Taskfeed dashboard for the blocker and recovery instructions."
    const hash = stableHash(`${target.conversationNumber}\0${body}`, 64)
    if (job.blockerCommentHash === hash || !(await this.options.leader.isLeader())) return
    try {
      await verifyConversation(job, target, backend)
      await this.requireLeader("publish a GitHub blocker")
      await backend.source.upsertComment({
        ...target,
        marker: `<!-- taskfeed:blocker:${job.jobID} -->`,
        body,
      })
      this.blockerRetry.delete(job.jobID)
      await this.options.store.mutate(job.jobID, (current) => ({ ...current, blockerCommentHash: hash }))
    } catch (error) {
      this.recordRetry(this.blockerRetry, job.jobID, error)
      this.addWarning(`Could not publish blocker for #${job.task.issueNumber}: ${errorMessage(error)}`)
    }
  }

  private async publishResult(
    job: Job,
    backend: ReadyBackends,
  ): Promise<void> {
    const gate = job.gate
    if (!this.remoteAvailable() || !this.retryAllowed(this.resultRetry, job.jobID)) return
    const noChange = job.status === "completed" && job.completion?.noChanges && !gate &&
      job.publication?.status !== "disabled" && job.externalOutcome === undefined && !job.publication?.closePending
    const target = noChange ? { repository: job.task.repository, conversationNumber: job.task.issueNumber, pullRequestURL: undefined } : jobConversation(job)
    if (!noChange && (gate?.status !== "approved" || !gate.decidedBy || job.resultCommentID !== undefined || !target.pullRequestURL)) return
    const body = noChange ? "Taskfeed completed this task without implementation changes."
      : resultComment({ ...gate!, decidedBy: gate!.decidedBy! })
    const hash = stableHash(`${target.conversationNumber}\0${body}`, 64)
    if (job.resultCommentHash === hash || !(await this.options.leader.isLeader())) return
    try {
      await verifyConversation(job, target, backend)
      await this.requireLeader("publish a GitHub review result")
      await backend.source.upsertComment({
        ...target,
        marker: resultMarker(job.jobID),
        body,
      })
      this.resultRetry.delete(job.jobID)
      await this.options.store.mutate(job.jobID, (current) => ({
        ...current,
        resultCommentHash: hash,
      }))
    } catch (error) {
      this.recordRetry(this.resultRetry, job.jobID, error)
      this.addWarning(`Could not publish result for #${job.task.issueNumber}: ${errorMessage(error)}`)
    }
  }
}
