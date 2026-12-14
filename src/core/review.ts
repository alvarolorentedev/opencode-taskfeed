import type { Job } from "./job.js"
import { ORPHAN_RECOVERY_CODE } from "./controls.js"
import { ActionError, type Delivery, type MergeResult } from "./ports.js"
import { stableHash } from "../util/ids.js"

export type PullObservation =
  | { kind: "open"; sha?: string }
  | { kind: "closed" }
  | { kind: "changed"; terminal?: boolean }
  | { kind: "merged"; sha?: string }

export interface ReviewPolicy {
  enabled: boolean
  publication: boolean
  deliveryMode: "manual" | "automatic"
  attempts: number
  conflictAgent?: string
}

export function pullRevisionPatch(job: Job, pull: PullObservation | undefined, now = Date.now()): Partial<Job> | undefined {
  if (!job.artifact || pull?.kind !== "open" || !pull.sha || pull.sha === job.artifact.sha) return
  if (job.phase === "review" && pull.sha === job.candidate) {
    return {
      phase: "review", artifact: { ...job.artifact, sha: pull.sha }, candidate: pull.sha,
      pendingDelivery: undefined,
      reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined,
      feedback: undefined, conflict: undefined, retry: undefined, retryEligibleAt: undefined,
      operationGeneration: job.operationGeneration + 1, operationStartedAt: now,
      request: undefined, handle: undefined, previous: undefined, cancellation: undefined,
      health: { kind: "waiting", code: "publication_recovered", message: "Taskfeed observed its recorded candidate on the PR while already in Review. Review this revision and use /taskfeed rework or /taskfeed merge." },
    }
  }
  if (job.phase === "publishing" && pull.sha === job.candidate) return
  return {
    phase: "review", artifact: { ...job.artifact, sha: pull.sha }, candidate: undefined, pendingDelivery: undefined,
    reviewWindow: undefined, reviewNotice: undefined, reviewContext: undefined, feedback: undefined, retry: undefined,
    operationGeneration: job.operationGeneration + 1, operationStartedAt: now, retryEligibleAt: undefined,
    conflict: undefined, request: undefined, handle: undefined, previous: undefined, cancellation: undefined,
    health: { kind: "waiting", code: "external_head_adopted", message: `The PR head changed outside Taskfeed to ${pull.sha}. Taskfeed adopted the published revision and preserved local or unpublished work in the assigned worktree. Review this PR and use /taskfeed rework or /taskfeed merge.` },
  }
}

export function conflictPrompt(job: Job): string {
  const workspace = job.workspace
  const target = job.conflict?.targetSHA
  if (!workspace || !job.artifact || !target) throw new ActionError("Conflict resolution target commit is not recorded")
  return [
    `Work in the assigned worktree on the implementation branch and integrate the recorded target commit with a normal Git merge: git merge ${target}.`,
    "Resume a matching unfinished merge if one is in progress. If a resolution was already committed, validate that commit rather than repeating the merge.",
    "Preserve the existing implementation and relevant incoming changes. Resolve only the conflicts needed to integrate the target commit.",
    "Run relevant validation for the affected files.",
    "Commit the merge resolution.",
    "Do not rebase, reset, discard unrelated work, force-push, push, or directly merge the GitHub pull request.",
    "Do not make unrelated functional changes or refactor. Taskfeed handles publication and delivery.",
    "",
    `Issue: #${job.issue.number} — ${job.issue.title}`,
    `Pull request: #${job.artifact.number} (${job.artifact.url})`,
    `Worktree: ${workspace.directory}`,
    `Branch: ${workspace.branch}`,
    `Target branch: ${workspace.baseBranch ?? job.artifact.base}`,
    `Published implementation commit: ${job.artifact.sha}`,
    `Fetched target commit: ${target}`,
  ].join("\n")
}

