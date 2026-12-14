import { applyJobEvent, type Job } from "./job.js"

export const ORPHAN_RECOVERY_CODE = "manual_orphan_recovery"
export const ORPHAN_ATTESTATION_WARNING =
  "Retiring this attempt assumes the old execution has stopped. If it is still running, a later Retry can start a duplicate execution in the same worktree and branch."

export function canRecoverOrphan(job: Job): boolean {
  return job.phase === "executing" && job.reserved && Boolean(job.request?.id) && Boolean(job.workspace) &&
    (job.health?.kind === "unknown" || job.health?.code === "execution_unconfirmed")
}

export function canDeleteJob(job: Job): boolean {
  return job.phase === "done" && Boolean(job.outcome) && !job.reserved &&
    !job.pendingDelivery && !job.conflict && job.health?.kind !== "unknown"
}

export function consumedReceiptIDs(job: Job): string[] {
  const ids = new Set<string>()
  const add = (value: string | undefined) => { if (value && value.length <= 512) ids.add(value) }
  // Local re-enqueue authorizations are reusable; only command receipts fence replay.
  if (job.authorization.command || /^(?:pr-)?comment:/u.test(job.authorization.id)) add(job.authorization.id)
  add(job.feedback?.id)
  add(job.conflict?.deliveryID)
  add(job.pendingDelivery?.receiptID)
  for (const receipt of job.commandReceipts ?? []) add(receipt.id)
  for (const receipt of job.completionReceipts ?? []) add(receipt.id)
  for (const id of job.controls) add(id)
  for (const id of job.reviews) add(id)
  return [...ids]
}

export function retireOrphan(job: Job, input: {
  now: number
  mode: "confirmed" | "attested"
  evidence: string
  reason?: string
}): Job {
  if (!canRecoverOrphan(job)) throw new Error("Only an ambiguous executing job can recover an orphan")
  if (!job.request?.id) throw new Error("The execution request identity is missing")
  const next = applyJobEvent(job, {
    type: "ORPHAN_RETIRED", mode: input.mode, evidence: input.evidence,
    ...(input.mode === "attested" && input.reason ? { reason: input.reason } : {}),
  }, input.now)
  if (!next) throw new Error("Only an ambiguous executing job can recover an orphan")
  return next
}
