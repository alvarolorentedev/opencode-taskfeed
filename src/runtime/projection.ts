import { executionSelection, type Job } from "../core/job.js"
import { canDeleteJob, canRecoverOrphan } from "../core/controls.js"
import type { JobView } from "../ui/contracts.js"
import { redact } from "../util/redact.js"

export function projectJob(job: Job, retryLimit?: number): JobView {
  const phase = job.phase
  const health = job.health
  const status: JobView["status"] =
    phase === "done" ? job.outcome === "failed" || job.outcome === "external_change" ? "failed" : job.outcome === "cancelled" || job.outcome === "closed" ? "cancelled" : "completed"
      : health?.kind === "blocked" || health?.kind === "unknown" ? "blocked"
      : phase === "queued" ? "queued"
      : phase === "review" && job.pendingDelivery?.origin === "automatic" ? "publishing"
      : phase === "review" ? "awaiting_approval"
      : phase === "publishing" ? "publishing"
      : phase === "executing" && job.request?.dispatched ? "running"
      : "starting"
  const selected = executionSelection(job)
  const execution = { type: selected.type === "workflow" ? "workflow" as const : "agent" as const, name: selected.name }
  const message = health ? redact(health.message).slice(0, 1000) : undefined
  return {
    jobID: job.id, status, phase, outcome: job.outcome, summary: job.summary ? redact(job.summary).slice(0, 1000) : undefined, attempts: job.attempt, revision: job.revision, execution,
    remainingAttempts: retryLimit !== undefined && phase === "queued" && job.retry && !job.cancellation ? Math.max(0, retryLimit - job.retry.failures) : undefined,
    priority: (["high", "normal", "low"] as const)[job.priority]!,
    task: {
      source: "github", repository: job.issue.repository, issueNumber: job.issue.number, title: job.issue.title, issueURL: job.issue.url,
    },
    branch: job.workspace?.branch ?? null,
    commitSHA: (phase === "publishing" ? job.candidate ?? job.artifact?.sha : job.artifact?.sha ?? job.candidate) ?? null,
    pullRequestURL: job.artifact?.url ?? null, pullRequestNumber: job.artifact?.number ?? null,
    publication: job.artifact ? { status: "published", mergeCommitSHA: job.mergeCommit }
      : !job.publication ? { status: "disabled" } : null,
    workspaceDirectory: job.workspace?.directory ?? null, sessionID: job.handle?.sessionID ?? job.handle?.rootSessionID ?? job.previous?.sessionID ?? null,
    runID: job.handle?.runID ?? job.previous?.runID ?? null,
    capacity: job.reserved ? { token: job.request?.id ?? job.id, generation: job.attempt,
      state: health?.kind === "unknown" ? "ambiguous" : "active" } : null,
    queueReason: phase === "queued" ? message ?? "Waiting for execution capacity" : null,
    blocker: status === "blocked" || status === "failed" ? { code: health?.code ?? "external_change", message: message ?? "The remote artifact changed", at: job.updated } : null,
    waiting: health?.kind === "waiting" ? { scope: phase === "executing" ? "execution" : "delivery",
      code: job.pendingDelivery?.origin === "automatic" ? "automatic_delivery" : health.code, message: message!, since: job.updated } : null,
    createdAt: job.created, updatedAt: job.updated, startedAt: job.started ?? null,
    completedAt: phase === "done" ? job.updated : null, lastError: status === "blocked" || status === "failed" ? message ?? null : null,
    canRecoverOrphan: canRecoverOrphan(job), canDelete: canDeleteJob(job),
  }
}