/** Review-phase decision handling, invoked by the single scheduler. */
export async function reviewJob(job: Job, pull: PullObservation | undefined, options: {
  delivery: Delivery
  workspace: { canReplaceConflict?(job: Job): Promise<boolean> }
  policy: () => ReviewPolicy
  clock: () => number
  report: (error: unknown) => string
  due: (job: Job) => boolean
  save: (job: Job, patch: Partial<Job>) => Job | undefined
  wait: (job: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string) => void
  assertCurrent: (job: Job) => void
  acknowledgeCommand?: (id: string) => void
  failure: (job: Job, error: ActionError, status: "ready" | "uncertain") => void
}): Promise<void> {
  const { delivery } = options
  const policy = options.policy()
  if (!policy.enabled) return

  const pending = job.pendingDelivery
  if (pending?.origin === "automatic" && policy.deliveryMode === "manual") {
    if (pending.status === "accepted") { await deliver(job, pull, options); return }
    if (pending.status === "uncertain" && pull?.kind !== "open") {
      options.wait(job, "waiting", "automatic_delivery_observing", "Automatic delivery was in flight when configuration changed. Taskfeed is observing the PR before returning it to manual review.")
      return
    }
    job = save(options, job, { pendingDelivery: undefined, retry: undefined,
      health: { kind: "waiting", code: "delivery_mode_changed", message: "Automatic delivery was disabled before a merge was confirmed. Reviewers must now explicitly deliver or rework this PR." } })
  }

  // Publication-derived authorization is intentionally independent of the human
  // review timestamp fence. It already names the verified publication and SHA.
  if (job.pendingDelivery?.origin === "automatic" && policy.deliveryMode === "automatic") {
    if (job.health?.kind === "blocked") {
      await actionableReview(job, options)
      return
    }
    await deliver(job, pull, options)
    return
  }
  // An uncertain or accepted merge must be observed before another command or execution.
  if (job.pendingDelivery && job.pendingDelivery.status !== "ready") {
    await deliver(job, pull, options)
    return
  }

  // A confirmed conflict is already authorized for its dedicated execution, which
  // starts a fresh retry budget. Execution identity stays monotonic.
  if (job.conflict && !job.conflict.failed) {
    if (options.due(job)) save(options, job, { phase: "queued", candidate: undefined, request: undefined, handle: undefined,
      reviewWindow: undefined, reviewNotice: undefined, operationGeneration: job.operationGeneration + 1,
      operationStartedAt: options.clock(), retryEligibleAt: undefined, cancellation: undefined, retry: undefined })
    return
  }

  const reviewed = await actionableReview(job, options)
  if (!reviewed) return
  job = reviewed

  const feedback = await delivery.feedback(job)
  if (feedback && !job.reviews.includes(feedback.id)) {
    if (job.conflict) {
      const safe = job.conflict.failed && options.workspace.canReplaceConflict
        ? await options.workspace.canReplaceConflict(job) : false
      if (!safe) {
        options.wait(job, "blocked", "conflict_unresolved", "A merge conflict execution is still required. Taskfeed will not run ordinary rework in a worktree containing unresolved merge work.")
        return
      }
    }
    const saved = options.save(job, {
      phase: "queued", feedback, conflict: undefined, pendingDelivery: undefined,
      reviewWindow: undefined, reviewNotice: undefined,
      previous: job.handle, handle: undefined, request: undefined, candidate: undefined,
      health: undefined, retry: undefined, retryEligibleAt: undefined,
      operationGeneration: job.operationGeneration + 1, operationStartedAt: feedback.at, cancellation: undefined,
    })
    if (saved) options.acknowledgeCommand?.(feedback.id)
    return
  }
  // A rework request that arrived with this observation takes precedence over a
  // not-yet-dispatched completion request.
  if (job.pendingDelivery?.status === "ready") {
    await deliver(job, pull, options)
    return
  }
  const completion = await delivery.completion(job)
  if (!completion) return
  if (job.completionReceipts?.some((receipt) => receipt.id === completion.id)) return
  const authorized = save(options, job, {
    completionReceipts: [...(job.completionReceipts ?? []), completion],
    pendingDelivery: { origin: "manual", receiptID: completion.id, sha: completion.sha, status: "ready" },
    health: undefined, retry: undefined, retryEligibleAt: undefined,
    operationGeneration: job.operationGeneration + 1, operationStartedAt: completion.at, cancellation: undefined,
  })
  if (authorized) options.acknowledgeCommand?.(completion.id)
  await deliver(authorized, pull, options)
}

