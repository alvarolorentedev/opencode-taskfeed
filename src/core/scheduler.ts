import { applyJobEvent, createJob, executionSelection, type Artifact, type CommandReceipt, type ExecutionScope, type Intake, type Job, type JobEventInput, type Health } from "./job.js"
import { ActionError, PreAdmissionError, SupersededClaimError } from "./ports.js"
import type { JobClaim } from "./ports.js"
import type { Delivery, MergeResult } from "./ports.js"
import { conflictPrompt, reviewJob, type PullObservation } from "./review.js"
import { executeJob } from "./execution.js"
import type { ExecutionProvider, ExecutionStatus, Observation, SchedulePolicy, SchedulerStore, TaskSource, WorkspacePort } from "./scheduler-types.js"
import { stableHash } from "../util/ids.js"
export { ActionError, AdmissionRejected, SupersededClaimError } from "./ports.js"
export type { Delivery, MergeResult }
export type { ExecutionProvider, ExecutionStatus, Observation, SchedulePolicy, SchedulerStore, TaskSource, WorkspacePort } from "./scheduler-types.js"

const CANCELLED_MESSAGE = "The Taskfeed operation was cancelled after provider inactivity was confirmed. The existing PR remains available; unpublished work and the assigned worktree were preserved."
const CANCELLED_SUFFIX = " Reviewers can post /taskfeed rework or /taskfeed merge for the currently published revision."
function cancelledHealth(message = CANCELLED_MESSAGE): Health {
  return { kind: "waiting", code: "operation_cancelled", message: `${message}${CANCELLED_SUFFIX}` }
}

type StoredObservation = {
  issues: [string, "open" | "closed"][]
  pulls: [string, PullObservation][]
  waiting: [string, string][]
}

export class Scheduler {
  lastPoll: number | null = null
  lastSuccess: number | null = null
  error: string | null = null
  private nextPoll = 0
  private failures = 0
  private observation?: Observation
  private readonly working = new Set<string>()
  private readonly claimTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly claimTtl: number

  constructor(private readonly options: {
    store: SchedulerStore; project: string; source: TaskSource; workspace: WorkspacePort; delivery: Delivery;
    execution: (selection: Job["selection"], job?: Job) => ExecutionProvider; ownership: (job: Job) => ExecutionScope;
    id: () => string; clock: () => number;
    policy: () => SchedulePolicy; report: (error: unknown) => string; wake?: () => void;
    role?: "worker" | "both"; claimMs?: number
  }) {
    this.claimTtl = options.claimMs ?? 20_000
  }

  refresh() { this.nextPoll = 0 }
  requestEarlyPoll() { if (this.failures === 0) this.nextPoll = 0 }
  private leader(): boolean { return this.options.store.ownsLeader?.() ?? true }
  private coordinator(): boolean { return this.options.role !== "worker" && this.leader() }

  private serializeObservation(observation: Observation): string {
    const value: StoredObservation = {
      issues: [...observation.issues], pulls: [...observation.pulls], waiting: [...observation.waiting],
    }
    return JSON.stringify(value)
  }

  private loadSharedObservation() {
    const raw = this.options.store.readSharedObservation?.()
    if (!raw) { this.observation = this.phaseOnlyObservation(); return }
    try {
      const value = JSON.parse(raw) as StoredObservation
      this.observation = {
        ready: [], controls: [],
        issues: new Map(value.issues), pulls: new Map(value.pulls), waiting: new Map(value.waiting),
      }
    } catch {
      this.observation = this.phaseOnlyObservation()
    }
  }

  private phaseOnlyObservation(): Observation {
    return { ready: [], issues: new Map(), pulls: new Map(), waiting: new Map(), controls: [] }
  }

  private emit(job: Job, event: JobEventInput, limit?: number, claim?: JobClaim): Job | undefined {
    const next = applyJobEvent(job, event, this.options.clock())
    if (!next || !this.options.store.save(job, next, limit, claim)) return undefined
    if (next.phase !== job.phase && next.phase !== "executing") { this.options.wake?.(); if (next.phase === "review") this.requestEarlyPoll() }
    return next
  }
  private due(job: Job): boolean {
    return job.health?.kind !== "blocked" && (!job.retry || job.retry.due <= this.options.clock())
  }

