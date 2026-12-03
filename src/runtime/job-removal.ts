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
  if (job.execution.type === "workflow" && job.pendingDecision?.admission?.kind === "workflow_rework") {
    return {
      active: true,
      verifiedInactive: false,
      ambiguous: true,
      reason: "A replacement Flowgraph run is admitted or its admission is still being reconciled",
    }
  }
  if (job.status === "starting" || job.status === "running" || job.status === "paused") {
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
  if (!reference && job.execution.type === "agent" && job.workspace && executor.recover) {
    try {
      const recovered = await withTimeout(
        executor.recover({
          jobID: job.jobID,
          workspace: job.workspace,
          attempt: job.attempts,
        }),
        PROVIDER_TIMEOUT_MS,
        "Execution recovery",
      )
      if (recovered) {
        reference = { mode: "agent", ...recovered, startedAt: now(), lastObservedAt: now() }
      }
    } catch (error) {
      return {
        active: false,
        verifiedInactive: false,
        ambiguous: true,
        reason: `Could not search for the recorded native session: ${errorMessage(error)}`,
      }
    }
  }
  if (!reference) {
    if (job.execution.type === "agent" && job.workspace && executor.recover) {
      return {
        active: false,
        verifiedInactive: true,
        ambiguous: true,
        reason: "No native session for this job and attempt is discoverable",
      }
    }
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
    if (
      observation.state === "completed" ||
      observation.state === "failed" ||
      observation.state === "interrupted" ||
      observation.state === "cancelled"
    ) {
      return {
        active: false,
        verifiedInactive: true,
        ambiguous: job.status === "blocked" || job.capacity?.state === "ambiguous",
        reason: `The execution provider reports ${observation.state}`,
      }
    }
    if (observation.state === "blocked" && observation.error?.code === "outcome_unknown") {
      return {
        active: false,
        verifiedInactive: true,
        ambiguous: true,
        reason: "The execution provider reports an idle execution with no active prompt, background work or permission",
      }
    }
    if (
      observation.state === "blocked" &&
      observation.error?.code === "session_missing" &&
      job.execution.type === "agent"
    ) {
      if (!executor.inspectOrphan || !job.workspace || !reference.sessionID) {
        return strict
          ? {
              active: false,
              verifiedInactive: false,
              ambiguous: true,
              reason: "The native session is missing but other sessions for this job and attempt cannot be searched",
            }
          : {
              active: false,
              verifiedInactive: true,
              ambiguous: true,
              reason: "The native session is missing and no worktree reference exists to search for other sessions",
            }
      }
      try {
        await withTimeout(
          executor.inspectOrphan({
            jobID: job.jobID,
            sessionID: reference.sessionID,
            workspace: job.workspace,
            attempt: job.attempts,
          }),
          PROVIDER_TIMEOUT_MS,
          "Orphan inspection",
        )
      } catch (error) {
        return {
          active: false,
          verifiedInactive: false,
          ambiguous: true,
          reason: `The native session is missing but inactivity could not be verified: ${errorMessage(error)}`,
        }
      }
      return {
        active: false,
        verifiedInactive: true,
        ambiguous: true,
        reason: "The native session is missing and no other active execution for this job and attempt is discoverable",
      }
    }
    if (observation.state === "blocked" && observation.error?.code === "run_missing" && job.execution.type === "workflow") {
      return strict
        ? {
            active: false,
            verifiedInactive: false,
            ambiguous: true,
            reason: "The Flowgraph run reference is missing and inactivity cannot be verified",
          }
        : {
            active: false,
            verifiedInactive: true,
            ambiguous: true,
            reason: "The Flowgraph run reference is missing; administrative override required",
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