async function actionableReview(job: Job, options: { delivery: Delivery;
  report: (error: unknown) => string; save: (job: Job, patch: Partial<Job>) => Job | undefined;
  wait: (job: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string) => void }): Promise<Job | undefined> {
  if (!job.reviewWindow && job.artifact) {
    try {
      const openedAt = await options.delivery.openReviewWindow(job)
      const id = stableHash(`${job.id}:${job.revision}:${openedAt}:${job.artifact.sha}`, 32)
      const reviewContext = { sha: job.artifact.sha, openedAt }
      job = save(options, job, { reviewWindow: { id, openedAt }, reviewContext })
    } catch (error) {
      options.wait(job, "waiting", "review_window_unavailable", `Taskfeed could not establish a fresh review window: ${options.report(error)}. It will retry without restarting execution or publication.`)
      return undefined
    }
  }
  if (!job.reviewWindow) return job
  if (!job.reviewNotice || job.reviewNotice.windowID !== job.reviewWindow.id) {
    const marker = `<!-- taskfeed:review:v1:${job.id}:${job.reviewWindow.id} -->`
    job = save(options, job, { reviewNotice: { marker, windowID: job.reviewWindow.id,
      status: "pending", attempts: 0, misses: 0, outcome: reviewOutcome(job) } })
  }
  return await notifyReview(job, options)
}