  private backoff(failures: number, until = 0): number {
    return Math.max(until, this.options.clock() + Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6)))
  }

  private failure(job: Job, error: unknown, deliveryStatus?: "ready" | "uncertain", claim?: JobClaim) {
    const policy = this.options.policy()
    const failures = (job.retry?.failures ?? 0) + 1
    const retry = error instanceof ActionError && error.retryable && failures < policy.attempts
    const message = this.options.report(error)
    const healthMessage = !retry && deliveryStatus ? `${message} Automatic retries are exhausted. Inspect the PR merge state; if it is still open and unmerged, use /taskfeed retry to resume the authorized operation.` : message
    const code = deliveryStatus ? `merge_${deliveryStatus === "ready" ? "deferred" : deliveryStatus}` : retry ? "retry_scheduled" : "action_failed"
    const health = { kind: retry ? "backoff" as const : "blocked" as const, code, message: healthMessage }
    const retryState = retry ? { failures, due: this.backoff(failures, error.retryAt) } : undefined
    if (deliveryStatus) return this.emit(job, {
      type: "DELIVERY_FAILED", health, retry: retryState, retryEligibleAt: this.options.clock(),
      status: deliveryStatus, clearReview: !retry,
    }, undefined, claim)
    return this.emit(job, { type: "FAILURE_RECORDED", health, retry: retryState, retryEligibleAt: this.options.clock() }, undefined, claim)
  }

  private rejectCommand(job: Job, message: string, receipt?: CommandReceipt, renewReview = false): Job | undefined {
    return this.emit(job, { type: "COMMAND_REJECTED", message, ...(receipt ? { receipt } : {}), ...(renewReview ? { renewReview } : {}) })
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
      if (!this.leader()) return false
      this.observation = observed
      const persist = (value: Observation) =>
        !store.writeSharedObservation || store.writeSharedObservation(this.serializeObservation(value))
      if (!persist(observed)) return false
      const acknowledgeRaw = observed.acknowledgeCommand
      const acknowledge = acknowledgeRaw ? (id: string) => { if (this.leader()) acknowledgeRaw(id) } : undefined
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
      if (observed.ready.length) {
        const jobsNow = store.jobs()
        const issues = new Map(observed.issues)
        let changed = false
        for (const candidate of observed.ready) {
          if (issues.get(candidate.issue.key) === "open") continue
          if (!jobsNow.some((job) => job.issue.key === candidate.issue.key && job.phase === "queued")) continue
          issues.set(candidate.issue.key, "open")
          changed = true
        }
        if (changed) {
          this.observation = { ...observed, issues }
          if (!persist(this.observation)) return false
        }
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
      const receipt: CommandReceipt = { id, action: "start", actor: intake.authorization.actor, actorID: command.actorID,
        at: intake.authorization.at, bodyHash: command.bodyHash, generation: existing.operationGeneration + 1 }
      const retried = this.emit(existing, { type: "START_ACCEPTED", authorization: intake.authorization, receipt })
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
          selection: policy.selection, publication: policy.publication,
          health: { kind: "blocked", code: "command_rejected", message: error.message } })
        if (!store.insert(rejected)) throw new ActionError("The rejected start command could not be saved", true)
        store.assertCurrent(rejected)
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

  private heartbeat(job: Job) {
    const scope = this.options.ownership(job)
    this.options.store.heartbeatRuntime?.(scope.harness, scope.instance)
  }

  private startClaim(claim: JobClaim) {
    const store = this.options.store
    if (!store.renewClaim) return
    const timer = setInterval(() => {
      if (!store.renewClaim!(claim, this.claimTtl)) {
        clearInterval(timer)
        this.claimTimers.delete(claim.token)
      }
    }, Math.max(10, Math.floor(this.claimTtl / 3)))
    timer.unref?.()
    this.claimTimers.set(claim.token, timer)
  }

  private stopClaim(claim: JobClaim) {
    const timer = this.claimTimers.get(claim.token)
    if (timer) clearInterval(timer)
    this.claimTimers.delete(claim.token)
    this.options.store.releaseClaim?.(claim)
  }

  private async compatible(job: Job, capabilities: boolean): Promise<boolean> {
    const hostScope = this.options.ownership(job)
    if (job.ownership && job.ownership.harness !== hostScope.harness) return false
    const provider = this.options.execution(executionSelection(job), job)
    const compatibility = provider.accepts?.(job)
    if (compatibility && !compatibility.ok) return false
    if (capabilities && provider.preflight) {
      try {
        const result = await provider.preflight(job)
        if (!result.ok) return false
      } catch {
        return false
      }
    }
    return true
  }

  private async claimAndRun(job: Job, fresh: boolean, slot: boolean): Promise<void> {
    const { store } = this.options
    if (this.working.has(job.id)) return
    if (!store.claimJob) { await this.runClaimed(job, fresh, undefined); return }
    this.heartbeat(job)
    const claim = store.claimJob(job.id, job.revision, {
      ttlMs: this.claimTtl, slot, projectLimit: this.options.policy().concurrency,
    })
    if (!claim) return
    const current = store.get(job.id)
    if (!current || current.revision !== job.revision) { this.stopClaim(claim); return }
    await this.runClaimed(current, fresh, claim)
  }

  private async runClaimed(initial: Job, fresh: boolean, claim?: JobClaim): Promise<void> {
    if (this.working.has(initial.id)) { if (claim) this.stopClaim(claim); return }
    this.working.add(initial.id)
    if (claim) this.startClaim(claim)
    try {
      const job = this.options.store.get(initial.id)
      if (!job || job.phase === "done") return
      await this.reconcile(job, fresh, claim)
    } catch (error) {
      if (!(error instanceof SupersededClaimError)) throw error
    } finally {
      if (claim) this.stopClaim(claim)
      this.working.delete(initial.id)
    }
  }

  private needsLeaderReconciliation(job: Job): boolean {
    const pull = this.observation?.pulls.get(job.id)
    const closed = this.observation?.issues.get(job.issue.key) === "closed"
    if (job.phase === "executing") {
      if (job.cancellation) return false
      return Boolean((!job.artifact && closed) || pull?.kind === "closed" || pull?.kind === "merged" ||
        job.artifact && pull?.kind === "open" && pull.sha !== job.artifact.sha)
    }
    if (this.observation?.waiting.has(job.issue.key)) return true
    if (!job.artifact && closed) return true
    if (pull?.kind === "closed" || pull?.kind === "merged" || pull?.kind === "changed") return true
    return Boolean(job.artifact && pull?.kind === "open" && pull.sha && pull.sha !== job.artifact.sha)
  }

  private async runExecuting(job: Job, fresh: boolean) {
    if (!(await this.compatible(job, !job.request?.dispatched && !job.cancellation))) return
    await this.claimAndRun(job, fresh, false)
  }

  private async runCoordinated(job: Job, fresh: boolean) {
    await this.claimAndRun(job, fresh, false)
  }

  private async runQueuedExecutions(candidates: readonly Job[], fresh: boolean) {
    const work: Promise<void>[] = []
    for (const candidate of candidates) {
      if (this.working.has(candidate.id)) continue
      if (this.options.store.available(this.options.policy().concurrency) <= 0) break
      this.heartbeat(candidate)
      if (!(await this.compatible(candidate, true))) continue
      const current = this.options.store.get(candidate.id)
      if (!current || current.phase !== "queued" || current.revision !== candidate.revision) continue
      if (!this.options.store.claimJob) { work.push(this.runClaimed(current, fresh, undefined)); continue }
      const claim = this.options.store.claimJob(current.id, current.revision, {
        ttlMs: this.claimTtl, slot: true, projectLimit: this.options.policy().concurrency,
      })
      if (!claim) continue
      const latest = this.options.store.get(current.id)
      if (!latest || latest.revision !== current.revision) { this.stopClaim(claim); continue }
      work.push(this.runClaimed(latest, fresh, claim))
    }
    await Promise.all(work)
  }

  async tick(): Promise<void> {
    const policy = this.options.policy()
    const coordinator = this.coordinator()
    if (!coordinator) this.loadSharedObservation()
    const remote = coordinator ? this.poll(policy) : Promise.resolve(false)
    const active = this.options.store.jobs().filter((job) => job.phase === "executing")
      .filter((job) => coordinator || !this.needsLeaderReconciliation(job))
    await Promise.all(active.map((job) => this.runExecuting(job, false)))
    const fresh = coordinator ? await remote : false
    if (!coordinator) {
      const jobs = this.options.store.jobs().filter((job) => job.phase === "queued")
        .sort((a, b) => a.priority - b.priority || a.created - b.created || a.id.localeCompare(b.id))
      const candidates = jobs.filter((job) => !job.cancellation && this.due(job) &&
        (job.artifact !== undefined || this.observation?.issues.get(job.issue.key) === "open") &&
        !this.needsLeaderReconciliation(job))
      await this.runQueuedExecutions(candidates, fresh)
      return
    }
    const jobs = this.options.store.jobs().filter((job) => job.phase !== "done" && job.phase !== "executing")
      .sort((a, b) => a.priority - b.priority || a.created - b.created || a.id.localeCompare(b.id))
    await Promise.all(jobs.filter((job) => job.phase !== "queued").map((job) => this.runCoordinated(job, fresh)))
    const free = this.options.store.available(policy.concurrency)
    const queued = jobs.filter((job) => job.phase === "queued")
    await Promise.all(queued.filter((job) => job.cancellation ||
      (!job.artifact && this.observation?.issues.get(job.issue.key) === "closed")).map((job) => this.runCoordinated(job, fresh)))
    const candidates = queued.filter((job) => !job.cancellation && this.due(job) &&
      (job.artifact !== undefined || this.observation?.issues.get(job.issue.key) === "open"))
    const eligible = candidates.filter((job) => !this.observation?.waiting.has(job.issue.key))
    const blocked = candidates.filter((job) => this.observation?.waiting.has(job.issue.key))
    await Promise.all(blocked.map((job) => this.runCoordinated(job, fresh)))
    if (free > 0) await this.runQueuedExecutions(eligible, fresh)
  }

  async run(initial: Job, fresh: boolean): Promise<void> {
    await this.claimAndRun(initial, fresh, initial.phase === "queued")
  }

  private async reconcile(initial: Job, fresh: boolean, claim?: JobClaim) {
    const { store, source, workspace, delivery } = this.options
    let job = store.get(initial.id)
    if (!job || job.phase === "done") return
    const emit = (current: Job, event: JobEventInput, limit?: number) => this.emit(current, event, limit, claim)
    const wait = (current: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string) => this.wait(current, kind, code, message, claim)
    const pull = this.observation?.pulls.get(job.id)
    const closed = this.observation?.issues.get(job.issue.key) === "closed"
    if (job.phase === "executing") {
      if (((!job.artifact && closed) || pull?.kind === "closed" || pull?.kind === "merged" ||
          job.artifact && pull?.kind === "open" && pull.sha !== job.artifact.sha) && !job.cancellation) {
        job = emit(job, { type: "CANCEL_REQUESTED" }) ?? job
      }
      await this.execute(job, claim)
      return
    }
    if (pull?.kind === "merged" && job.artifact) {
      emit(job, { type: "PULL_MERGED", ...(pull.sha ? { mergeCommit: pull.sha } : {}) })
      return
    }
    if (pull?.kind === "changed" && pull.terminal) {
      emit(job, { type: "EXTERNAL_CHANGE" })
      return
    }
    if (pull?.kind === "changed" && job.phase !== "publishing") {
      wait(job, "blocked", "pull_request_changed", "The associated pull request no longer matches its recorded branch and base")
      return
    }
    if (job.artifact && pull?.kind === "open" && pull.sha && pull.sha !== job.artifact.sha) {
      if (job.phase === "review" && pull.sha === job.candidate) {
        emit(job, { type: "PUBLICATION_RECOVERED", sha: pull.sha }); return
      }
      if (!(job.phase === "publishing" && pull.sha === job.candidate)) {
        emit(job, { type: "EXTERNAL_HEAD_ADOPTED", sha: pull.sha }); return
      }
    }
    if (job.cancellation && job.pendingDelivery && job.pendingDelivery.status !== "ready" && pull?.kind === "open") {
      wait(job, "waiting", "delivery_cancel_observing", "Cancellation stopped further merge requests. Taskfeed is observing the PR because an earlier merge request may already have succeeded.")
      return
    }
    if ((!job.artifact && closed) || (job.artifact && pull?.kind === "closed")) {
      emit(job, { type: "PULL_CLOSED" })
      return
    }
    if (job.cancellation && job.artifact && pull?.kind === "open") {
      if (job.phase === "publishing" && job.candidate && pull.sha === job.candidate) {
        this.cancelledPR(job, pull.sha, "The pending publication reached the existing PR before cancellation. Taskfeed preserved that published revision and cancelled further delivery authorization.", claim)
      } else this.cancelledPR(job, undefined, undefined, claim)
      return
    }
    if (job.cancellation) {
      emit(job, { type: "CANCEL_COMPLETE" })
      return
    }
    try {
      if (job.phase === "review") {
        if (!fresh) return
        await reviewJob(job, pull, {
          delivery, workspace, policy: this.options.policy,
          clock: this.options.clock, report: this.options.report, due: (current) => this.due(current),
          emit: (current, event) => emit(current, event),
          wait: (current, kind, code, message) => wait(current, kind, code, message),
          assertCurrent: (current) => store.assertCurrent(current, claim),
          acknowledgeCommand: this.observation?.acknowledgeCommand,
          failure: (current, error, status) => this.failure(current, error, status, claim),
        })
        return
      }
      if (!this.due(job)) return
      if (job.phase === "publishing") {
        if (!job.publication) {
          emit(job, { type: "PUBLISHING_SKIPPED_LOCAL" })
          return
        }
        if (!this.options.policy().publication) {
          wait(job, "waiting", "publication_disabled", "Publication is disabled in current configuration")
          return
        }
        const candidate = await workspace.candidate(job)
        if (job.candidate && job.candidate !== candidate.sha) {
          wait(job, "blocked", "candidate_changed", "The recorded publication candidate no longer matches the assigned worktree. Adopt the intended commit to publish it.")
          return
        }
        const note = candidate.dirty ? "Execution completed with uncommitted work in the assigned worktree; it was not included in the committed candidate." : undefined
        if (candidate.unchanged && candidate.dirty) {
          const noted = this.summary(job.summary, note)
          if (note && noted && job.summary !== noted) {
            job = emit(job, { type: "SUMMARY_UPDATED", summary: noted }) ?? this.lost()
          }
          wait(job, "waiting", "uncommitted_work", "Execution completed, but the assigned worktree has uncommitted changes and no committed candidate to publish.")
          return
        }
        if (job.conflict) {
          if (!workspace.validateConflict) throw new ActionError("Conflict resolution validation is unavailable for this workspace")
          try { await workspace.validateConflict(job, candidate.sha) }
          catch (error) {
            emit(job, { type: "PUBLICATION_CONFLICT_FAILED", health: { kind: "blocked", code: "conflict_failed",
              message: `Conflict resolution was not safe to publish: ${this.options.report(error)} Preserve the worktree and retry or inspect it before replacing the conflict operation.` } })
            return
          }
        }
        if (candidate.unchanged && !job.artifact) {
          emit(job, { type: "PUBLICATION_NO_CHANGE" })
          return
        }
        if (candidate.unchanged && job.artifact && !job.conflict) {
          emit(job, { type: "PUBLICATION_REWORK_UNCHANGED", ...(job.feedback ? { health: { kind: "waiting", code: "rework_unchanged",
            message: "The rework execution completed without changing the published commit. The same PR revision is ready for a fresh review decision. Use /taskfeed rework or /taskfeed merge." } } : {}) })
          return
        }
        job = emit(job, { type: "PUBLICATION_CANDIDATE_RECORDED", candidate: job.candidate ?? candidate.sha,
          summary: this.summary(job.summary, note), health: note ? { kind: "waiting", code: "uncommitted_work", message: note } : undefined }) ?? this.lost()
        const current = job
        const artifact = await delivery.publish(current, async () => {
          store.assertCurrent(current, claim)
          if (!this.options.policy().publication) throw new ActionError("Publication is disabled in current configuration")
        })
        if (artifact.sha !== current.candidate) throw new ActionError("Publication did not verify the exact Taskfeed candidate commit")
        const automatic = this.options.policy().deliveryMode === "automatic" && !current.cancellation
        const publicationRevision = current.revision + 1
        const publicationID = stableHash(`${current.id}:${publicationRevision}:${artifact.number}:${artifact.sha}`, 32)
        emit(current, { type: "PUBLICATION_COMPLETED", artifact, automatic,
          ...(automatic ? { publicationID } : {}),
          health: automatic
            ? { kind: "waiting", code: "automatic_delivery", message: "Taskfeed verified this publication and is requesting its exact-SHA merge. The hosting platform enforces repository policy." }
            : current.conflict
            ? { kind: "waiting", code: "conflict_published", message: "Conflict resolution was published to the existing PR. Review the new commit and post a fresh /taskfeed merge command." }
            : note ? { kind: "waiting", code: "uncommitted_work", message: note } : undefined,
        })
      } else if (job.phase === "queued" && (job.artifact || this.observation?.issues.get(job.issue.key) === "open") && this.options.policy().enabled) {
        const waiting = this.observation?.waiting.get(job.issue.key)
        if (waiting) { wait(job, "waiting", "dependency", waiting); return }
        let current = job
        const selected = executionSelection(current)
        const provider = this.options.execution(selected, current)
        const hostScope = this.options.ownership(current)
        const compatibility = provider.accepts?.(current)
        if ((current.ownership && current.ownership.harness !== hostScope.harness) || (compatibility && !compatibility.ok)) return
        if (!current.workspace) {
          const prepared = await workspace.prepare(current, (plan) => {
            current = emit(current, { type: "WORKSPACE_PLANNED", plan }) ?? this.lost()
          })
          current = emit(current, { type: "WORKSPACE_PREPARED", workspace: prepared }) ?? this.lost()
        }
        if (current.artifact && (current.feedback || current.conflict)) {
          try { await workspace.syncRevision?.(current) }
          catch (error) {
            wait(current, "blocked", "workspace_sync",
              `Taskfeed preserved the assigned worktree at ${current.workspace!.directory}, but could not safely fast-forward it to published PR commit ${current.artifact.sha}: ${this.options.report(error)}. Save or commit local work, integrate the published PR revision into this Taskfeed branch without reset or force-push, then post /taskfeed retry on the PR or use the local Taskfeed Retry control.`)
            return
          }
        }
        if (current.conflict) {
          if (!workspace.prepareConflict) throw new ActionError("Conflict resolution is unavailable for this workspace")
          await workspace.prepareConflict(current, (targetSHA) => {
            current = emit(current, { type: "CONFLICT_TARGET_RECORDED", targetSHA }) ?? this.lost()
          })
        }
        const prompt = current.conflict ? conflictPrompt(current) : await source.requirements(current)
        const attempt = current.attempt + 1
        const requestID = provider.requestID({ ...current, attempt })
        const adapter: "agent" | "workflow" | undefined = selected.type === "agent" ? "agent"
          : selected.type === "workflow" ? "workflow" : undefined
        const ownership: ExecutionScope = {
          harness: current.ownership?.harness ?? hostScope.harness,
          ...(hostScope.instance ? { instance: hostScope.instance } : {}),
          ...(hostScope.connection ? { connection: hostScope.connection } : {}),
          ...(adapter ? { adapter } : {}),
        }
        const reserved = emit(current, { type: "RESERVE_EXECUTION", requestID, prompt, ownership }, this.options.policy().concurrency)
        if (reserved) await this.execute(reserved, claim)
      }
    } catch (error) {
      if (error instanceof SupersededClaimError) return
      const current = store.get(job.id)
      if (current?.phase === job.phase) this.failure(current, error, undefined, claim)
    }
  }

  private async execute(job: Job, claim?: JobClaim) {
    await executeJob({
      store: this.options.store, source: this.options.source, workspace: this.options.workspace,
      delivery: this.options.delivery, execution: (selection, current) => this.options.execution(selection, current),
      ownership: (current) => this.options.ownership(current), policy: () => this.options.policy(),
      report: (error) => this.options.report(error), clock: () => this.options.clock(),
      backoff: (failures, until) => this.backoff(failures, until),
      observation: () => this.observation,
      emit: (current, event) => this.emit(current, event, undefined, claim),
      wait: (current, kind, code, message) => this.wait(current, kind, code, message, claim),
      executionFailed: (current, error, retired) => this.executionFailed(current, error, retired, claim),
      cancelledPR: (current, sha, message) => this.cancelledPR(current, sha, message, claim),
    }, job, claim)
  }

  private summary(value: string | undefined, note: string | undefined) {
    if (!note) return value
    if (value?.split("\n").includes(note)) return value
    return [value, note].filter(Boolean).join("\n")
  }

  private cancelledPR(job: Job, sha?: string, message = CANCELLED_MESSAGE, claim?: JobClaim) {
    return this.emit(job, { type: "CANCEL_TO_REVIEW", health: cancelledHealth(message),
      ...(sha && job.artifact ? { artifact: { ...job.artifact, sha } } : {}) }, undefined, claim)
  }

  private executionFailed(job: Job, error: ActionError, retired = false, claim?: JobClaim) {
    const failures = (job.retry?.failures ?? 0) + 1
    const exhausted = !error.retryable || failures >= this.options.policy().attempts
    const at = this.options.clock()
    if (exhausted && job.artifact) {
      this.emit(job, { type: "EXECUTION_FAILED_EXHAUSTED", retryEligibleAt: at, fence: retired, health: {
        kind: "blocked", code: job.conflict ? "conflict_failed" : "execution_failed",
        message: job.conflict ? `${error.message} Conflict work remains in the assigned worktree. Retry conflict resolution or inspect the worktree before replacing it with ordinary rework.` : error.message } }, undefined, claim)
    } else if (exhausted && !job.artifact) {
      this.emit(job, { type: "EXECUTION_FAILED_EXHAUSTED", retryEligibleAt: at, fence: retired,
        health: { kind: "blocked", code: "execution_failed", message: error.message } }, undefined, claim)
    } else {
      this.emit(job, { type: "EXECUTION_FAILED_RETRY", retryEligibleAt: at, fence: retired,
        health: { kind: "backoff", code: "retry_scheduled", message: this.options.report(error) },
        retry: { failures, due: this.backoff(failures, error.retryAt) } }, undefined, claim)
    }
  }

  private wait(job: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string, claim?: JobClaim) {
    const retryableState = ["workspace_sync", "candidate_changed", "conflict_unresolved"].includes(code)
    if (job.health?.kind !== kind || job.health.code !== code || job.health.message !== message ||
        retryableState && job.retryEligibleAt === undefined) {
      this.emit(job, { type: "WAIT", health: { kind, code, message }, retryEligible: retryableState }, undefined, claim)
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
    const controlEvent = { ...(receipt ? { control: receipt } : {}), ...(command ? { command } : {}) }
    const at = command?.at ?? this.options.clock()
    if (action === "cancel" && job.phase !== "done") return Boolean(this.emit(job, { type: "CANCEL_REQUESTED", ...controlEvent }))
    if (action === "retry" && job.phase === "done" && (job.outcome === "failed" || job.outcome === "cancelled") && !job.artifact) {
      return Boolean(this.emit(job, { type: "RETRY_REENQUEUED", operationStartedAt: at, ...controlEvent }))
    }
    if (action === "retry" && job.phase === "review" && (job.feedback || job.conflict) && !job.cancellation &&
        ["execution_failed", "manual_orphan_recovery"].includes(job.health?.code ?? "")) {
      return Boolean(this.emit(job, { type: "RETRY_REWORK_QUEUED", operationStartedAt: at,
        clearPrevious: job.health?.code === "manual_orphan_recovery", ...controlEvent }))
    }
    if (action === "retry" && job.phase === "review" && !job.pendingDelivery &&
        ["merge_rejected", "completion_stale", "pull_head_changed", "completion_rejected"].includes(job.health?.code ?? "")) {
      if (receipt) this.emit(job, { type: "CONTROL_RECORDED", ...controlEvent })
      return false
    }
    if (action === "retry" && job.phase !== "done" && job.phase !== "executing" && !job.cancellation) {
      return Boolean(this.emit(job, { type: "RETRY_CLEARED", operationStartedAt: at, ...controlEvent }))
    }
    if (receipt) this.emit(job, { type: "CONTROL_RECORDED", ...controlEvent })
    return false
  }

  private lost(): never { throw new SupersededClaimError() }
}
