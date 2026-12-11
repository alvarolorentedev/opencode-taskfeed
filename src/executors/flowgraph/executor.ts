import { isRpcError } from "@opencode/client/promise"
import type { RpcClient } from "@opencode/client/promise"
import type { NativeBridge } from "../native/bridge.js"
import {
  ExecutionAdmissionError,
  PreAdmissionError,
  type ExecutionHandle,
  type ExecutionInspectionInput,
  type ExecutionRecovery,
  type Executor,
} from "../../core/ports.js"
import type {
  ExecutionContext,
  ExecutionObservation,
  ExecutionMode,
  IssueTask,
  Workspace,
} from "../../core/types.js"
import type { Logger } from "../../util/logger.js"
import { stableHash } from "../../util/ids.js"
import { authorizeExecutionContext, contextDigests, type TrustedContextProvider, type TrustedContextSnapshot } from "../native/trust.js"
import { FlowgraphRpc, type FlowgraphRpcDefinition, type FlowgraphRunDetail, type FlowgraphStep } from "./rpc.js"

export type FlowgraphClient = RpcClient<FlowgraphRpcDefinition>

export class FlowgraphUnavailableError extends Error {
  constructor(message: string, cause?: string) {
    super(message, { cause })
    this.name = "FlowgraphUnavailableError"
  }
}

export class FlowgraphIsolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FlowgraphIsolationError"
  }
}

export interface FlowgraphExecutorOptions {
  readonly client: FlowgraphClient
  readonly sessions: Pick<NativeBridge, "getSession" | "ensureLocation">
  readonly trust: TrustedContextProvider
  readonly logger: Logger
  readonly canonicalDirectory?: string
  readonly verifyCancellation?: (input: ExecutionInspectionInput) => Promise<void>
  readonly verificationTimeoutMs?: number
}

export const PRE_ADMISSION_START_ERRORS = new Set([
  "invalid_input",
  "invalid_workflow",
  "unsafe_path",
  "too_many_runs",
  "project_busy",
])