async function deliver(job: Job, pull: PullObservation | undefined, options: {
  delivery: Delivery
  policy: () => ReviewPolicy
  clock: () => number
  report: (error: unknown) => string
  due: (job: Job) => boolean
  save: (job: Job, patch: Partial<Job>) => Job | undefined
  wait: (job: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string) => void
  assertCurrent: (job: Job) => void
  failure: (job: Job, error: ActionError, status: "ready" | "uncertain") => void
}): Promise<void> {
  const pending = job.pendingDelivery
  if (!pending) return
  const automatic = pending.origin === "automatic"
  const receipt = automatic ? undefined : job.completionReceipts?.find((item) => item.id === pending.receiptID)
  const sha = automatic ? pending.sha : receipt?.sha
  if (!sha || (!automatic && !receipt)) {
    options.wait(job, "blocked", "delivery_receipt_missing", "The recorded delivery request has no authorization receipt. Inspect the Taskfeed database before retrying.")
    return
  }
  if (automatic && (options.policy().deliveryMode !== "automatic" || !pending.publicationID ||
      pending.pullNumber !== job.artifact?.number || sha !== job.artifact?.sha)) {
    if (pending.status === "accepted") {
      options.wait(job, "waiting", "automatic_delivery_observing", "The automatic merge request may already have reached GitHub. Taskfeed is observing the PR and will not send another request.")
    } else if (pending.status === "uncertain" && pull?.kind !== "open") {
      options.wait(job, "waiting", "automatic_delivery_observing", "Automatic delivery was disabled while its result was uncertain. Taskfeed is observing the PR before returning it to manual review.")
    } else if (pull?.kind === "open") {
      options.save(job, { pendingDelivery: undefined, retry: undefined, reviewWindow: undefined, reviewNotice: undefined,
        health: { kind: "waiting", code: "delivery_mode_changed", message: "Automatic delivery is no longer authorized for this publication. Reviewers must explicitly deliver or rework the current PR revision." } })
    }
    return
  }
  if (pull?.kind !== "open") return
  if (pull.sha !== sha) {
    options.save(job, { pendingDelivery: undefined, retry: undefined,
      reviewWindow: undefined, reviewNotice: undefined,
      health: { kind: "waiting", code: "completion_stale", message: `The PR head changed from authorized commit ${sha} to ${pull.sha}. Review the current PR and post a fresh /taskfeed merge command.` } })
    return
  }
  if (pending.status === "accepted") {
    options.wait(job, "waiting", "merge_accepted_observing", "The provider accepted the merge request. Taskfeed is waiting to observe the PR's merged state.")
    return
  }
  if (job.cancellation) {
    options.wait(job, "waiting", "delivery_cancel_observing", "Cancellation stopped further merge requests. Taskfeed is observing the PR because an earlier merge request may already have succeeded.")
    return
  }
  if (!options.due(job)) return
  const uncertain = pending.status === "uncertain"
  if (!automatic) {
    let authorized = false
    try { authorized = await options.delivery.authorizeCompletion(job, receipt!) }
    catch (error) {
      const retryable = error instanceof ActionError && error.retryable
      if (uncertain) {
        options.failure(job, new ActionError(`The earlier merge request is still unresolved, and authorization could not be rechecked: ${options.report(error)}`, retryable,
          error instanceof ActionError ? error.retryAt : undefined), "uncertain")
      } else if (retryable) options.failure(job, error, "ready")
      else options.save(job, { pendingDelivery: undefined, retry: undefined, reviewWindow: undefined, reviewNotice: undefined,
        health: { kind: "waiting", code: "completion_rejected", message: options.report(error) } })
      return
    }
    if (!authorized) {
      if (uncertain) {
        options.wait(job, "blocked", "merge_uncertain", "The prior merge request may have succeeded, but its merge command is no longer valid for another request. Inspect the PR; Taskfeed will continue observing it and will not send another merge request.")
      } else {
        options.save(job, { pendingDelivery: undefined, retry: undefined, reviewWindow: undefined, reviewNotice: undefined,
          health: { kind: "waiting", code: "completion_rejected", message: "The merge command changed, was deleted, or no longer authorizes the current PR revision. Review the current PR and post a fresh /taskfeed merge command." } })
      }
      return
    }
  }

  // Keep the authorization receipt pending until both policies allow dispatch.
  const policy = options.policy()
  if (!policy.enabled || !policy.publication) return

  // Persist uncertainty before crossing the provider boundary. A restart or lost
  // response must observe the PR before deciding whether another request is safe.
  job = save(options, job, { pendingDelivery: { ...pending, status: "uncertain" } })
  let result: MergeResult
  try { result = await options.delivery.merge(job, sha, async () => {
    options.assertCurrent(job)
    if (automatic && options.policy().deliveryMode !== "automatic") throw new ActionError("Automatic delivery was disabled before dispatch")
  }) }
  catch (error) { result = { kind: "uncertain", message: options.report(error) } }
  if (result.kind === "merged") {
    options.save(job, { pendingDelivery: { ...pending, status: "accepted" }, health: { kind: "waiting", code: "merge_accepted_observing", message: "The provider accepted the merge request. Taskfeed is waiting to observe the PR's merged state." }, retry: undefined })
  } else if (result.kind === "conflict" && (!automatic || options.policy().deliveryMode === "automatic")) {
    if (automatic && (job.automaticConflicts ?? 0) >= options.policy().attempts) {
      options.save(job, { pendingDelivery: undefined, retry: undefined, reviewWindow: undefined, reviewNotice: undefined,
        health: { kind: "blocked", code: "automatic_conflict_exhausted",
          message: `${result.message} Taskfeed exhausted ${options.policy().attempts} automatic conflict resolutions. Reviewers can use /taskfeed merge or /taskfeed rework.` } })
    } else {
      options.save(job, { pendingDelivery: undefined, conflict: { deliveryID: automatic ? pending.publicationID! : receipt!.id,
        automatic, counted: false, agent: options.policy().conflictAgent ?? "build" },
        feedback: undefined, health: { kind: "waiting", code: "merge_conflict", message: `${result.message} A dedicated conflict agent will prepare a commit${automatic ? " for automatic delivery" : " for fresh review"}.` }, retry: undefined })
    }
  } else if (result.kind === "conflict") {
    options.save(job, { pendingDelivery: undefined, retry: undefined, reviewWindow: undefined, reviewNotice: undefined,
      health: { kind: "waiting", code: "delivery_mode_changed", message: "Automatic delivery was disabled while GitHub rejected the merge for a conflict. Reviewers must explicitly deliver or rework the current PR revision." } })
  } else if (result.kind === "rejected" && !uncertain) {
    options.save(job, { pendingDelivery: undefined, retry: undefined, reviewWindow: undefined, reviewNotice: undefined,
      health: { kind: result.stale ? "waiting" : "blocked",
        code: result.stale ? "completion_stale" : automatic ? "automatic_delivery_rejected" : "merge_rejected",
        message: `${automatic ? "Automatic delivery was rejected: " : ""}${result.message}${result.stale ? " Review the current PR and post a fresh /taskfeed merge command." : " Resolve the rejection and post a fresh /taskfeed merge command."}` } })
  } else {
    const keepUncertain = uncertain || result.kind === "uncertain"
    const message = uncertain
      ? `${result.message} An earlier merge request may have succeeded, so Taskfeed is preserving its outcome and will keep observing this PR.`
      : result.message
    options.failure(job, new ActionError(message, uncertain || result.kind !== "rejected", result.kind === "deferred" || result.kind === "uncertain" ? result.retryAt : undefined),
      keepUncertain ? "uncertain" : "ready")
  }
}

