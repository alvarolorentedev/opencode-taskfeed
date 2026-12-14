import { change, createJob, executionSelection, type Artifact, type CommandReceipt, type Intake, type Job } from "./job.js"
import { ActionError, PreAdmissionError } from "./ports.js"
import type { Delivery, MergeResult } from "./ports.js"
import { conflictPrompt, pullRevisionPatch, reviewJob, type PullObservation } from "./review.js"
import { stableHash } from "../util/ids.js"
export { ActionError, type Delivery, type MergeResult } from "./ports.js"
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
  requestID(job: Job): string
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
  save(before: Job, after: Job, limit?: number): boolean
  assertCurrent(job: Job): void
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

export class Scheduler {
  lastPoll: number | null = null
  lastSuccess: number | null = null
  error: string | null = null
  private nextPoll = 0
  private failures = 0
  private observation?: Observation
  private readonly working = new Set<string>()
  constructor(private readonly options: {
    store: SchedulerStore; project: string; source: TaskSource; workspace: WorkspacePort; delivery: Delivery;
    execution: (selection: Job["selection"]) => ExecutionProvider; id: () => string; clock: () => number;
    policy: () => SchedulePolicy; report: (error: unknown) => string; wake?: () => void
  }) {}

  refresh() { this.nextPoll = 0 }
  requestEarlyPoll() { if (this.failures === 0) this.nextPoll = 0 }
  private save(job: Job, patch: Partial<Job>, limit?: number): Job | undefined {
    const next = change(job, this.options.clock(), patch)
    if (!this.options.store.save(job, next, limit)) return undefined
    if (next.phase !== job.phase && next.phase !== "executing") { this.options.wake?.(); if (next.phase === "review") this.requestEarlyPoll() }
    return next
  }
  private due(job: Job): boolean {
    return job.health?.kind !== "blocked" && (!job.retry || job.retry.due <= this.options.clock())
  }

