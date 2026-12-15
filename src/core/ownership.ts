import { z } from "zod"

const Time = z.number().int().nonnegative()

export const Handle = z.object({
  sessionID: z.string().min(1).optional(), runID: z.string().min(1).optional(),
  nativeID: z.string().min(1).optional(),
  runRevision: Time.optional(), promptMessageID: z.string().min(1).optional(), rootSessionID: z.string().min(1).optional(),
  operation: z.literal("conflict").optional(),
})
export type Handle = z.infer<typeof Handle>

export const ExecutionOwnership = z.object({
  harness: z.string().min(1).max(100),
  adapter: z.enum(["agent", "workflow"]).optional(),
  instance: z.string().min(1).max(200).optional(),
  connection: z.string().min(1).max(200).optional(),
  executionID: z.string().min(1).max(200),
  requestID: z.string().min(1).max(512),
  attempt: Time,
  at: Time,
})
export type ExecutionOwnership = z.infer<typeof ExecutionOwnership>

/** Durable owner scope supplied before reservation; the machine adds executionID, requestID, attempt and time. */
export const ExecutionScope = z.object({
  harness: z.string().min(1).max(100),
  adapter: z.enum(["agent", "workflow"]).optional(),
  instance: z.string().min(1).max(200).optional(),
  connection: z.string().min(1).max(200).optional(),
  executionID: z.string().min(1).max(200).optional(),
})
export type ExecutionScope = z.infer<typeof ExecutionScope>

export const ExecutionAudit = ExecutionOwnership.extend({ handle: Handle.optional() })
export type ExecutionAudit = z.infer<typeof ExecutionAudit>

export function executionIDFor(jobID: string, attempt: number): string {
  return `exec_${jobID}_${attempt}`
}

type OwnershipEvidence = {
  handle?: Handle
  previous?: Handle
  request?: { id: string }
  ownership?: ExecutionOwnership
}

function handleAdapter(handle: Handle | undefined): "agent" | "workflow" | undefined {
  if (!handle) return undefined
  if (handle.runID) return "workflow"
  if (handle.sessionID || handle.promptMessageID || handle.rootSessionID) return "agent"
  return undefined
}

function requestAdapter(id: string | undefined): "agent" | "workflow" | undefined {
  if (!id) return undefined
  if (id.startsWith("msg_tf-")) return "agent"
  if (/^tf:[^:]+:\d+(?::|$)/u.test(id)) return "workflow"
  return undefined
}

/**
 * Legacy rows predate harness fields. Only recognizable OpenCode/native or Flowgraph
 * request/handle identities establish provenance; anything else stays unowned.
 */
export function legacyExecutionOwnership(job: OwnershipEvidence): { harness: string; adapter?: "agent" | "workflow" } | undefined {
  const evidence = handleAdapter(job.handle) ?? requestAdapter(job.request?.id) ??
    handleAdapter(job.previous) ?? requestAdapter(job.previous?.promptMessageID)
  if (!evidence) return undefined
  return { harness: "opencode", adapter: evidence }
}

export function legacyRequestID(job: OwnershipEvidence & { handle?: Handle }): string | undefined {
  return job.request?.id ?? job.handle?.promptMessageID ?? job.previous?.promptMessageID
}

export function executionOwnerOf(job: OwnershipEvidence): { harness: string; adapter?: "agent" | "workflow"; instance?: string; connection?: string } | undefined {
  return job.ownership ?? legacyExecutionOwnership(job)
}
