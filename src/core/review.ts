import type { Job } from "./job.js"
import { ActionError, type Delivery, type MergeResult } from "./ports.js"

export type PullObservation =
  | { kind: "open"; sha?: string }
  | { kind: "closed" }
  | { kind: "changed"; terminal?: boolean }
  | { kind: "merged"; sha?: string }

export interface ReviewPolicy {
  enabled: boolean
  publication: boolean
  conflictAgent?: string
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
  failure: (job: Job, error: ActionError, status: "ready" | "uncertain") => void
}): Promise<void> {
  const { delivery } = options
  if (!options.policy().enabled) return

  // An uncertain or accepted merge must be observed before any other operation.
  if (job.pendingDelivery && job.pendingDelivery.status !== "ready") {
    await deliver(job, pull, options)
    return
  }

  const feedback = await delivery.feedback(job)
  if (feedback && !job.reviews.includes(feedback.id)) {
    if (job.conflict) {
      const safe = job.health?.kind === "blocked" && options.workspace.canReplaceConflict
        ? await options.workspace.canReplaceConflict(job) : false
      if (!safe) {
        options.wait(job, "blocked", "conflict_unresolved", "A merge conflict execution is still required. Taskfeed will not run ordinary rework in a worktree containing unresolved merge work.")
        return
      }
    }
    options.save(job, {
      phase: "queued", feedback, conflict: undefined, pendingDelivery: undefined,
      previous: job.handle, handle: undefined, request: undefined, candidate: undefined,
      health: undefined, retry: undefined,
    })
    return
  }
  if (job.conflict) {
    if (!options.due(job)) return
    options.save(job, { phase: "queued", candidate: undefined, request: undefined, handle: undefined })
    return
  }
  if (job.feedback) {
    if (job.health?.kind !== "blocked") {
      options.wait(job, "blocked", "rework_unresolved", "Required rework has not completed successfully. Retry that operation or submit a replacement /taskfeed rework request before authorizing delivery.")
    }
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
  if (job.completionAfter !== undefined && completion.at <= job.completionAfter) {
    options.wait(job, "waiting", "completion_rejected", "This completion command predates the latest return to Review. Post a fresh /taskfeed complete command for the current PR commit.")
    return
  }
  if (job.completionReceipts?.some((receipt) => receipt.id === completion.id)) return
  const authorized = save(options, job, {
    completionReceipts: [...(job.completionReceipts ?? []), completion],
    pendingDelivery: { receiptID: completion.id, status: "ready" },
    health: undefined, retry: undefined,
  })
  await deliver(authorized, pull, options)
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
  const receipt = job.completionReceipts?.find((item) => item.id === pending.receiptID)
  if (!receipt) {
    options.wait(job, "blocked", "delivery_receipt_missing", "The recorded delivery request has no authorization receipt. Inspect the Taskfeed database before retrying.")
    return
  }
  if (pull?.kind !== "open") return
  if (pull.sha && pull.sha !== receipt.sha) {
    options.save(job, { pendingDelivery: undefined, completionAfter: options.clock(), retry: undefined,
      health: { kind: "blocked", code: "completion_stale", message: `The PR head changed from authorized commit ${receipt.sha} to ${pull.sha}. Review the new commit and post a fresh /taskfeed complete command.` } })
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
  let authorized = false
  try { authorized = await options.delivery.authorizeCompletion(job, receipt) }
  catch (error) {
    const retryable = error instanceof ActionError && error.retryable
    if (uncertain) {
      options.failure(job, new ActionError(`The earlier merge request is still unresolved, and authorization could not be rechecked: ${options.report(error)}`, retryable,
        error instanceof ActionError ? error.retryAt : undefined), "uncertain")
    } else if (retryable) {
      options.failure(job, error, "ready")
    } else {
      options.save(job, { pendingDelivery: undefined, completionAfter: options.clock(), retry: undefined,
        health: { kind: "waiting", code: "completion_rejected", message: options.report(error) } })
    }
    return
  }
  if (!authorized) {
    if (uncertain) {
      options.wait(job, "blocked", "merge_uncertain", "The prior merge request may have succeeded, but its completion command is no longer valid for another request. Inspect the PR; Taskfeed will continue observing it and will not send another merge request.")
    } else {
      options.save(job, { pendingDelivery: undefined, completionAfter: options.clock(), retry: undefined,
        health: { kind: "waiting", code: "completion_rejected", message: "The completion command changed, was deleted, or no longer authorizes the current PR head. Review the current commit and post a fresh /taskfeed complete command." } })
    }
    return
  }

  // Keep the authorization receipt pending until both policies allow dispatch.
  const policy = options.policy()
  if (!policy.enabled || !policy.publication) return

  // Persist uncertainty before crossing the provider boundary. A restart or lost
  // response must observe the PR before deciding whether another request is safe.
  job = save(options, job, { pendingDelivery: { ...pending, status: "uncertain" } })
  let result: MergeResult
  try { result = await options.delivery.merge(job, receipt, async () => options.assertCurrent(job)) }
  catch (error) { result = { kind: "uncertain", message: options.report(error) } }
  if (result.kind === "merged") {
    options.save(job, { pendingDelivery: { ...pending, status: "accepted" }, health: { kind: "waiting", code: "merge_accepted_observing", message: "The provider accepted the merge request. Taskfeed is waiting to observe the PR's merged state." }, retry: undefined })
  } else if (result.kind === "conflict" && !uncertain) {
    options.save(job, { pendingDelivery: undefined, conflict: { completionID: receipt.id, agent: options.policy().conflictAgent ?? "build" },
      feedback: undefined, completionAfter: options.clock(), health: { kind: "waiting", code: "merge_conflict", message: `${result.message} A dedicated conflict agent will prepare a commit for fresh review.` }, retry: undefined })
  } else if (result.kind === "rejected" && !uncertain) {
    options.save(job, { pendingDelivery: undefined, completionAfter: options.clock(), retry: undefined,
      health: { kind: result.stale ? "waiting" : "blocked", code: result.stale ? "completion_stale" : "merge_rejected", message: `${result.message}${result.stale ? " Post a fresh /taskfeed complete command after reviewing the current commit." : " Resolve the rejection and post a fresh /taskfeed complete command."}` } })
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
