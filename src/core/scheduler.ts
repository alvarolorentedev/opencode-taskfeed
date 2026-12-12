import { change, createJob, type Artifact, type Feedback, type Intake, type Job } from "./job.js"

export class ActionError extends Error {
  constructor(message: string, readonly retryable = false, readonly retryAt?: number) { super(message) }
}

export type ExecutionStatus =
  | { kind: "unknown" | "active" | "waiting"; message?: string; handle?: Job["handle"]; deadlinePassed?: boolean }
  | { kind: "not_admitted" }
  | { kind: "success"; summary?: string; handle?: Job["handle"]; noChange?: boolean }
  | { kind: "failure" | "cancelled"; message?: string; retryable?: boolean }

type Pull = { kind: "open" | "closed" } | { kind: "changed"; terminal?: boolean } | { kind: "merged"; sha?: string }
export interface Observation {
  ready: readonly Intake[]
  issues: ReadonlyMap<string, "open" | "closed">
  pulls: ReadonlyMap<string, Pull>
  waiting: ReadonlyMap<string, string>
  controls: readonly { jobID: string; action: "cancel" | "retry"; id: string }[]
}

export interface TaskSource {
  observe(jobs: readonly Job[], discover: boolean): Promise<Observation>
  authorize(intake: Intake): Promise<Intake>
  consume(intake: Intake): Promise<void>
  requirements(job: Job): Promise<string>
}

export interface WorkspacePort {
  prepare(job: Job, savePlan: (plan: NonNullable<Job["plan"]>) => void): Promise<NonNullable<Job["workspace"]>>
  candidate(job: Job): Promise<{ sha: string; unchanged: boolean }>
}

export interface ExecutionProvider {
  validate(job: Job): Promise<Job["policy"]>
  requestID(job: Job): string
  admit(job: Job, verify: () => Promise<void>, saveHandle: (handle: NonNullable<Job["handle"]>) => void): Promise<NonNullable<Job["handle"]>>
  observe(job: Job): Promise<ExecutionStatus>
  cancel(job: Job, verify: () => Promise<void>): Promise<void>
}

export type PublicationRecovery =
  | { kind: "published"; artifact: Artifact }
  | { kind: "partial" | "absent" | "unknown" }

export type MergeResult = false | { sha: string } | { kind: "unknown" }

