import { executionSelection, type Job, type JobEventInput } from "./job.js"
import { ActionError, AdmissionRejected, PreAdmissionError, SupersededClaimError, type Delivery, type JobClaim } from "./ports.js"
import type { ExecutionProvider, Observation, SchedulePolicy, SchedulerStore, TaskSource, WorkspacePort } from "./scheduler-types.js"
import type { ExecutionScope } from "./ownership.js"

export interface ExecutionHooks {
  store: SchedulerStore
  source: TaskSource
  workspace: WorkspacePort
  delivery: Delivery
  execution: (selection: Job["selection"], job?: Job) => ExecutionProvider
  ownership: (job: Job) => ExecutionScope
  policy: () => SchedulePolicy
  report: (error: unknown) => string
  clock: () => number
  backoff: (failures: number, until?: number) => number
  observation: () => Observation | undefined
  emit: (job: Job, event: JobEventInput, limit?: number, claim?: JobClaim) => Job | undefined
  wait: (job: Job, kind: "waiting" | "blocked" | "unknown", code: string, message: string, claim?: JobClaim) => void
  executionFailed: (job: Job, error: ActionError, retired?: boolean, claim?: JobClaim) => void
  cancelledPR: (job: Job, sha?: string, message?: string, claim?: JobClaim) => Job | undefined
}

export async function executeJob(hooks: ExecutionHooks, initial: Job, claim?: JobClaim) {
  const { store, workspace, delivery, source } = hooks
  let job = initial
  let feedbackRejected = false
  let schedulingPaused = false
  const emit = (current: Job, event: JobEventInput) => hooks.emit(current, event, undefined, claim)
  const lost = (): never => { throw new SupersededClaimError() }
  try {
    const hostScope = hooks.ownership(job)
    const provider = hooks.execution(executionSelection(job), job)
    const compatibility = provider.accepts?.(job)
    if ((job.ownership && job.ownership.harness !== hostScope.harness) || (compatibility && !compatibility.ok)) return
    if (!job.request?.dispatched) {
      if (job.cancellation) {
        const merged = hooks.observation()?.pulls.get(job.id)
        if (merged?.kind === "merged" && job.artifact) emit(job, { type: "PULL_MERGED", ...(merged.sha ? { mergeCommit: merged.sha } : {}) })
        else if (merged?.kind === "closed") emit(job, { type: "PULL_CLOSED" })
        else if (job.artifact) hooks.cancelledPR(job, undefined, undefined, claim)
        else emit(job, { type: "CANCEL_COMPLETE" })
        return
      }
      if (!job.request) throw new ActionError("Execution intent is missing")
      let reviewAllowed = true
      let policyChecked = false
      const verifyAdmission = async () => {
        store.assertCurrent(job, claim)
        if (!hooks.policy().enabled) {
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
          job = emit(job, { type: "EXECUTION_DISPATCHED" }) ?? lost()
        }
        store.assertCurrent(job, claim)
      }
      const handle = await provider.admit(job, verifyAdmission, (handle) => {
        job = emit(job, { type: "HANDLE_RECORDED", handle }) ?? lost()
      })
      emit(job, { type: "HANDLE_RECORDED", handle })
      return
    }
    if (job.cancellation && (!job.retry || job.retry.due <= hooks.clock())) {
      await provider.cancel(job, async () => store.assertCurrent(job, claim))
      job = emit(job, { type: "EXECUTION_CANCEL_BACKOFF", retry: { failures: 1, due: hooks.backoff(1) } }) ?? lost()
    }
    const status = await provider.observe(job)
    if (status.kind === "unknown" || status.kind === "active" || status.kind === "waiting") {
      const kind = status.kind === "unknown" ? "unknown" : "waiting"
      if (status.handle && JSON.stringify(status.handle) !== JSON.stringify(job.handle)) {
        job = emit(job, { type: "HANDLE_RECORDED", handle: status.handle }) ?? lost()
      }
      if (status.deadlinePassed && !job.cancellation) {
        emit(job, { type: "EXECUTION_DEADLINE", health: { kind: "waiting", code: "deadline", message: status.message ?? "Execution deadline reached" } })
        return
      }
      if (status.kind !== "active" || job.cancellation) {
        hooks.wait(job, kind, job.cancellation ? "cancelling" : status.kind, status.message ?? "Waiting for confirmed provider state", claim)
      } else if (job.health) emit(job, { type: "PROVIDER_OBSERVED_ACTIVE" })
      return
    }
    if (job.cancellation || status.kind === "cancelled") {
      const merged = hooks.observation()?.pulls.get(job.id)
      const confirmedMerge = merged?.kind === "merged" && job.artifact ? merged : undefined
      const closedPull = merged?.kind === "closed" && job.artifact
      if (confirmedMerge) emit(job, { type: "PULL_MERGED", ...(confirmedMerge.sha ? { mergeCommit: confirmedMerge.sha } : {}) })
      else if (closedPull) emit(job, { type: "PULL_CLOSED" })
      else if (job.artifact) hooks.cancelledPR(job, undefined, undefined, claim)
      else emit(job, { type: "CANCEL_COMPLETE" })
    } else if (status.kind === "not_admitted" || status.kind === "failure") {
      hooks.executionFailed(job, new ActionError(status.message ?? (status.kind === "not_admitted" ? "Execution was not admitted" : "Execution failed"), status.kind === "not_admitted" || status.retryable), status.kind === "not_admitted", claim)
    } else if (status.kind === "success") {
      if (job.conflict) {
        try {
          if (!workspace.validateConflict) throw new ActionError("Conflict resolution validation is unavailable for this workspace")
          const candidate = await workspace.candidate(job)
          await workspace.validateConflict(job, candidate.sha)
        } catch (error) {
          hooks.executionFailed(job, new ActionError(`Conflict resolution did not produce a publishable merge commit: ${hooks.report(error)}`, true), false, claim)
          return
        }
      }
      emit(job, { type: "EXECUTION_SUCCEEDED", summary: status.summary, ...(status.handle ? { handle: status.handle } : {}) })
    }
  } catch (error) {
    if (error instanceof SupersededClaimError) throw error
    const emit = (current: Job, event: JobEventInput) => hooks.emit(current, event, undefined, claim)
    if (error instanceof AdmissionRejected && feedbackRejected && job.feedback) {
      const commandRejected = job.feedback.source === "comment"
      emit(job, { type: "ADMISSION_REVIEW_CHANGED", commandRejected,
        health: commandRejected ? { kind: "waiting", code: "review_window_renewed",
          message: "The rework command or one of its selected reviewers changed or is no longer authorized. Taskfeed opened a fresh review window; repeat /taskfeed rework with current instructions." } : undefined })
    } else if (error instanceof AdmissionRejected && feedbackRejected && !job.artifact) {
      emit(job, { type: "START_COMMAND_REJECTED", health: { kind: "blocked", code: "command_rejected",
        message: "The start command changed, was deleted, or is no longer authorized. Post a new /taskfeed start command on the issue." } })
    } else if (error instanceof AdmissionRejected && schedulingPaused && !job.request?.dispatched) {
      if (job.cancellation && job.artifact) hooks.cancelledPR(job, undefined, undefined, claim)
      else if (job.cancellation) emit(job, { type: "PAUSED_CANCEL_COMPLETE" })
      else emit(job, { type: "PAUSED_RETURN_QUEUED" })
    } else if (error instanceof AdmissionRejected) hooks.executionFailed(job, error, false, claim)
    else hooks.wait(job, "unknown", "execution_unconfirmed", hooks.report(error), claim)
  }
}
