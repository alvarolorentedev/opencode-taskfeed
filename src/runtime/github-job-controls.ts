import type { ControlRequest, IssueSummary, Job } from "../core/types.js"
import type { ProjectStore } from "../storage/jobs.js"
import type { ReadyBackends } from "./backends.js"
import { executeControl, Refusal, type ControlActions } from "./job-controls.js"
import { errorMessage } from "./provider-utils.js"
import { stableHash } from "../util/ids.js"
import { redact } from "../util/redact.js"
import { GitHubError } from "../sources/github/client.js"

const REQUEST_LIFETIME_MS = 7 * 86_400_000

export class GitHubJobControls {
  private readonly remotePollAt = new Map<string, number>()
  private readonly operationRetry = new Map<string, { failures: number; retryAt: number }>()

  constructor(private readonly options: {
    store: ProjectStore
    now: () => number
    decisionPollMs: number
    isLeader: () => Promise<boolean>
    requireLeader: (action: string) => Promise<void>
    actions: ControlActions
    postcondition: (control: ControlRequest) => Promise<string>
    isolateJob: (job: Job, work: () => Promise<void>) => Promise<void>
    warn: (message: string) => void
  }) {}

  refresh(): void {
    this.remotePollAt.clear()
  }

  readyEvidence(admission: NonNullable<Job["admission"]>): string {
    return stableHash(JSON.stringify([...admission.labels].sort((a, b) => a.name.localeCompare(b.name))), 32)
  }

  async queueReadyReconsideration(job: Job, issue: IssueSummary, backend: ReadyBackends): Promise<void> {
    if (!["failed", "blocked", "cancelled"].includes(job.status)) return
    const admission = await backend.source.authorizeAdmission(issue, this.enqueuePolicy(backend))
    if (admission.repository !== job.task.repository || admission.issueNumber !== job.task.issueNumber || admission.issueURL !== job.task.issueURL) {
      throw new Refusal("The ready event does not match the admitted issue")
    }
    if (admission.admittedAt < (job.admission?.admittedAt ?? job.task.enqueuedAt)) return
    const digest = this.readyEvidence(admission)
    if (job.admission ? digest === this.readyEvidence(job.admission) : admission.admittedAt <= job.task.enqueuedAt) return
    if (admission.admittedAt < this.options.now() - REQUEST_LIFETIME_MS) {
      this.options.warn(`Issue #${issue.number} has an expired reconsideration label. Remove and reapply it to request recovery.`)
      return
    }
    const id = `ready_${stableHash(job.taskKey + digest, 32)}`
    await this.options.store.enqueueControl({
      id, action: "reconsider", jobID: job.jobID, remote: { kind: "label", digest },
      at: admission.admittedAt, requestedBy: admission.actor,
    })
  }

  private enqueuePolicy(backend: ReadyBackends) {
    return { triggerLabels: backend.config.config.source.labels, enqueueUsers: backend.config.enqueueUsers }
  }

  async discoverRemoteComments(job: Job, backend: ReadyBackends, pollIntervalMs = this.options.decisionPollMs): Promise<void> {
    // A confirmed missing/deleted issue has no comments to discover.
    if (job.externalOutcome?.kind === "missing") return
    const now = this.options.now()
    if (now - (this.remotePollAt.get(job.jobID) ?? -Infinity) < pollIntervalMs) return
    this.remotePollAt.set(job.jobID, now)
    let comments
    try {
      comments = await backend.source.readDecisions(job, "control")
    } catch (error) {
      if (error instanceof GitHubError && error.retryable) this.remotePollAt.delete(job.jobID)
      throw error
    }
    for (const comment of comments) {
      const first = comment.body.trim().split(/\s+/u)
      if (first[0] !== "/taskfeed" || ["approve", "request-changes", "outcome"].includes(first[1] ?? "")) continue
      const at = Date.parse(comment.createdAt)
      if (!Number.isSafeInteger(comment.id) || comment.id <= 0 || !Number.isFinite(at)) continue
      const actions = { status: "status", resume: "resume_job", recover: "recover", retry: "retry", cancel: "cancel" } as const
      const command = first[1]
      const action = first.length === 2 && command && Object.hasOwn(actions, command)
        ? actions[command as keyof typeof actions] : "invalid"
      const id = `github_${stableHash(job.taskKey, 16)}_${comment.id}`
      if (at < Math.max(Math.floor(job.createdAt / 1000) * 1000, now - REQUEST_LIFETIME_MS)) continue
      if (at > now + 60_000) continue
      await this.options.store.enqueueControl({
        id, action, jobID: job.jobID, at, requestedBy: comment.author,
        remote: { kind: "comment", id: comment.id, digest: stableHash(comment.body, 64) },
      })
    }
  }