function save(options: { save: (job: Job, patch: Partial<Job>) => Job | undefined }, job: Job, patch: Partial<Job>) {
  const next = options.save(job, patch)
  if (!next) throw new Error("Taskfeed claim was superseded")
  return next
}

function reviewOutcome(job: Job): string {
  if (job.health?.code === "external_head_adopted") return job.health.message
  if (job.health?.code === "review_window_renewed") return `Taskfeed could not safely associate the earlier command with this PR revision. This fresh review window requires a new decision. ${job.health.message}`
  if (["merge_rejected", "merge_deferred", "merge_uncertain", "completion_stale", "completion_rejected",
    "automatic_delivery_rejected", "automatic_conflict_exhausted", "delivery_mode_changed", "uncommitted_work"].includes(job.health?.code ?? "")) return job.health!.message
  if (job.health?.code === "execution_failed" || job.health?.code === "conflict_failed") {
    return `The latest ${job.conflict ? "conflict resolution" : "rework"} attempt failed after the execution provider became inactive. The previously published PR revision remains available for review and delivery. ${job.health.message}`
  }
  if (job.health?.code === ORPHAN_RECOVERY_CODE) {
    return `The latest execution attempt was retired by explicit operator orphan recovery. No new execution was started; the previously published PR revision remains available for review and delivery. Use Retry to start a fresh attempt. ${job.health.message}`
  }
  if (["rework_unchanged", "conflict_published"].includes(job.health?.code ?? "")) return job.health!.message
  if (job.reviews.some((id) => id.startsWith("pr-comment:") || id.startsWith("PRR_"))) {
    return "Taskfeed published the requested rework. Review the current PR revision."
  }
  return "Taskfeed published the implementation. It is ready for review."
}

async function notifyReview(job: Job, options: { delivery: Delivery; save: (job: Job, patch: Partial<Job>) => Job | undefined;
  report: (error: unknown) => string }): Promise<Job> {
  const notice = job.reviewNotice
  if (!notice || notice.status === "sent") return job
  if (notice.status === "uncertain" && notice.misses < 2) {
    try {
      const commentID = await options.delivery.findReviewNotice(job, notice.marker)
      if (commentID) {
        return save(options, job, { reviewNotice: { ...notice, status: "sent", commentID } })
      }
      job = save(options, job, { reviewNotice: { ...notice, misses: notice.misses + 1 } })
    } catch {
      job = save(options, job, { reviewNotice: { ...notice, misses: notice.misses + 1 } })
    }
    return job
  }
  if (notice.attempts >= 3) return job
  const pending = { ...notice, status: "uncertain" as const, attempts: notice.attempts + 1, misses: 0 }
  job = save(options, job, { reviewNotice: pending })
  try {
    const commentID = await options.delivery.notifyReview(job, notice.marker, notice.outcome)
    return save(options, job, { reviewNotice: { ...pending, status: "sent", commentID } })
  } catch (error) {
    return save(options, job, { health: job.health ?? { kind: "waiting", code: "review_notice_pending",
      message: `The review notification is not confirmed yet: ${options.report(error)}. The PR remains available and notification reconciliation will continue.` } })
  }
}
