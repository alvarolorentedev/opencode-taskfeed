import type { ExecutionObservation } from "../../core/types.js"

export interface FlowgraphStatusStep {
  readonly stepID: string
  readonly sessionID?: string
  readonly status?: string
  readonly outcome?: string
}

export interface FlowgraphStatusDetail {
  readonly run: {
    readonly runID: string
    readonly requestID?: string
    readonly workflowID?: string
    readonly status: string
    readonly revision?: number
    readonly activeStep?: unknown
    readonly runSessionID?: string | null
    readonly project?: { readonly directory: string; readonly canonical: string }
    readonly pause?: { readonly reason?: string } | null
    readonly cancel?: { readonly nativeStopConfirmed?: boolean } | null
    readonly failure?: { readonly message?: string; readonly stepID?: string } | null
    readonly steps: readonly FlowgraphStatusStep[]
  }
  readonly currentStep?: unknown
  readonly currentSteps?: readonly unknown[]
  readonly blockers?: readonly { readonly type?: string; readonly message?: string }[]
  readonly pendingPermissions?: readonly unknown[]
  readonly readOnly?: boolean
}

export interface FlowgraphStepEvidence {
  readonly result?: {
    readonly outcome?: string
    readonly summary?: string
    readonly feedback?: string
  }
  readonly error?: { readonly message?: string }
}

export function flowgraphRunQuiescent(detail: FlowgraphStatusDetail): boolean {
  if (detail.currentStep || detail.run.activeStep) return false
  if (Array.isArray(detail.currentSteps)) return detail.currentSteps.length === 0
  return "activeStep" in detail.run && detail.run.activeStep === null
}

export function flowgraphRunInactive(detail: FlowgraphStatusDetail): boolean {
  if (!flowgraphRunQuiescent(detail) || detail.pendingPermissions?.length) return false
  if (!(["completed", "failed", "cancelled"] as string[]).includes(detail.run.status)) return false
  if (detail.run.status !== "cancelled") return true
  const cancellation = detail.run.cancel
  return cancellation !== undefined && cancellation !== null && typeof cancellation === "object" &&
    "nativeStopConfirmed" in cancellation && cancellation.nativeStopConfirmed === true
}

/** Normalize a FlowGraph run into Taskfeed's generic execution states. */
export function flowgraphObservation(
  detail: FlowgraphStatusDetail,
  stepResult?: FlowgraphStepEvidence,
): ExecutionObservation {
  const run = detail.run
  const ref = {
    runID: run.runID,
    ...(run.revision === undefined ? {} : { runRevision: run.revision }),
    ...(run.runSessionID ? { rootSessionID: run.runSessionID } : {}),
  }
  const terminal = ["completed", "failed", "cancelled"].includes(run.status)
  if (detail.readOnly && !terminal) {
    return { state: "blocked", ...ref, error: { code: "flowgraph_incompatible", message: "The Flowgraph run is read-only to this harness" } }
  }
  if (detail.pendingPermissions?.length) {
    return { state: "waiting", ...ref, error: { code: "permission_pending", message: "Resolve the native permission in the harness UI" } }
  }
  if (run.status === "running" || run.status === "pausing") return { state: "running", ...ref }
  const routePause = run.status === "paused" && run.pause?.reason === "route"
  if (!terminal && !routePause) {
    if (run.status !== "paused" && run.status !== "blocked") {
      return { state: "blocked", ...ref, error: { code: "flowgraph_incompatible", message: "Unsupported Flowgraph run status" } }
    }
    const blocker = detail.blockers?.[0]
    return {
      state: "waiting", ...ref,
      error: { code: blocker?.type ?? "flowgraph_waiting", message: blocker?.message ?? "Flowgraph is waiting for provider-side input" },
    }
  }
  if (terminal ? !flowgraphRunInactive(detail) : !flowgraphRunQuiescent(detail)) {
    return { state: "blocked", ...ref, error: { code: "run_cleanup_unconfirmed", message: "Flowgraph has not confirmed that native work stopped" } }
  }
  const last = run.steps.at(-1)
  const outcome = stepResult?.result?.outcome ?? last?.outcome
  const summary = (stepResult?.result?.summary ?? stepResult?.result?.feedback ?? stepResult?.error?.message ??
    run.failure?.message ?? `Flowgraph run ${run.runID} ${run.status}`).slice(0, 8_000)
  const settled = { ...ref, inactive: true, summary }
  if (run.status === "completed") return { ...settled, state: "completed" }
  if (run.status === "cancelled") return { ...settled, state: "cancelled" }
  if (routePause && outcome !== "failed" && outcome !== "retryable") {
    return { ...settled, state: "blocked", error: { code: "workflow_blocked", message: summary } }
  }
  return {
    ...settled, state: "failed",
    error: { code: outcome === "retryable" ? "workflow_retryable" : "flowgraph_failed", message: summary },
  }
}

export function flowgraphEvidenceStepID(detail: FlowgraphStatusDetail): string | undefined {
  return detail.run.status === "failed" ? detail.run.failure?.stepID ?? detail.run.steps.at(-1)?.stepID : detail.run.steps.at(-1)?.stepID
}