  async processRemoteControls(backend: ReadyBackends): Promise<void> {
    for (const control of await this.options.store.controls()) {
      if (!control.remote || !control.jobID || control.reported) continue
      if ((this.operationRetry.get(control.id)?.retryAt ?? 0) > this.options.now()) continue
      if (!(await this.options.isLeader())) return
      const job = await this.options.store.get(control.jobID)
      if (!job || job.task.repository !== backend.config.repository || await this.options.store.removalForJob(job.jobID) || job.externalOutcome?.kind === "missing") continue
      await this.options.isolateJob(job, async () => {
        const remote = control.remote!
        let result = control
        if (control.status === "pending") {
          let outcome: "succeeded" | "refused" | "failed" = "succeeded"
          let message: string
          try {
            if (control.startedRevision !== undefined && job.revision !== control.startedRevision) {
              message = `Taskfeed reconciled the request after job state changed. ${await this.options.postcondition(control)}`
            } else {
              if (control.at < this.options.now() - REQUEST_LIFETIME_MS) throw new Refusal("The request expired. Submit a fresh command")
              if (remote.kind === "comment") {
                const live = await backend.source.getComment(job.task.repository, job.task.issueNumber, remote.id)
                if (!live || live.createdAt !== live.updatedAt || stableHash(live.body, 64) !== remote.digest ||
                  live.author !== control.requestedBy || !backend.config.enqueueUsers.includes(live.author.toLowerCase())) {
                  throw new Refusal("The command was edited, deleted or its author is outside approvals.enqueue_users")
                }
              } else {
                const live = await this.authorizeJobReady(job, backend)
                if (!live || this.readyEvidence(live) !== remote.digest) throw new Refusal("The authorized ready event is no longer active")
              }
              await this.options.requireLeader("execute a GitHub control")
              await this.options.store.updateControl(control.id, { startedRevision: job.revision })
              if (control.action === "invalid") throw new Refusal("Use /taskfeed status, resume, recover, retry or cancel with no extra arguments")
              if (control.action === "reconsider") {
                if (["blocked", "failed", "cancelled"].includes(job.status)) await this.options.actions.resumeJob(job.jobID)
              } else if (control.action !== "status") {
                await executeControl(control, this.options.actions)
              }
              message = await this.options.postcondition(control)
            }
          } catch (error) {
            if (error instanceof GitHubError && error.retryable) {
              this.deferControl(control.id, error)
              this.options.warn(`GitHub control ${control.id} is deferred until ${new Date(this.operationRetry.get(control.id)!.retryAt).toISOString()}`)
              return
            }
            outcome = error instanceof Refusal ? "refused" : "failed"
            message = errorMessage(error)
          }
          result = (await this.options.store.completeControl(control.id, outcome, redact(message))) ?? control
        }
        if (result.status === "pending") return
        try {
          await backend.source.upsertComment({
            repository: job.task.repository, issueNumber: job.task.issueNumber,
            marker: `<!-- taskfeed:control:${control.id} -->`,
            body: `Taskfeed ${control.action} ${result.status}. ${result.message ?? ""}`,
          })
        } catch (error) {
          if (error instanceof GitHubError && error.retryable) {
            this.deferControl(control.id, error)
            return
          }
          throw error
        }
        if (remote.kind === "label") {
          try {
            const live = await this.authorizeJobReady(job, backend)
            if (live && this.readyEvidence(live) === remote.digest) {
              await backend.source.applyLabels({
                repository: job.task.repository, issueNumber: job.task.issueNumber,
                add: [], remove: backend.config.config.source.labels,
              })
            }
          } catch (error) {
            if (error instanceof GitHubError && error.retryable) {
              this.deferControl(control.id, error)
              return
            }
            throw error
          }
        }
        await this.options.store.updateControl(control.id, { reported: true })
        this.operationRetry.delete(control.id)
      })
    }
  }

  private deferControl(id: string, error: GitHubError): void {
    const failures = Math.min((this.operationRetry.get(id)?.failures ?? 0) + 1, 16)
    const retryAt = error.retryAt ?? this.options.now() + Math.min(300_000, 5_000 * 2 ** (failures - 1))
    this.operationRetry.set(id, { failures, retryAt })
  }

  async authorizeJobReady(job: Job, backend: ReadyBackends) {
    return await backend.source.authorizeAdmission({
      repository: job.task.repository, number: job.task.issueNumber, title: job.task.title,
      url: job.task.issueURL, updatedAt: job.task.updatedAt, labels: [],
    }, this.enqueuePolicy(backend)).catch((error) => {
      if (["forbidden", "not_found"].includes((error && typeof error === "object" && "code" in error ? String(error.code) : ""))) return undefined
      throw error
    })
  }
}