function callOptions(directory: string) {
  return { location: { directory } }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

function runQuiescent(detail: FlowgraphRunDetail): boolean {
  if (detail.currentStep || detail.run.activeStep) return false
  if (Array.isArray(detail.currentSteps)) return detail.currentSteps.length === 0
  return "activeStep" in detail.run && detail.run.activeStep === null
}

function runInactive(detail: FlowgraphRunDetail): boolean {
  if (!runQuiescent(detail) || detail.pendingPermissions?.length) return false
  if (!(["completed", "failed", "cancelled"] as string[]).includes(detail.run.status)) return false
  if (detail.run.status !== "cancelled") return true
  const cancellation = detail.run.cancel
  return cancellation !== null && typeof cancellation === "object" &&
    "nativeStopConfirmed" in cancellation && cancellation.nativeStopConfirmed === true
}

export class FlowgraphExecutor implements Executor {
  readonly mode = "workflow" as const
  private readonly client: FlowgraphClient
  private readonly sessions: Pick<NativeBridge, "getSession" | "ensureLocation">
  private readonly trust: TrustedContextProvider
  private readonly logger: Logger
  private readonly verificationTimeoutMs: number

  constructor(private readonly options: FlowgraphExecutorOptions) {
    this.client = options.client
    this.sessions = options.sessions
    this.trust = options.trust
    this.logger = options.logger
    this.verificationTimeoutMs = options.verificationTimeoutMs ?? 20_000
  }

  async validate(input: {
    name: string
    directory: string
    expected?: ExecutionContext
  }): Promise<ExecutionContext | undefined> {
    try {
      const current = await this.contextAt(input.name, input.directory, input.expected)
      const capabilities = await this.client.capabilities(undefined, callOptions(input.directory))
      if (capabilities.rpc.id !== "flowgraph" || capabilities.rpc.version !== 1) {
        throw new FlowgraphUnavailableError("Flowgraph RPC contract version is not compatible with Taskfeed")
      }
      const canonical = this.options.canonicalDirectory
      return await authorizeExecutionContext(
        current,
        input.expected,
        canonical && canonical !== input.directory ? () => this.contextAt(input.name, canonical) : undefined,
      )
    } catch (error) {
      if (error instanceof FlowgraphUnavailableError) throw error
      throw new FlowgraphUnavailableError(`Flowgraph is unavailable: ${errorText(error)}`)
    }
  }

  private async contextAt(name: string, directory: string, expected?: ExecutionContext): Promise<ExecutionContext> {
    const trusted = await this.captureTrusted(directory, expected)
    const { workflows } = await this.client.listWorkflows(undefined, callOptions(directory))
    const workflow = workflows.find((item) => item.id === name)
    if (!workflow) throw new FlowgraphUnavailableError(`Flowgraph workflow "${name}" was not found at ${directory}`)
    if (!workflow.valid || !workflow.hash) {
      throw new FlowgraphUnavailableError(
        `Flowgraph workflow "${name}" is invalid: ${workflow.errors.map((item) => item.message).join("; ")}`,
      )
    }
    return { ...contextDigests(trusted), workflowHash: workflow.hash }
  }

  async start(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    execution: ExecutionMode
    prompt: string
    attempt: number
    requestID: string
    context?: ExecutionContext
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle> {
    const context = input.context
    if (!context?.workflowHash) throw new PreAdmissionError("Flowgraph execution has no authorized workflow identity")
    try {
      await this.sessions.ensureLocation(input.workspace.directory)
      await input.verifyAdmission?.()
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(`Flowgraph pre-admission check failed: ${errorText(error)}`, { cause: error })
    }

    let started: { runID: string; status: string; revision: number }
    try {
      started = await this.client.startRun(
        {
          workflowID: input.execution.name,
          objective: input.prompt,
          requestID: input.requestID,
        },
        callOptions(input.workspace.directory),
      )
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      if (isRpcError(error) && PRE_ADMISSION_START_ERRORS.has(error.type)) {
        throw new PreAdmissionError(`Flowgraph rejected the run before admission: ${errorText(error)}`, {
          transient: error.type === "project_busy",
        })
      }
      throw new ExecutionAdmissionError(`Flowgraph start response is uncertain: ${errorText(error)}`, undefined, { cause: error })
    }

    const handle: ExecutionHandle = { runID: started.runID, runRevision: started.revision }
    try {
      const deadline = Date.now() + this.verificationTimeoutMs
      for (;;) {
        const detail = await this.detail(started.runID, input.workspace.directory)
        if (detail.run.workflowID !== input.execution.name ||
            (detail.run.requestID !== undefined && detail.run.requestID !== input.requestID)) {
          throw new FlowgraphIsolationError("Flowgraph returned a run for a different workflow or request")
        }
        if (detail.run.project && detail.run.project.directory !== input.workspace.directory) {
          throw new FlowgraphIsolationError("Flowgraph created the run outside the Taskfeed worktree")
        }
        if (detail.run.project || runInactive(detail)) {
          return {
            ...handle,
            runRevision: detail.run.revision,
            ...(detail.run.runSessionID ? { rootSessionID: detail.run.runSessionID } : {}),
          }
        }
        if (Date.now() >= deadline) {
          throw new FlowgraphIsolationError("Flowgraph run ownership could not be verified before the deadline")
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    } catch (error) {
      throw new ExecutionAdmissionError(errorText(error), handle, { cause: error })
    }
  }

  async inspect(input: ExecutionInspectionInput): Promise<ExecutionObservation> {
    const { runID, workspaceDirectory } = input
    const blocked = (code: string, message: string): ExecutionObservation =>
      ({ state: "blocked", runID, error: { code, message } })
    if (!runID || !workspaceDirectory) return blocked("run_missing", "The recorded Flowgraph run or worktree is missing")
    let detail: FlowgraphRunDetail
    try { detail = await this.detail(runID, workspaceDirectory) }
    catch (error) {
      return blocked(error instanceof FlowgraphUnavailableError && error.cause === "not_found" ? "run_missing" : "flowgraph_unavailable", errorText(error))
    }
    const identity = await this.verifyRun(detail, input)
    if (identity !== "verified") return blocked(identity === "mismatch" ? "workspace_isolation_failed" : "workspace_unverified",
      "The Flowgraph run and worktree ownership could not be verified")
    const { run } = detail
    const ref = { runID, runRevision: run.revision, rootSessionID: run.runSessionID ?? undefined }
    const terminal = ["completed", "failed", "cancelled"].includes(run.status)
    if (detail.readOnly && !terminal) return blocked("flowgraph_incompatible", "The Flowgraph run is read-only to this harness")
    if (detail.pendingPermissions?.length) {
      return { ...ref, state: "waiting", error: { code: "permission_pending", message: "Resolve the native permission in OpenCode" } }
    }
    if (run.status === "running" || run.status === "pausing") return { ...ref, state: "running" }
    const routePause = run.status === "paused" && run.pause?.reason === "route"
    if (!terminal && !routePause) {
      if (run.status !== "paused" && run.status !== "blocked") return blocked("flowgraph_incompatible", "Unsupported Flowgraph run status")
      const blocker = detail.blockers?.[0]
      return { ...ref, state: "waiting", error: { code: blocker?.type ?? "flowgraph_waiting",
        message: blocker?.message ?? "Flowgraph is waiting for provider-side input" } }
    }
    if (terminal ? !runInactive(detail) : !runQuiescent(detail)) {
      return blocked("run_cleanup_unconfirmed", "Flowgraph has not confirmed that native work stopped")
    }
    const last = run.steps.at(-1)
    const result = last && await this.lastStep(runID, last, workspaceDirectory)
    const outcome = result?.result?.outcome ?? last?.outcome
    const summary = (result?.result?.summary ?? result?.result?.feedback ?? run.failure?.message ??
      `Flowgraph run ${runID} ${run.status}`).slice(0, 8000)
    const settled = {
      ...ref, inactive: true, summary,
      executionOutcome: { status: run.status, node: last?.nodeID, outcome, reason: summary },
    }
    if (run.status === "completed") return { ...settled, state: "completed", noChanges: outcome === "no_change" }
    if (run.status === "cancelled") return { ...settled, state: "cancelled" }
    if (routePause && outcome !== "failed" && outcome !== "retryable") {
      return { ...settled, state: "blocked", error: { code: "workflow_blocked", message: summary } }
    }
    return { ...settled, state: "failed", error: { code: outcome === "retryable" ? "workflow_retryable" : "flowgraph_failed", message: summary } }
  }

  async cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean; observation?: ExecutionObservation }> {
    if (!input.runID) return { confirmed: true }
    if (!input.workspaceDirectory) return { confirmed: false }
    try {
      const detail = await this.detail(input.runID, input.workspaceDirectory)
      const ownership = await this.verifyRun(detail, input)
      if (ownership !== "verified") return { confirmed: false }
      if (runInactive(detail)) return { confirmed: true }
      if (detail.readOnly) return { confirmed: false }
      if (["completed", "failed", "cancelled"].includes(detail.run.status)) return { confirmed: false }
      await this.options.verifyCancellation?.(input)
      await this.cancelRun(input.runID, detail.run.revision, input.jobID, input.workspaceDirectory)
      const after = await this.detail(input.runID, input.workspaceDirectory)
      return { confirmed: runInactive(after) && await this.verifyRun(after, input) === "verified" }
    } catch {
      return { confirmed: false }
    }
  }

  async recover(input: {
    jobID: string
    workspace: Workspace
    attempt: number
    requestID: string
    workflowID?: string
    objective?: string
  }): Promise<ExecutionRecovery> {
    const directory = input.workspace.directory
    const result = await this.client.listRuns({ limit: 200 }, this.observationLocation(directory))
    // Older Flowgraph releases omit requestID from list summaries. Resolve the
    // candidates that could still belong to this request before concluding that
    // a complete inventory has no match.
    const candidates = result.runs.filter((run) => run.requestID === undefined || run.requestID === input.requestID)
    const detailed: FlowgraphRunDetail[] = []
    try {
      for (const candidate of candidates) {
        detailed.push(await this.detail(candidate.runID, directory))
      }
    } catch (error) {
      return { kind: "unknown", message: `The Flowgraph run inventory could not be verified: ${errorText(error)}` }
    }
    const matching = detailed.filter((detail) => detail.run.requestID === input.requestID)
    if (matching.some((detail) => detail.run.project && detail.run.project.directory !== directory)) {
      return { kind: "unknown", message: "A Flowgraph run matches the admitted request in a different worktree; admission cannot be safely adopted" }
    }
    const runs = matching.filter((detail) => !detail.run.project || detail.run.project.directory === directory)
    if (runs.length > 1) return { kind: "unknown", message: "Multiple Flowgraph runs match the admitted request" }
    const detail = runs[0]
    if (!detail) return { kind: "unknown", message: "No Flowgraph run matches the admitted request" }
    const verification = await this.verifyRun(detail, { jobID: input.jobID, attempt: input.attempt, workspaceDirectory: directory })
    if (verification !== "verified") {
      return { kind: "unknown", message: "The matching Flowgraph run has no verified sessions in the assigned worktree" }
    }
    return {
      kind: "found",
      handle: {
        runID: detail.run.runID,
        runRevision: detail.run.revision,
        ...(detail.run.runSessionID ? { rootSessionID: detail.run.runSessionID } : {}),
      },
    }
  }

  private async detail(runID: string, directory: string): Promise<FlowgraphRunDetail> {
    try {
      const response = await this.client.getRun({ runID }, this.observationLocation(directory))
      const parsed = FlowgraphRpc.methods.getRun.output.safeParse(response)
      if (!parsed.success) throw new FlowgraphUnavailableError("Flowgraph returned an incompatible run record", "incompatible")
      if (parsed.data.run.runID !== runID) throw new FlowgraphIsolationError("Flowgraph returned a different run ID")
      return parsed.data
    } catch (error) {
      if (error instanceof FlowgraphUnavailableError || error instanceof FlowgraphIsolationError) throw error
      if (errorText(error).includes("rpc.invalid_output")) {
        throw new FlowgraphUnavailableError("Flowgraph returned an incompatible run record", "incompatible")
      }
      throw new FlowgraphUnavailableError(
        `Flowgraph run ${runID} is unavailable: ${errorText(error)}`,
        (isRpcError(error) && error.type === "not_found") ||
          (typeof error === "object" && error !== null && "code" in error && error.code === "not_found") ? "not_found" : undefined,
      )
    }
  }

  private async cancelRun(runID: string, revision: number, jobID: string, directory: string): Promise<void> {
    await this.client.cancelRun(
      {
        runID,
        requestID: `tf:${jobID}:0:cancel:${stableHash(`${revision}`, 24)}`,
        expectedRevision: revision,
      },
      callOptions(directory),
    )
  }

  private async captureTrusted(directory: string, expected?: ExecutionContext): Promise<TrustedContextSnapshot> {
    const deadline = Date.now() + this.verificationTimeoutMs
    for (;;) {
      const snapshot = await this.trust.snapshot(directory, expected)
      if (Object.keys(snapshot.agents).length > 0 && Object.keys(snapshot.plugins).length > 0) return snapshot
      if (Date.now() >= deadline) {
        throw new FlowgraphUnavailableError(`The agent/plugin registry at ${directory} is not ready`)
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  private observationLocation(directory: string) {
    return callOptions(directory)
  }

  private async verifyRun(
    detail: FlowgraphRunDetail,
    input: ExecutionInspectionInput,
  ): Promise<"verified" | "mismatch" | "unknown"> {
    const { run } = detail
    if (run.project && (run.project.directory !== input.workspaceDirectory ||
        (this.options.canonicalDirectory && run.project.canonical !== this.options.canonicalDirectory))) return "mismatch"
    const identity = run.requestID && /^tf:([^:]+):(\d+)(?::|$)/u.exec(run.requestID)
    if (run.requestID && (!identity || identity[1] !== input.jobID ||
        (input.attempt !== undefined && Number(identity[2]) !== input.attempt))) return "mismatch"
    if (input.rootSessionID && run.runSessionID && input.rootSessionID !== run.runSessionID) return "mismatch"
    const durable = Boolean(run.project && identity)
    if (durable || runInactive(detail)) return "verified"

    const active = detail.currentSteps ?? []
    const sessions = new Set(active.map((step) => step.sessionID))
    if (run.runSessionID && detail.currentSteps === undefined) sessions.add(run.runSessionID)
    if (sessions.size === 0) return durable ? "verified" : "unknown"
    const locations = await Promise.all([...sessions].map((id) =>
      this.sessions.getSession(id).then((session) => session?.location.directory).catch(() => undefined)))
    if (locations.some((directory) => directory !== undefined && directory !== input.workspaceDirectory)) return "mismatch"
    return locations.every((directory) => directory !== undefined) ? "verified" : "unknown"
  }

  private async lastStep(
    runID: string,
    step: FlowgraphStep,
    directory: string,
  ): Promise<{ result?: { outcome?: string; summary?: string; feedback?: string; evidence?: readonly { kind: string; value: string }[] } } | undefined> {
    try {
      return await this.client.getRunStep({ runID, stepID: step.stepID }, this.observationLocation(directory))
    } catch (error) {
      this.logger.debug("Flowgraph step evidence unavailable", {
        runID,
        stepID: step.stepID,
        error: errorText(error),
      })
      return undefined
    }
  }

}
