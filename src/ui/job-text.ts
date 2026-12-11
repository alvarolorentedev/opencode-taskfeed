import type { JobView } from "./contracts.js"

export function executionOutcomeText(outcome: JobView["executionOutcome"]): string | undefined {
  if (!outcome) return undefined
  const context = [
    outcome.status,
    outcome.node === undefined ? undefined : `node ${outcome.node}`,
    outcome.outcome === undefined ? undefined : `outcome ${outcome.outcome}`,
  ].filter(Boolean).join(" · ")
  return `Last provider result: ${context} · ${outcome.reason}`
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
    `Next action: ${blocker?.action ?? "Inspect the saved outcome with /taskfeed-recover, then resume if inactivity is confirmed."}`,
  ]
}
