import type { JobView } from "./contracts.js"

export function retryBudget(job: Pick<JobView, "remainingAttempts">): string | undefined {
  return job.remainingAttempts === undefined ? undefined
    : `${job.remainingAttempts} automatic ${job.remainingAttempts === 1 ? "retry" : "retries"} left in this cycle`
}

export function blockerDetails(job: Pick<JobView, "blocker" | "capacity" | "status"> & { lastError?: string | null }, hasExecution: boolean): string[] {
  const blocker = job.blocker
  if (!blocker && job.status !== "blocked" && job.status !== "failed") return []
  return [
    `[${blocker?.code ?? job.status}] ${blocker?.message ?? job.lastError ?? "Execution needs attention."}`,
    job.capacity
      ? `Capacity reservation: ${job.capacity.state}; execution may still be active.`
      : hasExecution
        ? "Capacity reservation: none. An execution reference is retained for inspection."
        : "Capacity reservation: none. No execution reference was recorded.",
    `Next action: ${blocker?.action ?? "Inspect the execution and retry when safe."}`,
  ]
}
