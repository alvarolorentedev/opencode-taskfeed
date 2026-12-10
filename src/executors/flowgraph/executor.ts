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
  ExecutionEvidence,
  ExecutionObservation,
  ExecutionMode,
  IssueTask,
  Workspace,
} from "../../core/types.js"
import type { Logger } from "../../util/logger.js"
import { stableHash } from "../../util/ids.js"
import { contextDigests, policyDifferences, type TrustedContextProvider, type TrustedContextSnapshot } from "../native/trust.js"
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
  private readonly resumeAttempts = new Map<string, number>()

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
      const trusted = await this.captureTrusted(input.directory, this.verificationTimeoutMs)
      const capabilities = await this.client.capabilities(undefined, callOptions(input.directory))
      if (capabilities.rpc.id !== "flowgraph" || capabilities.rpc.version !== 1) {
        throw new FlowgraphUnavailableError("Flowgraph RPC contract version is not compatible with Taskfeed")
      }
      const workflows = await this.client.listWorkflows(undefined, callOptions(input.directory))
      const workflow = workflows.workflows.find((item) => item.id === input.name)
      if (!workflow) throw new FlowgraphUnavailableError(`Flowgraph workflow "${input.name}" was not found`)
      if (!workflow.valid || !workflow.hash) {
        throw new FlowgraphUnavailableError(
          `Flowgraph workflow "${input.name}" is invalid: ${workflow.errors.map((item) => item.message).join("; ")}`,
        )
      }
      if (input.expected) {
        const differences = policyDifferences(input.expected, trusted)
        const changed = [
          ...(differences.config ? ["opencode configuration"] : []),
          ...differences.plugins.map((key) => `plugin:${key}`),
          ...(input.expected.workflowHash === workflow.hash ? [] : ["workflow definition"]),
        ]
        if (changed.length > 0) {
          // Developer-side environment drift (for example a global plugin
          // update) must not stale a job: when the worktree still matches the
          // canonical checkout, the task did not author the difference, so the
          // current context is adopted. Anything else stays fail-closed.
          const recovered = await this.recoverPinnedContext(input, trusted, workflow.hash)
          if (recovered) return recovered
          throw new FlowgraphIsolationError(
            `The worktree execution policy changed since admission (${changed.slice(0, 8).join(", ")})`,
          )
        }
        return input.expected
      }
      return { ...contextDigests(trusted), workflowHash: workflow.hash }
    } catch (error) {
      if (error instanceof FlowgraphUnavailableError || error instanceof FlowgraphIsolationError) throw error
      throw new FlowgraphUnavailableError(`Flowgraph is unavailable: ${errorText(error)}`)
    }
  }

  /**
   * Adopts developer-side environment drift without staling the job. The
   * pinned workflow must still resolve unchanged in the worktree, and the
   * worktree's executable policy must match a fresh canonical snapshot:
   * then the task cannot have authored the difference. Returns undefined
   * when the drift is not provably developer-side.
   */
  private async recoverPinnedContext(
    input: { name: string; directory: string; expected?: ExecutionContext },
    trusted: TrustedContextSnapshot,
    workflowHash: string,
  ): Promise<ExecutionContext | undefined> {
    const canonical = this.options.canonicalDirectory
    if (!canonical || canonical === input.directory) return undefined
    if (input.expected?.workflowHash !== workflowHash) return undefined
    try {
      const canonicalTrusted = await this.captureTrusted(canonical, this.verificationTimeoutMs)
      const drift = policyDifferences(trusted, canonicalTrusted)
      if (drift.config || drift.plugins.length > 0) return undefined
      this.logger.info("adopted developer-side execution policy drift", { directory: input.directory })
      return { ...contextDigests(trusted), workflowHash }
    } catch {
      return undefined
    }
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
    readOnly?: boolean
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

  async inspect(input: ExecutionInspectionInput & { promptMessageID?: string }): Promise<ExecutionObservation> {
    if (!input.runID) {
      return { state: "blocked", error: { code: "run_missing", message: "Flowgraph run reference is missing" } }
    }
    if (!input.workspaceDirectory) {
      return { state: "blocked", runID: input.runID, error: { code: "workspace_missing", message: "Worktree directory is missing from job state" } }
    }
    let detail: FlowgraphRunDetail
    try {
      detail = await this.detail(input.runID, input.workspaceDirectory)
    } catch (error) {
      return {
        state: "blocked",
        runID: input.runID,
        error: {
          code: error instanceof FlowgraphIsolationError ? "workspace_isolation_failed" :
            error instanceof FlowgraphUnavailableError && error.cause === "not_found" ? "run_missing" :
            error instanceof FlowgraphUnavailableError && error.cause === "incompatible" ? "flowgraph_incompatible" : "flowgraph_unavailable",
          message: errorText(error),
          action: "Check that the canonical checkout exposes the Flowgraph RPC and supports this run record.",
        },
      }
    }
    const verification = await this.verifyRun(detail, input)
    if (verification === "mismatch") {
      return {
        state: "blocked",
        runID: input.runID,
        runRevision: detail.run.revision,
        error: { code: "workspace_isolation_failed", message: "The Flowgraph run does not match the recorded Taskfeed job and worktree" },
      }
    }
    if (verification !== "verified") {
      return {
        state: "blocked",
        runID: input.runID,
        runRevision: detail.run.revision,
        error: {
          code: "workspace_unverified",
          message: "Taskfeed cannot yet verify the run and its active worktree sessions",
          action: "Taskfeed will check the run again. Capacity remains reserved while its state is uncertain.",
        },
      }
    }
    const run = detail.run
    const usage = {
      input: run.usage?.input,
      output: run.usage?.output,
      costUSD: run.usage?.costUSD,
      source: "flowgraph_provider_reported",
      enforced: false,
    }
    const last = run.steps.at(-1)
    const routePause = run.status === "paused" && run.pause?.reason === "route"
    const needsResult = ["completed", "failed", "cancelled"].includes(run.status) || routePause
    const lastStep = last && needsResult ? await this.lastStep(run.runID, last, input.workspaceDirectory) : undefined
    const evidence = this.evidence(lastStep)
    const summary = lastStep?.result?.summary?.slice(0, 8_000)
    if (!["running", "pausing", "paused", "blocked", "completed", "failed", "cancelled"].includes(run.status)) {
      return { state: "blocked", runID: run.runID, runRevision: run.revision, error: { code: "flowgraph_incompatible", message: "Flowgraph returned an unsupported run status" } }
    }
    if (detail.readOnly && !["completed", "failed", "cancelled"].includes(run.status)) {
      return {
        state: "blocked",
        runID: run.runID,
        runRevision: run.revision,
        error: {
          code: "flowgraph_incompatible",
          message: "Flowgraph can read this run but the current harness cannot control it",
          action: "Use a compatible Flowgraph harness to reconcile the active run. Capacity remains reserved.",
        },
      }
    }
    if (detail.pendingPermissions?.length) {
      return {
        state: "blocked",
        runID: run.runID,
        runRevision: run.revision,
        usage,
        error: {
          code: "permission_pending",
          message: "A Flowgraph step is waiting on a native permission request",
          action: "Resolve the native permission in OpenCode; Taskfeed will not approve it.",
        },
      }
    }
    if (run.status === "running" || run.status === "pausing") {
      return { state: "running", runID: run.runID, runRevision: run.revision, rootSessionID: run.runSessionID ?? undefined, usage }
    }
    if (routePause) {
      if (!runQuiescent(detail)) {
        return {
          state: "blocked",
          runID: run.runID,
          runRevision: run.revision,
          usage,
          error: {
            code: "run_cleanup_unconfirmed",
            message: "Flowgraph ended at a route pause while native work may still be active",
            action: "Inspect the Flowgraph run and native sessions before releasing execution capacity.",
          },
        }
      }
      const outcome = lastStep?.result?.outcome ?? last?.outcome
      const reason = summary ?? lastStep?.result?.feedback?.slice(0, 8_000) ?? run.failure?.message ??
        "Flowgraph ended at a route pause without a recorded reason"
      const providerOutcome = {
        status: run.status,
        ...(last?.nodeID === undefined ? {} : { node: last.nodeID }),
        ...(outcome === undefined ? {} : { outcome }),
        reason,
      }
      if (outcome === "retryable" || outcome === "failed") {
        return {
          state: "failed",
          runID: run.runID,
          runRevision: run.revision,
          rootSessionID: run.runSessionID ?? undefined,
          summary: reason,
          evidence,
          usage,
          executionOutcome: providerOutcome,
          error: {
            code: outcome === "retryable" ? "workflow_retryable" : "flowgraph_failed",
            message: reason,
            action: "Taskfeed will retry this execution according to the configured attempt and backoff limits.",
          },
        }
      }
      return {
        state: "blocked",
        runID: run.runID,
        runRevision: run.revision,
        rootSessionID: run.runSessionID ?? undefined,
        summary: reason,
        evidence,
        usage,
        executionOutcome: providerOutcome,
        inactive: true,
        error: {
          code: "workflow_blocked",
          message: reason,
          action: "Resolve the provider-reported blocker, then retry the job. The worktree, commits and review feedback were preserved.",
        },
      }
    }
    if (run.status === "paused" || run.status === "blocked") {
      const blocker = detail.blockers?.[0] ?? run.blocker
      if (await this.resumeInterrupted(detail, input)) {
        return { state: "running", runID: run.runID, runRevision: run.revision, rootSessionID: run.runSessionID ?? undefined, usage }
      }
      const message = blocker?.message ?? run.failure?.message ?? "Flowgraph is waiting for provider-side input"
      return {
        state: "waiting",
        runID: run.runID,
        runRevision: run.revision,
        rootSessionID: run.runSessionID ?? undefined,
        usage,
        error: { code: blocker?.type ?? "flowgraph_waiting", message },
      }
    }
    if (["completed", "failed", "cancelled"].includes(run.status)) {
      if (!runInactive(detail)) {
        return {
          state: "blocked",
          runID: run.runID,
          runRevision: run.revision,
          usage,
          error: {
            code: "run_cleanup_unconfirmed",
            message: "Flowgraph reported a terminal run while native work may still be active",
            action: "Inspect the Flowgraph run and native sessions before releasing execution capacity.",
          },
        }
      }
      const text = summary ?? `Flowgraph run ${run.runID} ${run.status}`
      const outcome = lastStep?.result?.outcome ?? last?.outcome
      const providerOutcome = {
        status: run.status,
        ...(last?.nodeID === undefined ? {} : { node: last.nodeID }),
        ...(outcome === undefined ? {} : { outcome }),
        reason: text,
      }
      if (run.status === "completed") {
        const noChanges = lastStep?.result?.outcome === "no_change"
        return {
          state: "completed",
          runID: run.runID,
          runRevision: run.revision,
          ...(run.runSessionID ? { rootSessionID: run.runSessionID } : {}),
          summary: text,
          evidence,
          usage,
          executionOutcome: providerOutcome,
          ...(noChanges ? { noChanges: true } : {}),
        }
      }
      if (run.status === "cancelled") {
        return {
          state: "cancelled",
          runID: run.runID,
          runRevision: run.revision,
          summary: text,
          evidence,
          usage,
          executionOutcome: providerOutcome,
        }
      }
      return {
        state: "failed",
        runID: run.runID,
        runRevision: run.revision,
        summary: text,
        evidence,
        usage,
        executionOutcome: providerOutcome,
        inactive: true,
        error: { code: "flowgraph_failed", message: run.failure?.message ?? "Flowgraph run failed" },
      }
    }
    return {
      state: "running", runID: run.runID, runRevision: run.revision, usage,
      ...(run.runSessionID ? { rootSessionID: run.runSessionID } : {}),
    }
  }

  async continue(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    execution: ExecutionMode
    sessionID?: string
    runID?: string
    prompt: string
    requestID: string
    attempt: number
    context?: ExecutionContext
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle> {
    return await this.start({
      jobID: input.jobID,
      task: input.task,
      workspace: input.workspace,
      execution: input.execution,
      prompt: input.prompt,
      attempt: input.attempt,
      requestID: input.requestID,
      ...(input.context === undefined ? {} : { context: input.context }),
      ...(input.verifyAdmission === undefined ? {} : { verifyAdmission: input.verifyAdmission }),
    })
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
      await this.cancelRun(input.runID, detail.run.revision, input.jobID, this.options.canonicalDirectory ?? input.workspaceDirectory)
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
    if (!detail) {
      // A complete inventory proves the provider never admitted this request.
      // A truncated inventory cannot prove absence, so reconcile through the
      // idempotent start contract with the original requestID and objective.
      if (result.runs.length < 200) {
        return { kind: "not_admitted", evidence: "No Flowgraph run matches the admitted request in a complete inventory" }
      }
      if (input.workflowID === undefined || input.objective === undefined) {
        return { kind: "unknown", message: "No Flowgraph run matches the admitted request; admission cannot be proven" }
      }
      return await this.reconcileUncertain(input.workflowID, input.objective, input)
    }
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

  private async reconcileUncertain(workflowID: string, objective: string, input: {
    jobID: string
    workspace: Workspace
    attempt: number
    requestID: string
  }): Promise<ExecutionRecovery> {
    // Flowgraph start is idempotent on requestID: the same requestID and
    // objective returns the admitted run, while a conflicting objective proves
    // admission without safe adoption. A replay rejection cannot prove that the
    // original request was absent.
    const directory = input.workspace.directory
    let started: { runID: string; status: string; revision: number }
    try {
      started = await this.client.startRun(
        { workflowID, objective, requestID: input.requestID },
        callOptions(directory),
      )
    } catch (error) {
      // A replay rejected before admission only proves that this replay was
      // rejected. It cannot prove that an earlier request with the same ID was
      // never admitted, so the original reservation stays ambiguous.
      if (error instanceof PreAdmissionError) {
        return { kind: "unknown", message: `The provider rejected a replay of the uncertain request; earlier admission remains unproven: ${errorText(error)}` }
      }
      if (isRpcError(error) && PRE_ADMISSION_START_ERRORS.has(error.type)) {
        return { kind: "unknown", message: `The provider rejected a replay of the uncertain request; earlier admission remains unproven: ${errorText(error)}` }
      }
      if (isRpcError(error) && error.type === "idempotency_conflict") {
        return { kind: "unknown", message: "The request was admitted with a different objective; it cannot be safely adopted" }
      }
      return { kind: "unknown", message: `The uncertain request could not be reconciled: ${errorText(error)}` }
    }
    try {
      const detail = await this.detail(started.runID, directory)
      const verification = await this.verifyRun(detail, { jobID: input.jobID, attempt: input.attempt, workspaceDirectory: directory })
      if (verification !== "verified") {
        return { kind: "unknown", message: "The reconciled Flowgraph run has no verified sessions in the assigned worktree" }
      }
      return {
        kind: "found",
        handle: {
          runID: detail.run.runID,
          runRevision: detail.run.revision,
          ...(detail.run.runSessionID ? { rootSessionID: detail.run.runSessionID } : {}),
        },
      }
    } catch (error) {
      return { kind: "unknown", message: `The reconciled request could not be verified: ${errorText(error)}` }
    }
  }

  private async resumeInterrupted(detail: FlowgraphRunDetail, input: ExecutionInspectionInput): Promise<boolean> {
    const run = detail.run
    if (run.status !== "blocked" || detail.readOnly || detail.resumable !== true || detail.pendingPermissions?.length) return false
    const blocker = detail.blockers?.find((item) => item.type === "node_interrupted") ??
      (run.blocker?.type === "node_interrupted" ? run.blocker : undefined)
    if (!blocker || !input.workspaceDirectory || !input.jobID) return false
    const current = detail.currentSteps ?? (run.activeStep ? [run.activeStep] : [])
    if (current.some((step) => (step as { status?: string }).status !== "interrupted")) return false
    const key = `${run.runID}:${run.revision}`
    if ((this.resumeAttempts.get(key) ?? 0) > Date.now()) return false
    this.resumeAttempts.set(key, Date.now() + 5_000)
    try {
      await this.client.resumeRun({
        runID: run.runID,
        requestID: `tf:${input.jobID}:0:resume:${stableHash(String(run.revision), 24)}`,
        expectedRevision: run.revision,
        confirmRetry: true,
      }, callOptions(input.workspaceDirectory))
      this.logger.info("resumed a confirmed interrupted Flowgraph node", { runID: run.runID, revision: run.revision })
      return true
    } catch (error) {
      this.logger.warn("Flowgraph interrupted-node resume was refused", { runID: run.runID, revision: run.revision, error: errorText(error) })
      return false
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

  private async captureTrusted(directory: string, waitMs: number): Promise<TrustedContextSnapshot> {
    const deadline = Date.now() + waitMs
    for (;;) {
      const snapshot = await this.trust.snapshot(directory)
      if (Object.keys(snapshot.agents).length > 0 && Object.keys(snapshot.plugins).length > 0) return snapshot
      if (Date.now() >= deadline) {
        throw new FlowgraphUnavailableError(`The agent/plugin registry at ${directory} is not ready`)
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  private observationLocation(directory: string) {
    return callOptions(this.options.canonicalDirectory ?? directory)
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

  private evidence(
    step: { result?: { evidence?: readonly { kind: string; value: string }[] } } | undefined,
  ): ExecutionEvidence[] {
    return (step?.result?.evidence ?? []).slice(0, 20).map((item) => ({
      kind: (["file", "command", "url", "note"].includes(item.kind) ? item.kind : "note") as ExecutionEvidence["kind"],
      value: item.value.slice(0, 1_000),
    }))
  }
}