  private backoff(failures: number, until = 0): number {
    return Math.max(until, this.options.clock() + Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6)))
  }

  private failure(job: Job, error: unknown, patch: Partial<Job> = {}, deliveryStatus?: "ready" | "uncertain") {
    const policy = this.options.policy()
    const failures = (job.retry?.failures ?? 0) + 1
    const retry = error instanceof ActionError && error.retryable && failures < policy.attempts
    const message = this.options.report(error)
    const healthMessage = !retry && deliveryStatus ? `${message} Automatic retries are exhausted. Inspect the PR merge state; if it is still open and unmerged, use /taskfeed retry to resume the authorized operation.` : message
    const code = deliveryStatus ? `merge_${deliveryStatus === "ready" ? "deferred" : deliveryStatus}` : retry ? "retry_scheduled" : "action_failed"
    this.save(job, {
      ...patch,
      ...(deliveryStatus === undefined ? {} : { pendingDelivery: job.pendingDelivery ? { ...job.pendingDelivery, status: deliveryStatus } : undefined }),
      ...(deliveryStatus !== undefined && !retry ? { reviewWindow: undefined, reviewNotice: undefined } : {}),
      health: { kind: retry ? "backoff" : "blocked", code, message: healthMessage },
      retry: retry ? { failures, due: this.backoff(failures, error.retryAt) } : undefined,
      retryEligibleAt: this.options.clock(),
    })
  }

  private rejectCommand(job: Job, message: string, receipt?: CommandReceipt, renewReview = false): Job | undefined {
    const commandReceipts = receipt && !job.commandReceipts?.some((item) => item.id === receipt.id)
      ? [...(job.commandReceipts ?? []), receipt] : job.commandReceipts
    const rejected = `Rejected command: ${message}`
    const health = job.health?.message.split("\n").includes(rejected) ? job.health : job.health
      ? { ...job.health, message: `${job.health.message}\n${rejected}` } : { kind: "waiting" as const, code: "command_rejected", message }
    return this.save(job, { ...(commandReceipts ? { commandReceipts } : {}), ...(health === job.health ? {} : { health }),
      ...(renewReview && job.phase === "review" ? { reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined } : {}) })
  }

  async poll(policy: SchedulePolicy) {
    if (this.nextPoll > this.options.clock()) return false
    const { source, store } = this.options
    const jobs = store.jobs()
    if (!policy.enabled && !jobs.some((job) => job.phase !== "done")) return false
    this.lastPoll = this.options.clock()
    this.nextPoll = this.lastPoll + policy.pollMs
    this.error = null
    try {
      const observed = await source.observe(jobs, policy.enabled)
      this.observation = observed
      const acknowledge = observed.acknowledgeCommand
      const reject = (job: Job, id: string, message: string, receipt?: CommandReceipt, renewReview = false) => this.rejectCommand(job, message, receipt, renewReview) && acknowledge?.(id)
      for (const rejection of observed.rejections ?? []) {
        const job = store.get(rejection.jobID); if (job) reject(job, rejection.id, rejection.message, rejection.receipt, rejection.renewReview && job.phase === "review"); else acknowledge?.(rejection.id)
      }
      for (const control of observed.controls) {
        let job = store.get(control.jobID)
        if (!job || job.controls.includes(control.id) || job.commandReceipts?.some((item) => item.id === control.id)) {
          acknowledge?.(control.id)
          continue
        }
        if (control.receipt) {
          if (control.receipt.generation !== job.operationGeneration) {
            reject(job, control.id, "This command belongs to an earlier Taskfeed operation and was not applied.", control.receipt)
            continue
          }
          if (source.authorizeControl && !await source.authorizeControl(job, control.action, control.receipt)) {
            reject(job, control.id, "The command changed or no longer applies to the current Taskfeed operation. Post a new command after the current status is shown.", control.receipt)
            continue
          }
          job = store.get(job.id)
          if (!job) continue
          if (job.operationGeneration !== control.receipt.generation) {
            reject(job, control.id, "This command belongs to an earlier Taskfeed operation and was not applied.", control.receipt)
            continue
          }
          store.assertCurrent(job)
        }
        const applied = this.control(job, control.action, control.id, control.receipt)
        const handled = store.get(job.id)
        if (applied || !handled || handled.controls.includes(control.id) || handled.commandReceipts?.some((item) => item.id === control.id)) {
          acknowledge?.(control.id)
        }
      }
      for (const candidate of observed.ready) {
        try { await this.enqueue(candidate) }
        catch (error) {
          this.error = this.options.report(error)
          if (error instanceof ActionError && error.retryable) throw error
          if (error instanceof ActionError) acknowledge?.(candidate.authorization.id)
          continue
        }
        acknowledge?.(candidate.authorization.id)
      }
      this.failures = 0
      this.lastSuccess = this.options.clock()
      return true
    } catch (error) {
      this.error = this.options.report(error)
      this.nextPoll = error instanceof ActionError && error.retryable
        ? Math.max(this.nextPoll, this.backoff(++this.failures, error.retryAt))
        : this.lastPoll + policy.pollMs
      return false
    }
  }

  async enqueue(candidate: Intake) {
    const { source, store } = this.options
    const existing = store.jobs().find((job) => job.issue.key === candidate.issue.key)
    if (existing) {
      if (existing.phase !== "queued" || existing.artifact || existing.health?.code !== "command_rejected" || !candidate.authorization.command) return
      const id = candidate.authorization.id
      if (existing.commandReceipts?.some((receipt) => receipt.id === id)) return
      let intake: Intake
      try { intake = await source.authorize(candidate) }
      catch (error) {
        if (error instanceof ActionError && !error.retryable && !this.rejectCommand(existing, error.message, {
          id, action: "start", actor: candidate.authorization.actor, actorID: candidate.authorization.command.actorID,
          at: candidate.authorization.at, bodyHash: candidate.authorization.command.bodyHash, generation: existing.operationGeneration,
        })) throw new ActionError("The rejected start command could not be saved", true)
        throw error
      }
      const command = intake.authorization.command
      if (!command) return
      const receipt = { id, action: "start" as const, actor: intake.authorization.actor, actorID: command.actorID,
        at: intake.authorization.at, bodyHash: command.bodyHash, generation: existing.operationGeneration + 1 }
      const retried = this.save(existing, { authorization: intake.authorization, operationGeneration: existing.operationGeneration + 1,
        operationStartedAt: intake.authorization.at, retryEligibleAt: undefined,
        commandReceipts: [...(existing.commandReceipts ?? []), receipt], health: undefined, retry: undefined })
      if (retried) store.assertCurrent(retried)
      return retried
    }
    if (store.seen(candidate.issue.key)) return
    const policy = this.options.policy()
    let intake: Intake
    try { intake = await source.authorize(candidate) }
    catch (error) {
      if (error instanceof ActionError && !error.retryable && candidate.authorization.command) {
        const rejected = createJob(candidate, { id: this.options.id(), project: this.options.project, now: this.options.clock(),
          selection: policy.selection, publication: policy.publication })
        const blocked = { ...rejected, health: { kind: "blocked" as const, code: "command_rejected", message: error.message } }
        if (!store.insert(blocked)) throw new ActionError("The rejected start command could not be saved", true)
        store.assertCurrent(blocked)
      }
      throw error
    }
    const job = createJob(intake, {
      id: this.options.id(), project: this.options.project, now: this.options.clock(),
      selection: policy.selection, publication: policy.publication,
    })
    if (!store.insert(job)) return
    store.assertCurrent(job)
    return job
  }

  async tick(): Promise<void> {
    const policy = this.options.policy()
    const remote = this.poll(policy)
    const active = this.options.store.jobs().filter((job) => job.phase === "executing")
    await Promise.all(active.map((job) => this.run(job, false)))
    const fresh = await remote
    const jobs = this.options.store.jobs().filter((job) => job.phase !== "done" && job.phase !== "executing")
      .sort((a, b) => a.priority - b.priority || a.created - b.created || a.id.localeCompare(b.id))
    await Promise.all(jobs.filter((job) => job.phase !== "queued").map((job) => this.run(job, fresh)))
    const free = this.options.store.available(policy.concurrency)
    const queued = jobs.filter((job) => job.phase === "queued")
    for (const job of queued.filter((job) => job.cancellation ||
      (!job.artifact && this.observation?.issues.get(job.issue.key) === "closed"))) {
      await this.run(job, fresh)
    }
    const candidates = queued.filter((job) => !job.cancellation && this.due(job) &&
      (job.artifact !== undefined || this.observation?.issues.get(job.issue.key) === "open"))
    const eligible = candidates.filter((job) => !this.observation?.waiting.has(job.issue.key))
    const blocked = candidates.filter((job) => this.observation?.waiting.has(job.issue.key))
    await Promise.all(blocked.map((job) => this.run(job, fresh)))
    await Promise.all(eligible.slice(0, free).map((job) => this.run(job, fresh)))
  }

  async run(initial: Job, fresh: boolean): Promise<void> {
    if (this.working.has(initial.id)) return
    this.working.add(initial.id)
    try { await this.reconcile(initial, fresh) }
    finally { this.working.delete(initial.id) }
  }

  private async reconcile(initial: Job, fresh: boolean) {
    const { store, source, workspace, delivery } = this.options
    let job = store.get(initial.id)
    if (!job || job.phase === "done") return
    const pull = this.observation?.pulls.get(job.id)
    const closed = this.observation?.issues.get(job.issue.key) === "closed"
    if (job.phase === "executing") {
      if (((!job.artifact && closed) || pull?.kind === "closed" || pull?.kind === "merged" ||
          job.artifact && pull?.kind === "open" && pull.sha !== job.artifact.sha) && !job.cancellation) {
        job = this.save(job, { cancellation: true }) ?? job
      }
      await this.execute(job)
      return
    }
    if (pull?.kind === "merged" && job.artifact) {
      this.save(job, { phase: "done", outcome: "merged", mergeCommit: pull.sha, automaticConflicts: 0, health: undefined, retry: undefined })
      return
    }
    if (pull?.kind === "changed" && pull.terminal) {
      this.save(job, { phase: "done", outcome: "external_change",
        health: { kind: "blocked", code: "external_change", message: "The associated pull request changed identity" } })
      return
    }
    if (pull?.kind === "changed" && job.phase !== "publishing") {
      this.wait(job, "blocked", "pull_request_changed", "The associated pull request no longer matches its recorded branch and base")
      return
    }
    const revision = pullRevisionPatch(job, pull, this.options.clock())
    if (revision) { this.save(job, revision); return }
    if (job.cancellation && job.pendingDelivery && job.pendingDelivery.status !== "ready" && pull?.kind === "open") {
      this.wait(job, "waiting", "delivery_cancel_observing", "Cancellation stopped further merge requests. Taskfeed is observing the PR because an earlier merge request may already have succeeded.")
      return
    }
    if ((!job.artifact && closed) || (job.artifact && pull?.kind === "closed")) {
      this.save(job, { phase: "done", outcome: "closed", cancellation: undefined, health: undefined, retry: undefined })
      return
    }
    if (job.cancellation && job.artifact && pull?.kind === "open") {
      if (job.phase === "publishing" && job.candidate && pull.sha === job.candidate) {
        this.cancelledPR(job, pull.sha, "The pending publication reached the existing PR before cancellation. Taskfeed preserved that published revision and cancelled further delivery authorization.")
      } else this.cancelledPR(job)
      return
    }
    if (job.cancellation) {
      this.save(job, { phase: "done", outcome: "cancelled", health: undefined, retry: undefined })
      return
    }
    try {
      if (job.phase === "review") {
        if (!fresh) return
        await reviewJob(job, pull, {
          delivery, workspace, policy: this.options.policy,
          clock: this.options.clock, report: this.options.report, due: (current) => this.due(current),
          save: (current, patch) => this.save(current, patch), wait: (current, kind, code, message) => this.wait(current, kind, code, message),
          assertCurrent: (current) => store.assertCurrent(current),
          acknowledgeCommand: this.observation?.acknowledgeCommand,
          failure: (current, error, status) => this.failure(current, error, {}, status),
        })
        return
      }
      if (!this.due(job)) return
      if (job.phase === "publishing") {
        if (!job.publication) {
          this.save(job, { phase: "done", outcome: "local", health: undefined, retry: undefined })
          return
        }
        if (!this.options.policy().publication) {
          this.wait(job, "waiting", "publication_disabled", "Publication is disabled in current configuration")
          return
        }
        const candidate = await workspace.candidate(job)
        if (job.candidate && job.candidate !== candidate.sha) {
          this.wait(job, "blocked", "candidate_changed", "The recorded publication candidate no longer matches the assigned worktree. Adopt the intended commit to publish it.")
          return
        }
        const note = candidate.dirty ? "Execution completed with uncommitted work in the assigned worktree; it was not included in the committed candidate." : undefined
        if (candidate.unchanged && candidate.dirty) {
          if (note && job.summary !== this.summary(job.summary, note)) {
            job = this.save(job, { summary: this.summary(job.summary, note) }) ?? this.lost()
          }
          this.wait(job, "waiting", "uncommitted_work", "Execution completed, but the assigned worktree has uncommitted changes and no committed candidate to publish.")
          return
        }
        if (job.conflict) {
          if (!workspace.validateConflict) throw new ActionError("Conflict resolution validation is unavailable for this workspace")
          try { await workspace.validateConflict(job, candidate.sha) }
          catch (error) {
            this.save(job, { phase: "review", candidate: undefined, request: undefined,
              conflict: job.conflict ? { ...job.conflict, failed: true } : undefined,
              retryEligibleAt: this.options.clock(), reviewWindow: undefined, reviewNotice: undefined,
              health: { kind: "blocked", code: "conflict_failed",
                message: `Conflict resolution was not safe to publish: ${this.options.report(error)} Preserve the worktree and retry or inspect it before replacing the conflict operation.` }, retry: undefined })
            return
          }
        }
        if (candidate.unchanged && !job.artifact) {
          this.save(job, { phase: "done", outcome: "no_change", candidate: undefined, health: undefined, retry: undefined })
          return
        }
        if (candidate.unchanged && job.artifact && !job.conflict) {
          this.save(job, { phase: "review", candidate: job.artifact.sha, feedback: undefined,
            reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined, retryEligibleAt: undefined,
            health: job.feedback ? { kind: "waiting", code: "rework_unchanged",
              message: "The rework execution completed without changing the published commit. The same PR revision is ready for a fresh review decision. Use /taskfeed rework or /taskfeed merge." } : undefined,
            retry: undefined })
          return
        }
        job = this.save(job, { candidate: job.candidate ?? candidate.sha, summary: this.summary(job.summary, note),
          health: note ? { kind: "waiting", code: "uncommitted_work", message: note } : undefined }) ?? this.lost()
        const current = job
        const artifact = await delivery.publish(current, async () => {
          store.assertCurrent(current)
          if (!this.options.policy().publication) throw new ActionError("Publication is disabled in current configuration")
        })
        if (artifact.sha !== current.candidate) throw new ActionError("Publication did not verify the exact Taskfeed candidate commit")
        const automatic = this.options.policy().deliveryMode === "automatic" && !current.cancellation
        const publicationRevision = current.revision + 1
        this.save(current, { phase: "review", artifact, feedback: undefined,
          pendingDelivery: automatic ? { origin: "automatic",
            publicationID: stableHash(`${current.id}:${publicationRevision}:${artifact.number}:${artifact.sha}`, 32),
            sha: artifact.sha, pullNumber: artifact.number, status: "ready" } : undefined,
          ...(current.conflict ? { conflict: undefined } : {}),
          operationGeneration: automatic ? current.operationGeneration + 1 : current.operationGeneration,
          operationStartedAt: automatic ? this.options.clock() : current.operationStartedAt,
          retryEligibleAt: undefined,
          health: automatic
            ? { kind: "waiting", code: "automatic_delivery", message: "Taskfeed verified this publication and is requesting its exact-SHA merge. The hosting platform enforces repository policy." }
            : current.conflict
            ? { kind: "waiting", code: "conflict_published", message: "Conflict resolution was published to the existing PR. Review the new commit and post a fresh /taskfeed merge command." }
            : note ? { kind: "waiting", code: "uncommitted_work", message: note } : undefined,
          retry: undefined })
      } else if (job.phase === "queued" && (job.artifact || this.observation?.issues.get(job.issue.key) === "open") && this.options.policy().enabled) {
        const waiting = this.observation?.waiting.get(job.issue.key)
        if (waiting) { this.wait(job, "waiting", "dependency", waiting); return }
        let current = job
        if (!current.workspace) {
          const prepared = await workspace.prepare(current, (plan) => {
            current = this.save(current, { plan }) ?? this.lost()
          })
          current = this.save(current, { workspace: prepared }) ?? this.lost()
        }
        if (current.artifact && (current.feedback || current.conflict)) {
          try { await workspace.syncRevision?.(current) }
          catch (error) {
            this.wait(current, "blocked", "workspace_sync",
              `Taskfeed preserved the assigned worktree at ${current.workspace!.directory}, but could not safely fast-forward it to published PR commit ${current.artifact.sha}: ${this.options.report(error)}. Save or commit local work, integrate the published PR revision into this Taskfeed branch without reset or force-push, then post /taskfeed retry on the PR or use the local Taskfeed Retry control.`)
            return
          }
        }
        const selected = executionSelection(current)
        if (current.conflict) {
          if (!workspace.prepareConflict) throw new ActionError("Conflict resolution is unavailable for this workspace")
          await workspace.prepareConflict(current, (targetSHA) => {
            current = this.save(current, { conflict: { ...current.conflict!, targetSHA } }) ?? this.lost()
          })
        }
        const provider = this.options.execution(selected)
        const prompt = current.conflict ? conflictPrompt(current) : await source.requirements(current)
        const attempt = current.attempt + 1
        const requestID = provider.requestID({ ...current, attempt })
        const countConflict = current.conflict?.automatic === true && current.conflict.counted !== true
        const reserved = this.save(current, {
          phase: "executing", attempt, started: this.options.clock(),
          request: { id: requestID, prompt, dispatched: false }, health: undefined,
          ...(countConflict ? { conflict: { ...current.conflict!, counted: true },
            automaticConflicts: (current.automaticConflicts ?? 0) + 1 } : {}),
          retryEligibleAt: undefined,
        }, this.options.policy().concurrency)
        if (reserved) await this.execute(reserved)
      }
    } catch (error) {
      const current = store.get(job.id)
      if (current?.phase === job.phase) this.failure(current, error)
    }
  }

  private summary(value: string | undefined, note: string | undefined) {
    if (!note) return value
    if (value?.split("\n").includes(note)) return value
    return [value, note].filter(Boolean).join("\n")
  }

  private cancelledPR(job: Job, sha?: string, message = "The Taskfeed operation was cancelled after provider inactivity was confirmed. The existing PR remains available; unpublished work and the assigned worktree were preserved.") {
    this.save(job, {
      phase: "review", ...(sha && job.artifact ? { artifact: { ...job.artifact, sha } } : {}),
      pendingDelivery: undefined, feedback: undefined, conflict: undefined,
      request: undefined, handle: undefined, cancellation: undefined, retry: undefined, retryEligibleAt: undefined,
      operationGeneration: job.operationGeneration + 1, operationStartedAt: this.options.clock(),
      reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined,
      health: { kind: "waiting", code: "operation_cancelled", message: `${message} Reviewers can post /taskfeed rework or /taskfeed merge for the currently published revision.` },
    })
  }

  private async execute(initial: Job) {
    const { store, workspace, delivery, source } = this.options
    let job = initial
    let feedbackRejected = false
    let schedulingPaused = false
    try {
      const provider = this.options.execution(executionSelection(job))
      if (!job.request?.dispatched) {
        if (job.cancellation) {
          const merged = this.observation?.pulls.get(job.id)
          if (merged?.kind === "merged" && job.artifact) this.save(job, { phase: "done", outcome: "merged",
            ...(merged.sha ? { mergeCommit: merged.sha } : {}), cancellation: undefined, health: undefined, retry: undefined })
          else if (merged?.kind === "closed") this.save(job, { phase: "done", outcome: "closed", cancellation: undefined, health: undefined, retry: undefined })
          else if (job.artifact) this.cancelledPR(job)
          else this.save(job, { phase: "done", outcome: "cancelled", health: undefined, retry: undefined })
          return
        }
        if (!job.request) throw new ActionError("Execution intent is missing")
        let reviewAllowed = true
        let policyChecked = false
        const verifyAdmission = async () => {
          store.assertCurrent(job)
          if (!this.options.policy().enabled) {
            schedulingPaused = true
            throw new AdmissionRejected("Scheduling is paused")
          }
          if (!policyChecked && job.feedback) {
            policyChecked = true
            try { reviewAllowed = await delivery.authorizeFeedback(job) }
            catch (error) {
              if (error instanceof ActionError) throw new PreAdmissionError(error.message, { transient: error.retryable, cause: error })
              throw error
            }
          }
        if (!policyChecked && !job.artifact && job.authorization.command) {
          policyChecked = true
          try { reviewAllowed = await source.authorizeStart(job) }
          catch (error) {
            if (error instanceof ActionError && error.retryable) throw new PreAdmissionError(error.message, { transient: true, cause: error })
            feedbackRejected = true
            reviewAllowed = false
          }
        }
          if (!reviewAllowed) {
            feedbackRejected = true
          throw new AdmissionRejected(job.artifact ? "The external review changed before admission" : "The start command changed before admission")
          }
          if (!job.request?.dispatched) {
            job = this.save(job, {
              request: { ...job.request!, dispatched: true },
              reviews: job.feedback && !job.reviews.includes(job.feedback.id) ? [...job.reviews, job.feedback.id] : job.reviews,
            ...(job.feedback ? { automaticConflicts: 0 } : {}),
            }) ?? this.lost()
          }
          store.assertCurrent(job)
        }
        const handle = await provider.admit(job, verifyAdmission, (handle) => {
          job = this.save(job, { handle: this.executionHandle(handle, job) }) ?? this.lost()
        })
        this.save(job, { handle: this.executionHandle(handle, job) })
        return
      }
      if (job.cancellation && (!job.retry || job.retry.due <= this.options.clock())) {
        await provider.cancel(job, async () => store.assertCurrent(job))
        job = this.save(job, { retry: { failures: 1, due: this.backoff(1) } }) ?? this.lost()
      }
      const status = await provider.observe(job)
      if (status.kind === "unknown" || status.kind === "active" || status.kind === "waiting") {
        const kind = status.kind === "unknown" ? "unknown" : "waiting"
        if (status.handle && JSON.stringify(status.handle) !== JSON.stringify(job.handle)) {
          job = this.save(job, { handle: this.executionHandle(status.handle, job) }) ?? this.lost()
        }
        if (status.deadlinePassed && !job.cancellation) {
          this.save(job, { cancellation: true, health: { kind: "waiting", code: "deadline", message: status.message ?? "Execution deadline reached" } })
          return
        }
        if (status.kind !== "active" || job.cancellation) {
          this.wait(job, kind, job.cancellation ? "cancelling" : status.kind, status.message ?? "Waiting for confirmed provider state")
        } else if (job.health) this.save(job, { health: undefined })
        return
      }
      if (job.cancellation || status.kind === "cancelled") {
        const merged = this.observation?.pulls.get(job.id)
        const confirmedMerge = merged?.kind === "merged" && job.artifact ? merged : undefined
        const closedPull = merged?.kind === "closed" && job.artifact
        if (confirmedMerge) this.save(job, { phase: "done", outcome: "merged", cancellation: undefined,
          ...(confirmedMerge.sha ? { mergeCommit: confirmedMerge.sha } : {}), health: undefined, retry: undefined })
        else if (closedPull) this.save(job, { phase: "done", outcome: "closed", cancellation: undefined, health: undefined, retry: undefined })
        else if (job.artifact) this.cancelledPR(job)
        else this.save(job, { phase: "done", outcome: "cancelled", health: undefined, retry: undefined })
      } else if (status.kind === "not_admitted" || status.kind === "failure") {
        this.executionFailed(job, new ActionError(status.message ?? (status.kind === "not_admitted" ? "Execution was not admitted" : "Execution failed"), status.kind === "not_admitted" || status.retryable), status.kind === "not_admitted")
      } else if (status.kind === "success") {
        if (job.conflict) {
          try {
            if (!workspace.validateConflict) throw new ActionError("Conflict resolution validation is unavailable for this workspace")
            const candidate = await workspace.candidate(job)
            await workspace.validateConflict(job, candidate.sha)
          } catch (error) {
            this.executionFailed(job, new ActionError(`Conflict resolution did not produce a publishable merge commit: ${this.options.report(error)}`, true))
            return
          }
        }
        const base = { summary: status.summary, handle: status.handle ? this.executionHandle(status.handle, job) : job.handle, health: undefined, retry: undefined }
        this.save(job, job.publication
          ? { ...base, phase: "publishing" }
          : { ...base, phase: "done", outcome: "local" })
      }
    } catch (error) {
      if (error instanceof AdmissionRejected && feedbackRejected && job.feedback) {
        const commandRejected = job.feedback.source === "comment"
        this.save(job, { phase: "review", feedback: undefined,
          reviews: job.reviews.includes(job.feedback.id) ? job.reviews : [...job.reviews, job.feedback.id], request: undefined,
          handle: undefined, reviewWindow: commandRejected ? undefined : job.reviewWindow,
          reviewNotice: commandRejected ? undefined : job.reviewNotice, retryEligibleAt: undefined,
          operationGeneration: job.operationGeneration + 1, operationStartedAt: this.options.clock(),
          health: commandRejected ? { kind: "waiting", code: "review_window_renewed",
            message: "The rework command or one of its selected reviewers changed or is no longer authorized. Taskfeed opened a fresh review window; repeat /taskfeed rework with current instructions." } : undefined,
          retry: undefined })
      } else if (error instanceof AdmissionRejected && feedbackRejected && !job.artifact) {
        this.save(job, { phase: "queued", request: undefined, handle: undefined,
          health: { kind: "blocked", code: "command_rejected", message: "The start command changed, was deleted, or is no longer authorized. Post a new /taskfeed start command on the issue." }, retry: undefined })
      } else if (error instanceof AdmissionRejected && schedulingPaused && !job.request?.dispatched) {
        if (job.cancellation && job.artifact) this.cancelledPR(job)
        else if (job.cancellation) this.save(job, { phase: "done", outcome: "cancelled", request: undefined, handle: undefined })
        else this.save(job, { phase: "queued", request: undefined, handle: undefined, health: undefined })
      } else if (error instanceof AdmissionRejected) this.executionFailed(job, error)
      else this.wait(job, "unknown", "execution_unconfirmed", this.options.report(error))
    }
  }

  private executionFailed(job: Job, error: ActionError, retired = false) {
    const failures = (job.retry?.failures ?? 0) + 1
    const exhausted = !error.retryable || failures >= this.options.policy().attempts
    const fence = retired ? { operationGeneration: job.operationGeneration + 1, operationStartedAt: this.options.clock() } : {}
    if (exhausted && job.artifact) {
      this.save(job, { ...fence, phase: "review", request: undefined, handle: undefined,
        conflict: job.conflict ? { ...job.conflict, failed: true } : undefined,
        retryEligibleAt: this.options.clock(), reviewWindow: undefined, reviewNotice: undefined,
        health: { kind: "blocked", code: job.conflict ? "conflict_failed" : "execution_failed",
          message: job.conflict ? `${error.message} Conflict work remains in the assigned worktree. Retry conflict resolution or inspect the worktree before replacing it with ordinary rework.` : error.message }, retry: undefined })
    } else if (exhausted && !job.artifact) {
      this.save(job, { ...fence, phase: "done", outcome: "failed", request: undefined, handle: undefined, retryEligibleAt: this.options.clock(),
        health: { kind: "blocked", code: "execution_failed", message: error.message }, retry: undefined })
    } else {
      this.failure(job, error, { ...fence, phase: "queued", request: undefined, handle: undefined })
    }
  }

  private executionHandle(handle: NonNullable<Job["handle"]>, job: Job): Job["handle"] {
    return job.conflict ? { ...handle, operation: "conflict" } : handle
  }

  private wait(job: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string) {
    const retryableState = ["workspace_sync", "candidate_changed", "conflict_unresolved"].includes(code)
    if (job.health?.kind !== kind || job.health.code !== code || job.health.message !== message ||
        retryableState && job.retryEligibleAt === undefined) {
      this.save(job, { health: { kind, code, message },
        ...(retryableState && job.retryEligibleAt === undefined ? { retryEligibleAt: this.options.clock() } : {}) })
    }
  }

  control(job: Job, action: "retry" | "cancel", receipt?: string, command?: CommandReceipt): boolean {
    if (command) {
      if (command.action !== action || command.generation !== job.operationGeneration ||
          job.commandReceipts?.some((item) => item.id === command.id)) return false
      const boundary = action === "cancel" ? job.operationStartedAt : job.retryEligibleAt
      const current = action === "cancel" ? job.phase === "queued" || job.phase === "executing" || job.phase === "publishing" ||
        Boolean(job.pendingDelivery || job.conflict && !job.conflict.failed)
        : job.phase !== "executing" && !job.cancellation &&
          (job.phase !== "done" || !job.artifact && ["failed", "cancelled"].includes(job.outcome ?? ""))
      if (boundary === undefined || command.at <= boundary || Math.floor(command.at / 1000) <= Math.floor(boundary / 1000) || !current ||
          action === "retry" && job.phase === "executing") {
        this.rejectCommand(job, action === "retry" && job.phase === "executing" ? `Taskfeed keeps execution ${job.handle?.runID ?? job.handle?.sessionID ?? "of this attempt"} reserved and re-observes until the provider confirms it inactive, so no second execution is launched; Retry unlocks once this attempt is inactive, absent or terminal. Current status: ${job.health?.message ?? "pending provider observation"}` : `This ${action} command no longer applies to the current Taskfeed operation. Post a new command after the current status is shown.`, command)
        return false
      }
    }
    const controls = receipt ? [...job.controls, receipt] : job.controls
    const commandReceipts = command && !job.commandReceipts?.some((item) => item.id === command.id)
      ? [...(job.commandReceipts ?? []), command] : job.commandReceipts
    const accepted = { controls, ...(commandReceipts ? { commandReceipts } : {}) }
    if (action === "cancel" && job.phase !== "done") return Boolean(this.save(job, { ...accepted, cancellation: true }))
    if (action === "retry" && job.phase === "done" && (job.outcome === "failed" || job.outcome === "cancelled") && !job.artifact) {
      return Boolean(this.save(job, { phase: "queued", outcome: undefined, cancellation: undefined, request: undefined,
        handle: undefined, health: undefined, retry: undefined, retryEligibleAt: undefined,
        operationStartedAt: command?.at ?? this.options.clock(), archived: false, ...accepted }))
    }
    if (action === "retry" && job.phase === "review" && (job.feedback || job.conflict) && !job.cancellation &&
        ["execution_failed", "manual_orphan_recovery"].includes(job.health?.code ?? "")) {
      return Boolean(this.save(job, { phase: "queued", request: undefined, handle: undefined,
        ...(job.health?.code === "manual_orphan_recovery" ? { previous: undefined } : {}), health: undefined,
        retry: undefined, retryEligibleAt: undefined, operationStartedAt: command?.at ?? this.options.clock(), ...accepted }))
    }
    if (action === "retry" && job.phase === "review" && !job.pendingDelivery &&
        ["merge_rejected", "completion_stale", "pull_head_changed", "completion_rejected"].includes(job.health?.code ?? "")) {
      if (receipt) this.save(job, accepted)
      return false
    }
    if (action === "retry" && job.phase !== "done" && job.phase !== "executing" && !job.cancellation) {
      return Boolean(this.save(job, { ...accepted, health: undefined, retry: undefined, retryEligibleAt: undefined,
        operationStartedAt: command?.at ?? this.options.clock(),
        ...(job.conflict?.failed ? { conflict: { ...job.conflict, failed: false } } : {}) }))
    }
    if (receipt) this.save(job, accepted)
    return false
  }

  private lost(): never { throw new Error("Taskfeed claim was superseded") }
}

export class AdmissionRejected extends ActionError {}
