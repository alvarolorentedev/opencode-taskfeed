import { isTerminal } from "../core/state.js"
import type { Job } from "../core/types.js"
import { dependencyQueueReason } from "./dependencies.js"

export function queueReasons(input: {
  projectKey: string
  jobs: readonly Job[]
  slots: readonly { projectKey: string; jobID: string; state: string }[]
  capacityAvailable: boolean
  enabled: boolean
  paused: boolean
  leader: boolean
  prepared: boolean
  configStatus: "valid" | "missing" | "invalid"
  configError: string | null
  maxAttempts: number
}): Map<string, string> {
  const reasons = new Map<string, string>()
  const holders = input.jobs.filter((job) => job.capacity !== null && !isTerminal(job.status))
  const projectSlots = input.slots.filter((slot) => slot.projectKey === input.projectKey)
  for (const job of input.jobs) {
    if (job.status !== "queued") continue
    if (input.configStatus === "invalid") {
      reasons.set(job.jobID, `Taskfeed configuration is invalid: ${input.configError ?? "unknown error"}`)
      continue
    }
    if (input.configStatus === "missing") {
      reasons.set(job.jobID, "Taskfeed configuration is missing; add .taskfeed.yaml")
      continue
    }
    if (!input.enabled) {
      reasons.set(job.jobID, "Automation is disabled")
      continue
    }
    if (input.paused) {
      reasons.set(job.jobID, "Scheduling is paused")
      continue
    }
    if (!input.leader) {
      reasons.set(job.jobID, "Another Taskfeed instance owns the scheduler")
      continue
    }
    if (!input.prepared) {
      reasons.set(job.jobID, `Taskfeed backend preparation has not succeeded: ${input.configError ?? "not ready"}`)
      continue
    }
    if (job.attempts >= input.maxAttempts + job.extraAttemptsUsed) {
      reasons.set(job.jobID, "Attempt limit reached")
      continue
    }
    if (job.dependencies && job.dependencies.blockers.length > 0) {
      reasons.set(job.jobID, dependencyQueueReason(job.dependencies))
      continue
    }
    if (!input.capacityAvailable) {
      reasons.set(job.jobID, "Capacity state is unavailable; Taskfeed will not dispatch without a confirmed snapshot")
      continue
    }
    if (job.capacity) continue
    const projectBusy = holders.filter((holder) => holder.jobID !== job.jobID)
    if (projectBusy.length > 0) {
      const holder = projectBusy[0]!
      const label =
        holder.capacity?.state === "ambiguous"
          ? `the retained capacity of ${holder.status} issue #${holder.task.issueNumber}`
          : `${holder.status} issue #${holder.task.issueNumber}`
      reasons.set(job.jobID, `Waiting for capacity held by ${label}`)
      continue
    }
    const foreign = input.slots.filter((slot) => slot.projectKey !== input.projectKey)
    if (projectBusy.length === 0 && projectSlots.length === 0 && foreign.length > 0) {
      reasons.set(job.jobID, `Waiting for global execution capacity held by ${foreign.length} other project(s)`)
      continue
    }
    reasons.set(job.jobID, "Queued for dispatch on the next scheduler pass")
  }
  return reasons
}