export interface Delivery {
  publish(job: Job, verify: () => Promise<void>): Promise<Artifact>
  recoverPublication(job: Job): Promise<PublicationRecovery>
  feedback(job: Job): Promise<Feedback | undefined>
  authorizeFeedback(job: Job): Promise<boolean>
  merge(job: Job, verify: () => Promise<void>): Promise<MergeResult>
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
  autonomous: boolean
  reviewers?: readonly string[]
  selection: Job["selection"]
  attempts: number
  iterations: number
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
    policy: () => SchedulePolicy; verifyPolicy?: () => Promise<SchedulePolicy>; report: (error: unknown) => string
  }) {}

  private livePolicy() { return this.options.verifyPolicy?.() ?? Promise.resolve(this.options.policy()) }

  refresh() { this.nextPoll = 0 }

  private save(job: Job, patch: Partial<Job>, limit?: number): Job | undefined {
    const next = change(job, this.options.clock(), patch)
    return this.options.store.save(job, next, limit) ? next : undefined
  }

  private due(job: Job): boolean {
    return job.health?.kind !== "blocked" && (!job.retry || job.retry.due <= this.options.clock())
  }

  private backoff(failures: number, until = 0): number {
    return Math.max(until, this.options.clock() + Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6)))
  }

  private failure(job: Job, error: unknown, patch: Partial<Job> = {}) {
    const policy = this.options.policy()
    const failures = (job.retry?.failures ?? 0) + 1
    const retry = error instanceof ActionError && error.retryable && failures < policy.attempts
    this.save(job, {
      ...patch,
      health: { kind: retry ? "backoff" : "blocked", code: retry ? "retry_scheduled" : "action_failed", message: this.options.report(error) },
      retry: retry ? { failures, due: this.backoff(failures, error.retryAt) } : undefined,
    })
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
      for (const control of observed.controls) {
        const job = store.get(control.jobID)
        if (job && !job.controls.includes(control.id)) this.control(job, control.action, control.id)
      }
      for (const candidate of observed.ready) {
        try { await this.enqueue(candidate) }
        catch (error) {
          this.error = this.options.report(error)
          if (error instanceof ActionError && error.retryable) throw error
        }
      }
      this.failures = 0
      this.lastSuccess = this.options.clock()
      return true
    } catch (error) {
      this.error = this.options.report(error)
      this.nextPoll = error instanceof ActionError && !error.retryable ? Number.POSITIVE_INFINITY
        : Math.max(this.nextPoll, this.backoff(++this.failures, error instanceof ActionError ? error.retryAt : undefined))
      return false
    }
  }

  async enqueue(candidate: Intake) {
    const { source, store } = this.options
    if (store.seen(candidate.issue.key)) return
    const policy = await this.livePolicy()
    const intake = await source.authorize(candidate)
    const job = createJob(intake, {
      id: this.options.id(), project: this.options.project, now: this.options.clock(),
      selection: policy.selection, publication: policy.publication, autonomous: policy.autonomous, reviewers: policy.reviewers,
    })
    if (!store.insert(job)) return
    store.assertCurrent(job)
    await source.consume(intake)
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
    for (const job of queued.filter((job) => job.cancellation || this.observation?.issues.get(job.issue.key) === "closed")) {
      await this.run(job, fresh)
    }
    const candidates = queued.filter((job) => !job.cancellation && this.due(job) &&
      this.observation?.issues.get(job.issue.key) === "open")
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
    const policy = this.options.policy()
    let job = store.get(initial.id)
    if (!job || job.phase === "done") return
    const pull = this.observation?.pulls.get(job.id)
    const closed = this.observation?.issues.get(job.issue.key) === "closed"
    if (job.phase === "executing") {
      if ((closed || pull?.kind === "closed" || pull?.kind === "merged" || pull?.kind === "changed") && !job.cancellation) {
        job = this.save(job, { cancellation: true }) ?? job
      }
      await this.execute(job)
      return
    }
    if (pull?.kind === "merged" && (job.phase !== "publishing" || job.artifact?.sha === job.candidate)) {
      this.save(job, { phase: "done", outcome: "merged", mergeCommit: pull.sha, mergeIntent: undefined,
        publicationIntent: undefined, health: undefined, retry: undefined })
      return
    }
    let mergeSettled = false
    if (job.mergeIntent) {
      if (!fresh || !pull) {
        this.wait(job, "unknown", "merge_unconfirmed", "The dispatched merge has no confirmed outcome")
        return
      }
      job = this.save(job, { mergeIntent: undefined, health: undefined, retry: undefined }) ?? this.lost()
      mergeSettled = true
    }
    if (job.cancellation || closed || pull?.kind === "closed") {
      if (job.phase === "publishing" && job.publicationIntent) {
        const recovery = await delivery.recoverPublication(job).catch(() => ({ kind: "unknown" as const }))
        if (recovery.kind === "unknown") {
          this.wait(job, "unknown", "publication_unconfirmed", "The dispatched publication has no confirmed outcome")
          return
        }
        job = this.save(job, {
          ...(recovery.kind === "published" ? { artifact: recovery.artifact } : {}), publicationIntent: undefined,
        }) ?? this.lost()
      }
      this.save(job, { phase: "done", outcome: job.cancellation ? "cancelled" : "closed", health: undefined,
        retry: undefined, publicationIntent: undefined })
      return
    }
    if (pull?.kind === "changed" && pull.terminal) {
      this.save(job, { phase: "done", outcome: "external_change",
        health: { kind: "blocked", code: "external_change", message: "The remote closed or merged a different candidate" } })
      return
    }
    if (pull?.kind === "changed" && job.phase !== "publishing") {
      this.wait(job, "blocked", "candidate_changed", "The pull request no longer matches the scanned candidate")
      return
    }
    if (!this.due(job)) return
    try {
      if (job.phase === "publishing") {
        if (!policy.publication) throw new ActionError("Publication is disabled in current configuration")
        if (!job.candidate) {
          const candidate = await workspace.candidate(job)
          if (candidate.unchanged && !job.artifact) {
            this.save(job, { phase: "done", outcome: "no_change", summary: job.summary,
              publicationIntent: undefined, health: undefined, retry: undefined })
            return
          }
          job = this.save(job, { candidate: candidate.unchanged ? job.artifact!.sha : candidate.sha }) ?? this.lost()
        }
        let current = job
        const artifact = await delivery.publish(current, async () => {
          if (!(await this.livePolicy()).publication) throw new ActionError("Publication authorization was revoked")
          store.assertCurrent(current)
          if (!current.publicationIntent) current = this.save(current, { publicationIntent: this.options.clock() }) ?? this.lost()
        })
        this.save(current, { phase: "review", artifact, publicationIntent: undefined, health: undefined, retry: undefined })
      } else if (job.phase === "review") {
        if (!policy.enabled || !fresh) return
        const feedback = await delivery.feedback(job)
        if (feedback && !job.reviews.includes(feedback.id)) {
          if (job.mergeIntent) {
            this.wait(job, "unknown", "merge_unconfirmed", "Wait for the dispatched merge to settle before starting rework")
            return
          }
          if (job.iterations >= policy.iterations) {
            this.wait(job, "blocked", "feedback_limit", "Review iteration limit reached")
            return
          }
          this.save(job, {
            phase: "queued", feedback, previous: job.handle, handle: undefined, request: undefined,
            iterations: job.iterations + 1, health: undefined, retry: undefined,
          })
        } else if (!mergeSettled && job.autonomous && policy.autonomous && policy.publication) {
          let pending = job
          const result = await delivery.merge(pending, async () => {
            const live = await this.livePolicy()
            if (!live.enabled || !live.publication || !live.autonomous) throw new ActionError("Merge authorization was revoked")
            store.assertCurrent(pending)
            if (!pending.mergeIntent) pending = this.save(pending, { mergeIntent: this.options.clock() }) ?? this.lost()
          })
          if (result && "sha" in result) this.save(pending, { phase: "done", outcome: "merged", mergeCommit: result.sha,
            mergeIntent: undefined, health: undefined, retry: undefined })
          else if (result && "kind" in result) this.wait(pending, "unknown", "merge_unconfirmed", "The dispatched merge has no confirmed outcome")
          else if (pending.mergeIntent) this.save(pending, { mergeIntent: undefined, health: undefined, retry: undefined })
        }
      } else if (job.phase === "queued" && this.observation?.issues.get(job.issue.key) === "open" && policy.enabled) {
        const waiting = this.observation.waiting.get(job.issue.key)
        if (waiting) { this.wait(job, "waiting", "dependency", waiting); return }
        if (job.feedback && !await delivery.authorizeFeedback(job)) {
          this.save(job, { phase: "review", feedback: undefined, health: undefined, retry: undefined })
          return
        }
        let current = job
        if (!current.workspace) {
          const prepared = await workspace.prepare(current, (plan) => {
            current = this.save(current, { plan }) ?? this.lost()
          })
          current = this.save(current, { workspace: prepared }) ?? this.lost()
        }
        const provider = this.options.execution(current.selection)
        const pinned = await provider.validate(current)
        const prompt = await source.requirements(current)
        const attempt = current.attempt + 1
        const requestID = provider.requestID({ ...current, attempt })
        const reserved = this.save(current, {
          phase: "executing", attempt, policy: pinned, started: this.options.clock(),
          request: { id: requestID, prompt, dispatched: false }, health: undefined,
        }, policy.concurrency)
        if (reserved) await this.execute(reserved)
      }
    } catch (error) {
      const current = store.get(job.id)
      if (current?.phase === job.phase) this.failure(current, error)
    }
  }

  private async execute(initial: Job) {
    const { store, workspace, delivery } = this.options
    let job = initial
    try {
      const provider = this.options.execution(job.selection)
      if (!job.request?.dispatched) {
        if (job.cancellation) {
          this.save(job, { phase: "done", outcome: "cancelled", health: undefined, retry: undefined })
          return
        }
        if (!job.request) throw new ActionError("Execution intent is missing")
        if (job.feedback && !await delivery.authorizeFeedback(job)) {
          this.save(job, { phase: "queued", request: undefined, health: undefined, retry: undefined })
          return
        }
        job = this.save(job, {
          request: { ...job.request, dispatched: true },
          reviews: job.feedback && !job.reviews.includes(job.feedback.id) ? [...job.reviews, job.feedback.id] : job.reviews,
        }) ?? this.lost()
        const handle = await provider.admit(job, async () => {
          store.assertCurrent(job)
          if (!(await this.livePolicy()).enabled) throw new AdmissionRejected("Scheduling authorization was revoked")
          if (job.feedback && !await delivery.authorizeFeedback(job)) throw new AdmissionRejected("The external review changed before admission")
          store.assertCurrent(job)
        }, (handle) => {
          job = this.save(job, { handle }) ?? this.lost()
        })
        this.save(job, { handle })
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
          job = this.save(job, { handle: status.handle }) ?? this.lost()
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
        const confirmedMerge = merged?.kind === "merged" && job.artifact?.sha === job.candidate ? merged : undefined
        this.save(job, { phase: "done", outcome: confirmedMerge ? "merged" : "cancelled",
          ...(confirmedMerge?.kind === "merged" && confirmedMerge.sha ? { mergeCommit: confirmedMerge.sha } : {}),
          mergeIntent: undefined, health: undefined, retry: undefined })
      } else if (status.kind === "not_admitted" || status.kind === "failure") {
        this.executionFailed(job, new ActionError(status.kind === "failure" ? status.message ?? "Execution failed" : "Execution was not admitted", status.kind === "not_admitted" || status.retryable))
      } else if (status.kind === "success") {
        const patch = { summary: status.summary, handle: status.handle ?? job.handle, health: undefined, retry: undefined }
        if (!job.publication) this.save(job, { ...patch, phase: "done", outcome: "local" })
        else {
          try {
            const candidate = await workspace.candidate(job)
            if (status.noChange && !candidate.unchanged) throw new ActionError("Provider reported no changes but the candidate changed")
            if (!job.artifact && candidate.unchanged) this.save(job, { ...patch, phase: "done", outcome: "no_change" })
            else this.save(job, { ...patch, phase: "publishing", candidate: candidate.unchanged ? job.artifact!.sha : candidate.sha })
          } catch (error) {
            // Execution has finished. Repairing the candidate must not re-admit it.
            this.save(job, { ...patch, phase: "publishing", candidate: undefined, publicationIntent: undefined,
              health: { kind: "blocked", code: "candidate_unavailable", message: this.options.report(error) } })
          }
        }
      }
    } catch (error) {
      if (error instanceof AdmissionRejected) this.executionFailed(job, error)
      else this.wait(job, "unknown", "execution_unconfirmed", this.options.report(error))
    }
  }

  private executionFailed(job: Job, error: ActionError) {
    const failures = (job.retry?.failures ?? 0) + 1
    const exhausted = !error.retryable || failures >= this.options.policy().attempts
    if (exhausted && job.artifact) {
      this.save(job, { phase: "review", request: undefined, handle: undefined,
        health: { kind: "blocked", code: "execution_failed", message: error.message }, retry: undefined })
    } else if (exhausted && !job.artifact) {
      this.save(job, { phase: "done", outcome: "failed", health: { kind: "blocked", code: "execution_failed", message: error.message }, retry: undefined })
    } else {
      this.failure(job, error, { phase: "queued", request: undefined, handle: undefined })
    }
  }

  private wait(job: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string) {
    if (job.health?.kind !== kind || job.health.code !== code || job.health.message !== message) {
      this.save(job, { health: { kind, code, message } })
    }
  }

  control(job: Job, action: "retry" | "cancel", receipt?: string): boolean {
    const controls = receipt ? [...job.controls, receipt] : job.controls
    if (action === "cancel" && job.phase !== "done") return Boolean(this.save(job, { cancellation: true, controls }))
    if (action === "retry" && job.phase === "done" && (job.outcome === "failed" || job.outcome === "cancelled") && !job.artifact) {
      return Boolean(this.save(job, { phase: "queued", outcome: undefined, cancellation: undefined, request: undefined,
        handle: undefined, health: undefined, retry: undefined, archived: false, controls }))
    }
    if (action === "retry" && job.phase === "review" && job.feedback && job.health?.code === "execution_failed" && !job.cancellation) {
      return Boolean(this.save(job, { phase: "queued", request: undefined, handle: undefined,
        health: undefined, retry: undefined, controls }))
    }
    if (action === "retry" && job.phase !== "done" && job.phase !== "executing" && !job.cancellation) {
      return Boolean(this.save(job, { controls, health: undefined, retry: undefined }))
    }
    if (receipt) this.save(job, { controls })
    return false
  }

  private lost(): never { throw new Error("Taskfeed claim was superseded") }
}

export class AdmissionRejected extends ActionError {}
