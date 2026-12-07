import { isRpcError } from "@opencode/client/promise"
import type { RpcClient } from "@opencode/client/promise"
import type { NativeBridge } from "../native/bridge.js"
import { PreAdmissionError, type ExecutionInspectionInput, type Executor } from "../../core/ports.js"
import type {
  ExecutionContext,
  ExecutionEvidence,
  ExecutionObservation,
  ExecutionMode,
  ExternalGate,
  IssueTask,
  Workspace,
} from "../../core/types.js"
import type { Logger } from "../../util/logger.js"
import { stableHash } from "../../util/ids.js"
import { contextDigests, policyDifferences, type TrustedContextProvider, type TrustedContextSnapshot } from "../native/trust.js"
import { FlowgraphRpc, type FlowgraphRpcDefinition, type FlowgraphRunDetail, type FlowgraphStep } from "./rpc.js"
import { workflowObjective } from "./objective.js"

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

function callOptions(directory: string) {
  return { location: { directory } }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message
  }
  return String(error)
}

function recoveryIdentity(input: { jobID: string; workspace: Workspace; attempt: number }): string {
  return `Taskfeed execution ${stableHash(JSON.stringify([input.jobID, input.workspace.directory, input.attempt]), 40)}\n`
}

function runInactive(detail: FlowgraphRunDetail): boolean {
  if (!runQuiescent(detail) || detail.pendingPermissions?.length) return false
  if (!(["completed", "failed", "cancelled"] as string[]).includes(detail.run.status)) return false
  if (detail.run.status !== "cancelled") return true
  const cancellation = detail.run.cancel
  return cancellation !== null && typeof cancellation === "object" &&
    "nativeStopConfirmed" in cancellation && cancellation.nativeStopConfirmed === true
}

function runQuiescent(detail: FlowgraphRunDetail): boolean {
  if (detail.currentStep || detail.run.activeStep) return false
  if (Array.isArray(detail.currentSteps)) return detail.currentSteps.length === 0
  return "activeStep" in detail.run && detail.run.activeStep === null
}

const PRE_ADMISSION_RESUME_ERRORS = new Set([
  "ambiguous_requires_confirmation",
  "idempotency_conflict",
  "invalid_input",
  "invalid_state",
  "not_found",
  "not_owner",
  "not_resumable",
  "permission_pending",
  "project_busy",
  "stale_revision",
])

export class FlowgraphExecutor implements Executor {
  readonly mode = "workflow" as const
  private readonly client: FlowgraphClient
  private readonly sessions: Pick<NativeBridge, "getSession" | "ensureLocation">
  private readonly trust: TrustedContextProvider
  private readonly logger: Logger
  private readonly verificationTimeoutMs: number
  private readonly validatedWorkflowHashes = new Map<string, string>()
  private trusted?: TrustedContextSnapshot

  constructor(private readonly options: FlowgraphExecutorOptions) {
    this.client = options.client
    this.sessions = options.sessions
    this.trust = options.trust
    this.logger = options.logger
    this.verificationTimeoutMs = options.verificationTimeoutMs ?? 20_000
  }

  async validate(input: { name: string; canonicalDirectory: string }): Promise<void> {
    try {
      this.trusted = await this.captureTrusted(input.canonicalDirectory, this.verificationTimeoutMs)
      const capabilities = await this.client.capabilities(undefined, callOptions(input.canonicalDirectory))
      if (capabilities.rpc.id !== "flowgraph" || capabilities.rpc.version !== 1) {
        throw new FlowgraphUnavailableError("Flowgraph RPC contract version is not compatible with Taskfeed")
      }
      const workflows = await this.client.listWorkflows(undefined, callOptions(input.canonicalDirectory))
      const workflow = workflows.workflows.find((item) => item.id === input.name)
      if (!workflow) {
        throw new FlowgraphUnavailableError(`Flowgraph workflow "${input.name}" was not found`)
      }
      if (!workflow.valid) {
        throw new FlowgraphUnavailableError(
          `Flowgraph workflow "${input.name}" is invalid: ${workflow.errors.map((item) => item.message).join("; ")}`,
        )
      }
      if (!workflow.hash) throw new FlowgraphUnavailableError(`Flowgraph workflow "${input.name}" did not expose a content hash`)
      this.validatedWorkflowHashes.set(input.name, workflow.hash)
    } catch (error) {
      if (error instanceof FlowgraphUnavailableError) throw error
      throw new FlowgraphUnavailableError(
        `Flowgraph is unavailable: ${errorText(error)}`,
      )
    }
  }

