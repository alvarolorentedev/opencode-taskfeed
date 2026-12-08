import { isTerminal } from "../core/state.js"
import type { Executor } from "../core/ports.js"
import type { Job } from "../core/types.js"
import type { ReadyBackends } from "./backends.js"
import { errorMessage, PROVIDER_TIMEOUT_MS, withTimeout } from "./provider-utils.js"

export interface RemovalVerification {
  readonly active: boolean
  readonly verifiedInactive: boolean
  readonly ambiguous: boolean
  readonly reason: string
}

export async function verifyJobInactive(input: {
  job: Job
  backend: ReadyBackends | undefined
  strict: boolean
  now: () => number
  executorFor: (backend: ReadyBackends, job: Pick<Job, "execution">) => Executor
}): Promise<RemovalVerification> {
  const { job, backend, strict, now, executorFor } = input
  if (job.status === "starting" || job.status === "running" || job.status === "integrating") {
    return { active: true, verifiedInactive: false, ambiguous: false, reason: `The job is ${job.status}` }
  }
  if (!job.executionRef && !job.capacity) {
    return {
      active: false,
      verifiedInactive: true,
      ambiguous: false,
      reason: "No execution reference or capacity reservation is retained",
    }
  }
  if (isTerminal(job.status) && !job.capacity && !strict) {
    return {
      active: false,
      verifiedInactive: true,
      ambiguous: false,
      reason: "The job is terminal and retains no capacity",
    }
  }
  if (!backend) {
    return {
      active: false,
      verifiedInactive: false,
      ambiguous: true,
      reason: "Taskfeed configuration is unavailable, so execution inactivity cannot be verified",
    }
  }
  const executor = executorFor(backend, job)
  let reference = job.executionRef
  if (!reference && job.workspace) {
    try {
      const recovered = await withTimeout(
        executor.recover({
          jobID: job.jobID,
          workspace: job.workspace,
          attempt: job.attempts,
          requestID: job.execution.type === "workflow" ? `tf:${job.jobID}:${job.attempts}:primary` : `msg_tf-${job.jobID}`,
        }),
        PROVIDER_TIMEOUT_MS,
        "Execution recovery",
      )
      if (recovered.kind === "found") {
        reference = { mode: job.execution.type, ...recovered.handle, startedAt: now(), lastObservedAt: now() }
      } else if (recovered.kind === "not_admitted") {
        return {
          active: false,
          verifiedInactive: true,
          ambiguous: false,
          reason: "The provider confirmed that no execution was admitted",
        }
      } else {
        return {
          active: false,
          verifiedInactive: false,
          ambiguous: true,
          reason: recovered.message,
        }
      }
    } catch (error) {
      return {
        active: false,
        verifiedInactive: false,
        ambiguous: true,
        reason: `Could not search for the recorded execution: ${errorMessage(error)}`,
      }
    }
  }
  if (!reference) {
    return strict
      ? {
          active: false,
          verifiedInactive: false,
          ambiguous: true,
          reason: "No exact execution reference is available to verify inactivity",
        }
      : {
          active: false,
          verifiedInactive: true,
          ambiguous: true,
          reason: "No exact execution reference or worktree is available; administrative override required",
        }
  }
  try {
    const observation = await withTimeout(
      executor.inspect({
        jobID: job.jobID,
        sessionID: reference.sessionID,
        runID: reference.runID,
        promptMessageID: reference.promptMessageID,
        workspaceDirectory: job.workspace?.directory,
      }),
      PROVIDER_TIMEOUT_MS,
      "Execution inspection",
    )
    if (observation.state === "completed" || observation.state === "failed" || observation.state === "cancelled") {
      return {
        active: false,
        verifiedInactive: true,
        ambiguous: job.status === "blocked" || job.capacity?.state === "ambiguous",
        reason: `The execution provider reports ${observation.state}`,
      }
    }
    if (observation.state === "blocked" && ["session_missing", "run_missing", "outcome_unknown"].includes(observation.error?.code ?? "")) {
      return strict
        ? {
            active: false,
            verifiedInactive: false,
            ambiguous: true,
            reason: "The execution can no longer be inspected and inactivity cannot be verified",
          }
        : {
            active: false,
            verifiedInactive: true,
            ambiguous: true,
            reason: "The execution can no longer be inspected; administrative override required",
          }
    }
    return {
      active: true,
      verifiedInactive: false,
      ambiguous: false,
      reason: `The execution provider reports ${observation.state}${observation.error ? ` (${observation.error.code})` : ""}`,
    }
  } catch (error) {
    return {
      active: false,
      verifiedInactive: false,
      ambiguous: true,
      reason: `The execution provider could not be inspected: ${errorMessage(error)}`,
    }
  }
}