  captureContext(name: string): ExecutionContext | undefined {
    const workflowHash = this.validatedWorkflowHashes.get(name)
    return this.trusted && workflowHash ? { ...contextDigests(this.trusted), workflowHash } : undefined
  }

  forContext(context: ExecutionContext, name: string): FlowgraphExecutor {
    const executor = new FlowgraphExecutor({
      ...this.options,
    })
    executor.trusted = contextDigests(context)
    if (context.workflowHash) executor.validatedWorkflowHashes.set(name, context.workflowHash)
    return executor
  }

  async start(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    prompt: string
    idempotencyKey: string
    execution: ExecutionMode
    attempt: number
    requestID?: string
    objective?: string
  }): Promise<{ runID: string; runRevision: number; rootSessionID?: string }> {
    // Validate executable policy before mounting any worktree plugin.
    try {
      await this.ensureTrustedLocation(input.workspace.directory)
      const mountDeadline = Date.now() + this.verificationTimeoutMs
      for (;;) {
        try {
          const worktreeWorkflows = await this.client.listWorkflows(undefined, callOptions(input.workspace.directory))
          const workflow = worktreeWorkflows.workflows.find((item) => item.id === input.execution.name)
          if (!workflow) throw new FlowgraphUnavailableError(`Workflow "${input.execution.name}" is absent in the worktree`)
          if (!workflow.valid) throw new FlowgraphUnavailableError(`Workflow "${input.execution.name}" is invalid in the worktree`)
          const canonicalHash = this.validatedWorkflowHashes.get(input.execution.name)
          if (!canonicalHash || !workflow.hash || workflow.hash !== canonicalHash) {
            throw new FlowgraphIsolationError(
              "The workflow in the worktree does not match the canonical workflow validated by Taskfeed",
            )
          }
          break
        } catch (error) {
          if (error instanceof FlowgraphIsolationError || error instanceof FlowgraphUnavailableError) throw error
          if (Date.now() >= mountDeadline) {
            throw new FlowgraphUnavailableError(
              `Flowgraph is not available at the Taskfeed worktree location: ${errorText(error)}`,
            )
          }
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(`Flowgraph pre-admission check failed: ${errorText(error)}`)
    }
    const requestID = input.requestID ?? `tf:${input.jobID}:${input.attempt}`
    let started: { runID: string; status: string; revision: number }
    try {
      started = await this.client.startRun(
        {
          workflowID: input.execution.name,
          objective: input.requestID
            ? input.objective ?? workflowObjective(input.task)
            : recoveryIdentity(input) + (input.objective ?? workflowObjective(input.task)),
          requestID,
        },
        callOptions(input.workspace.directory),
      )
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new FlowgraphUnavailableError(
        `Could not start Flowgraph workflow "${input.execution.name}": ${
          errorText(error)
        }`,
      )
    }
    const deadline = Date.now() + this.verificationTimeoutMs
    for (;;) {
      const detail = await this.detail(started.runID, input.workspace.directory)
      if (detail.run.workflowID !== input.execution.name ||
          (detail.run.requestID && detail.run.requestID !== requestID)) {
        throw new FlowgraphIsolationError("Flowgraph start returned a run for a different workflow or request")
      }
      const verified = await this.verifyRun(detail, { ...input, workspaceDirectory: input.workspace.directory })
      if (verified === "mismatch") {
        await this.cancelRun(started.runID, detail.run.revision, input.jobID, input.workspace.directory).catch(() => undefined)
        throw new FlowgraphIsolationError(
          "Flowgraph created a native session outside the Taskfeed worktree; cancellation was requested",
        )
      }
      if (verified === "verified" && (detail.run.runSessionID || runInactive(detail))) {
        return {
          runID: started.runID,
          runRevision: detail.run.revision,
          rootSessionID: detail.run.runSessionID ?? undefined,
        }
      }
      if (Date.now() >= deadline) {
        throw new FlowgraphIsolationError("Flowgraph run ownership could not be verified before the deadline")
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  async recover(input: {
    jobID: string; workspace: Workspace; attempt: number
    rework?: { requestID: string; objective: string }
  }) {
    const directory = input.workspace.directory
    const result = await this.client.listRuns({ limit: 200 }, this.observationLocation(directory))
    const runs = result.runs.filter((run) =>
      (!run.project || run.project.directory === directory) &&
      (input.rework ? run.objective === input.rework.objective : run.objective.startsWith(recoveryIdentity(input))),
    )
    const details = await Promise.all(runs.map((run) => this.detail(run.runID, directory)))
    const matching = input.rework
      ? details.filter((detail) => detail.run.requestID === input.rework!.requestID)
      : details
    if (matching.length > 1) throw new Error("Multiple Flowgraph runs match the Taskfeed job and attempt")
    const detail = matching[0]
    if (!detail) return undefined
    const verification = await this.verifyRun(detail, { ...input, workspaceDirectory: directory })
    if (verification !== "verified") {
      throw new Error("The matching Flowgraph run has no verified sessions in the assigned worktree")
    }
    return { runID: detail.run.runID, runRevision: detail.run.revision, rootSessionID: detail.run.runSessionID ?? undefined }
  }

  async inspect(input: ExecutionInspectionInput & { workspaceDirectory?: string }): Promise<ExecutionObservation> {
    if (!input.runID) {
      return { state: "blocked", error: { code: "run_missing", message: "Flowgraph run reference is missing" } }
    }
    if (!input.workspaceDirectory) {
      return {
        state: "blocked",
        runID: input.runID,
        error: { code: "workspace_missing", message: "Worktree directory is missing from job state" },
      }
    }
    let detail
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
        error: {
          code: "workspace_isolation_failed",
          message: "The Flowgraph run or an active session does not match the recorded Taskfeed job and worktree",
        },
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
    if (!["running", "pausing", "paused", "blocked", "completed", "failed", "cancelled"].includes(run.status)) {
      return {
        state: "blocked", runID: run.runID, runRevision: run.revision,
        error: { code: "flowgraph_incompatible", message: "Flowgraph returned an unsupported run status" },
      }
    }
    if (detail.readOnly && !runInactive(detail)) {
      return {
        state: "blocked", runID: run.runID, runRevision: run.revision,
        error: {
          code: "flowgraph_incompatible",
          message: "Flowgraph can read this run but the current harness cannot control it",
          action: "Use a compatible Flowgraph harness to reconcile the active run. Capacity remains reserved.",
        },
      }
    }
    const usage = {
      input: run.usage?.input,
      output: run.usage?.output,
      costUSD: run.usage?.costUSD,
      source: "flowgraph_provider_reported",
      enforced: false,
    }
    const timing = detail.executionElapsedMs === undefined || detail.executionBudgetMs === undefined ? {} :
      { workflowExecution: { elapsedMs: detail.executionElapsedMs, budgetMs: detail.executionBudgetMs } }
    const last = run.steps.at(-1)
    const lastStep = last ? await this.lastStep(run.runID, last, input.workspaceDirectory) : undefined
    const evidence = this.evidence(lastStep)
    const summary = lastStep?.result?.summary?.slice(0, 8_000)
    if (detail.pendingPermissions?.length) {
      return {
        ...timing,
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
    if (run.status === "paused" && run.pause?.reason === "route") {
      const outcome = run.steps.at(-1)?.outcome
      const inactive = runQuiescent(detail) && detail.pendingPermissions?.length === 0 && detail.resumable !== true
      return {
        state: "blocked",
        runID: run.runID,
        runRevision: run.revision,
        usage,
        summary,
        resumable: false,
        ...(inactive ? { inactive: true } : {}),
        error: {
          code: "workflow_route",
          message: `Flowgraph ended at a route pause${outcome ? ` (${outcome})` : ""}`,
          action: inactive
            ? "This run has no continuation. Inspect the route outcome before retrying in the existing worktree."
            : "This run has no continuation. Wait until Flowgraph confirms that no work or permissions remain active before retrying.",
        },
      }
    }
    if (run.status === "paused") {
      if (!runQuiescent(detail) && (detail.currentSteps !== undefined || run.activeStep)) {
        return {
          ...timing, state: "blocked", runID: run.runID, runRevision: run.revision,
          error: { code: "run_cleanup_unconfirmed", message: "Flowgraph paused while native work may still be active" },
        }
      }
      return {
        state: "paused", runID: run.runID, runRevision: run.revision, usage,
        resumable: detail.resumable,
        ...(this.confirmRecoveryCheckpoint(detail) ? { interruptedRevision: run.revision } : {}),
        ...(run.pause?.reason === undefined ? {} : { pauseReason: run.pause.reason }),
      }
    }
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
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
      if (run.status === "completed") {
        const workflowOutcome = lastStep?.result?.outcome === "no_change" ? "no_change" as const : undefined
        if (last?.outcome === "no_change" && workflowOutcome === undefined) {
          return {
            ...timing, state: "blocked", runID: run.runID, runRevision: run.revision,
            error: { code: "flowgraph_unavailable", message: "Flowgraph's canonical no-change result is temporarily unavailable" },
          }
        }
        return {
          state: "completed",
          runID: run.runID,
          runRevision: run.revision,
          summary: text,
          evidence,
          usage,
          ...(workflowOutcome === undefined ? {} : { workflowOutcome }),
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
        }
      }
      return {
        state: "failed",
        runID: run.runID,
        runRevision: run.revision,
        summary: text,
        evidence,
        usage,
        error: {
          code: "flowgraph_failed",
          message: run.failure?.message ?? "Flowgraph run failed",
        },
      }
    }
    if (run.status === "blocked") {
      const blockers = detail.blockers ?? (run.blocker ? [run.blocker] : [])
      const human = blockers.find((item) => item.type === "human_input")
      if (human && blockers.every((item) => item.type === "human_input") && runQuiescent(detail)) {
        const review = human.review
        const artifact = review?.type === "content" && review.content
          ? {
              type: "content" as const,
              content: review.content,
              contentHash: stableHash(review.content, 64),
            }
          : human.artifact
        const gate: ExternalGate = {
          kind: "workflow_human",
          providerRevision: run.revision,
          ...(review === undefined ? {} : { providerGateID: review.gateID, reviewType: review.type }),
          nodeID: human.nodeID,
          outcomes: human.outcomes,
          ...(artifact === undefined ? {} : { artifact }),
          summary: human.message,
          evidence,
        }
        return {
          state: "awaiting_approval",
          runID: run.runID,
          runRevision: run.revision,
          gate,
          summary: human.message,
          evidence,
          usage,
        }
      }
      const blocker = blockers[0] ?? run.blocker
      const interrupted = await this.confirmInterruptedNodes(detail, input.workspaceDirectory)
      const manualRecovery = this.confirmRecoveryCheckpoint(detail)
      return {
        ...timing,
        state: "blocked",
        runID: run.runID,
        runRevision: run.revision,
        usage,
        resumable: detail.resumable === true && !detail.readOnly,
        ...(interrupted || manualRecovery ? { interruptedRevision: run.revision } : {}),
        ...(manualRecovery ? { inactive: true as const } : {}),
        error: {
          code: blocker?.type ?? "flowgraph_blocked",
          message: blocker?.message ?? "Flowgraph run is blocked",
          action: blocker?.type === "permission" ? "Resolve the native permission in OpenCode." : "Inspect the Flowgraph run and resume it explicitly.",
        },
      }
    }
    return { ...timing, state: "running", runID: run.runID, runRevision: run.revision, rootSessionID: run.runSessionID ?? undefined, usage }
  }

  async respond(input: {
    jobID: string
    task: IssueTask
    runID?: string
    workspaceDirectory: string
    gate: {
      providerRevision?: number
      providerGateID?: string
      reviewType?: "content" | "commit"
      nodeID?: string
      outcomes?: readonly string[]
    }
    decision: { kind: "approved" | "changes_requested" | "outcome"; outcome?: string; feedback: string }
    requestID: string
    attempt: number
  }): Promise<{ runID: string; runRevision: number; rootSessionID?: string }> {
    if (!input.runID) throw new Error("Flowgraph continuation requires a run ID")
    const expectedRevision = input.gate.providerRevision
    if (expectedRevision === undefined) throw new Error("Flowgraph gate has no provider revision")
    try {
      await this.ensureTrustedLocation(input.workspaceDirectory)
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }
    const outcome = this.outcome(input.decision, input.gate.outcomes ?? [])
    const response = await this.client.respondRun(
      {
        runID: input.runID,
        requestID: input.requestID,
        expectedRevision,
        ...(input.gate.providerGateID === undefined ? {} : { gateID: input.gate.providerGateID }),
        ...(input.gate.nodeID === undefined ? {} : { nodeID: input.gate.nodeID }),
        outcome,
        summary: `External decision: ${input.decision.kind}`,
        feedback: input.decision.feedback.slice(0, 4_000),
      },
      callOptions(input.workspaceDirectory),
    )
    return {
      runID: response.run.runID,
      runRevision: response.run.revision,
      ...(response.run.runSessionID ? { rootSessionID: response.run.runSessionID } : {}),
    }
  }

  async cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean; observation?: ExecutionObservation }> {
    if (!input.runID) return { confirmed: true }
    if (!input.workspaceDirectory) return { confirmed: false }
    try {
      const detail = await this.detail(input.runID, input.workspaceDirectory)
      const ownership = await this.verifyRun(detail, input, false)
      if (ownership !== "verified") return { confirmed: false }
      if (runInactive(detail)) return { confirmed: true }
      if (detail.readOnly) return { confirmed: false }
      if (["completed", "failed", "cancelled"].includes(detail.run.status)) return { confirmed: false }
      await this.options.verifyCancellation?.(input)
      await this.cancelRun(input.runID, detail.run.revision, input.jobID, this.options.canonicalDirectory ?? input.workspaceDirectory)
      const after = await this.detail(input.runID, input.workspaceDirectory)
      return { confirmed: runInactive(after) && await this.verifyRun(after, input, false) === "verified" }
    } catch {
      return { confirmed: false }
    }
  }

  async pause(input: ExecutionInspectionInput): Promise<void> {
    if (!input.runID || !input.workspaceDirectory) throw new Error("Flowgraph run reference is missing")
    const detail = await this.detail(input.runID, input.workspaceDirectory)
    await this.client.pauseRun(
      {
        runID: input.runID,
        requestID: `tf:${input.jobID}:0:pause:${stableHash(`${detail.run.revision}`, 24)}`,
        expectedRevision: detail.run.revision,
      },
      callOptions(input.workspaceDirectory),
    )
  }

  private async confirmInterruptedNodes(detail: FlowgraphRunDetail, directory: string): Promise<boolean> {
    const { blockers, currentSteps, run } = detail
    if (run.status !== "blocked" || detail.readOnly || !detail.resumable || detail.pendingPermissions?.length ||
        !blockers?.length || !currentSteps?.length ||
        blockers.some((blocker) => blocker.type !== "node_interrupted") ||
        currentSteps.some((step) => !blockers.some((blocker) => blocker.nodeID === step.nodeID) ||
          step.status !== "interrupted" || typeof step.sessionID !== "string")) return false
    const sessions = await Promise.all(currentSteps.map((step) => this.sessions.getSession(step.sessionID).catch(() => undefined)))
    return sessions.every((session) => session?.location.directory === directory &&
      session.time.idle !== undefined && session.outcome === "interrupted")
  }

  private confirmRecoveryCheckpoint(detail: FlowgraphRunDetail): boolean {
    return (detail.run.status === "blocked" || detail.run.status === "paused" && detail.run.pause?.reason === "user") &&
      detail.resumable === true && !detail.readOnly &&
      detail.recoveryRequiresConfirmation === true && runQuiescent(detail) && detail.pendingPermissions?.length === 0
  }

  async resume(input: ExecutionInspectionInput & {
    interruptedRevision?: number
    verifyAdmission?: () => Promise<void>
  }): Promise<void> {
    if (!input.runID || !input.workspaceDirectory) throw new Error("Flowgraph run reference is missing")
    let detail: FlowgraphRunDetail
    try {
      await this.ensureTrustedLocation(input.workspaceDirectory)
      detail = await this.detail(input.runID, input.workspaceDirectory)
      if (await this.verifyRun(detail, input, false) !== "verified") {
        throw new PreAdmissionError("The workflow checkpoint does not match the recorded Taskfeed run")
      }
      const confirmRetry = input.interruptedRevision !== undefined
      if (confirmRetry && (input.interruptedRevision !== detail.run.revision ||
          !(this.confirmRecoveryCheckpoint(detail) || await this.confirmInterruptedNodes(detail, input.workspaceDirectory)))) {
        throw new PreAdmissionError("The interrupted Flowgraph checkpoint changed or its sessions could not be verified")
      }
      if (detail.run.status === "paused" && (detail.run.pause?.reason === "route" || detail.resumable === false)) {
        throw new PreAdmissionError("Flowgraph reports that this paused run cannot be resumed")
      }
      if (detail.run.status !== "paused" && !confirmRetry) return
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(`Workflow resume was not admitted: ${errorText(error)}`, { cause: error })
    }
    await input.verifyAdmission?.()
    try {
      await this.client.resumeRun(
        {
          runID: input.runID,
          requestID: `tf:${input.jobID}:0:resume:${stableHash(`${detail.run.revision}`, 24)}`,
          expectedRevision: detail.run.revision,
          confirmRetry: input.interruptedRevision !== undefined,
        },
        callOptions(input.workspaceDirectory),
      )
    } catch (error) {
      if (isRpcError(error) && PRE_ADMISSION_RESUME_ERRORS.has(error.type)) {
        throw new PreAdmissionError(`Flowgraph refused resume before execution admission: ${error.message}`, { cause: error })
      }
      throw error
    }
  }

  private async detail(runID: string, directory: string) {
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

  private async assertTrustedContext(directory: string, waitMs = 0): Promise<void> {
    if (!this.trusted) {
      throw new FlowgraphIsolationError("Taskfeed has no canonical trusted agent/plugin snapshot")
    }
    const current = await this.captureTrusted(directory, waitMs)
    const { agents: agentDiff, config, plugins: pluginDiff } = policyDifferences(this.trusted, current)
    if (agentDiff.length > 0) {
      throw new FlowgraphIsolationError(
        `Agent definitions at the worktree location do not match the authorized definitions (${agentDiff.slice(0, 10).join(", ")})`,
      )
    }
    if (config) {
      throw new FlowgraphIsolationError(
        "Worktree executable policy no longer matches the authorized configuration. Compare opencode.json, opencode.jsonc and .opencode files with the canonical checkout.",
      )
    }
    if (pluginDiff.length > 0) {
      throw new FlowgraphIsolationError(
        `Plugin configuration at the worktree location does not match the authorized configuration (${pluginDiff.slice(0, 10).join(", ")})`,
      )
    }
  }

  private async ensureTrustedLocation(directory: string): Promise<void> {
    if (!this.trusted) throw new FlowgraphIsolationError("Taskfeed has no canonical trusted execution snapshot")
    if (await this.trust.configSnapshot(directory, this.trusted.configHash) !== this.trusted.configHash) {
      throw new FlowgraphIsolationError(
        "Worktree executable policy differs from the authorized snapshot before location activation. Compare opencode.json, opencode.jsonc and .opencode files with the canonical checkout.",
      )
    }
    await this.sessions.ensureLocation(directory)
    await this.assertTrustedContext(directory, this.verificationTimeoutMs)
  }

  private observationLocation(directory: string) {
    return callOptions(this.options.canonicalDirectory ?? directory)
  }

  private async verifyRun(
    detail: FlowgraphRunDetail,
    input: ExecutionInspectionInput,
    verifyActive = true,
  ): Promise<"verified" | "mismatch" | "unknown"> {
    const { run } = detail
    if (run.project && (run.project.directory !== input.workspaceDirectory ||
        (this.options.canonicalDirectory && run.project.canonical !== this.options.canonicalDirectory))) return "mismatch"
    const identity = run.requestID && /^tf:([^:]+):(\d+)(?::|$)/u.exec(run.requestID)
    if (run.requestID && (!identity || identity[1] !== input.jobID ||
        (input.attempt !== undefined && Number(identity[2]) !== input.attempt))) return "mismatch"
    if (input.rootSessionID && run.runSessionID && input.rootSessionID !== run.runSessionID) return "mismatch"
    const durable = Boolean(run.project && identity)
    if (durable && (!verifyActive || runInactive(detail))) return "verified"

    const active = detail.currentSteps ?? []
    const sessions = new Set(active.map((step) => step.sessionID))
    if (run.runSessionID && (!durable || detail.currentSteps === undefined)) sessions.add(run.runSessionID)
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
    step:
      | {
          result?: { evidence?: readonly { kind: string; value: string }[] }
        }
      | undefined,
  ): ExecutionEvidence[] {
    return (step?.result?.evidence ?? []).slice(0, 20).map((item) => ({
      kind: (["file", "command", "url", "note"].includes(item.kind) ? item.kind : "note") as ExecutionEvidence["kind"],
      value: item.value.slice(0, 1_000),
    }))
  }

  private outcome(
    decision: { kind: "approved" | "changes_requested" | "outcome"; outcome?: string },
    declared: readonly string[],
  ): string {
    if (decision.kind === "outcome" && decision.outcome && declared.includes(decision.outcome)) return decision.outcome
    const desired = decision.kind === "approved" ? "approved" : "changes_requested"
    if (declared.includes(desired)) return desired
    throw new Error(`Flowgraph gate does not declare outcome "${desired}"`)
  }
}
