import { isRpcError } from "@opencode/client/promise"
import type { RpcClient } from "@opencode/client/promise"
import type { NativeBridge } from "../native/bridge.js"
import { readTaskfeedMetadata } from "../native/metadata.js"
import {
  ExecutionAdmissionError,
  PreAdmissionError,
  type ExecutionHandle,
  type ExecutionInspectionInput,
  type ExecutionRecovery,
  type Executor,
  type OrphanAssessment,
} from "../../core/ports.js"
import type {
  ExecutionObservation,
  ExecutionMode,
  ExecutionTask,
  Workspace,
} from "../../core/types.js"
import type { Logger } from "../../util/logger.js"
import { executionIDFor } from "../../core/ownership.js"
import { stableHash } from "../../util/ids.js"
import { FlowgraphRpc, type FlowgraphRpcDefinition, type FlowgraphRunDetail, type FlowgraphStep } from "./rpc.js"
import {
  flowgraphEvidenceStepID,
  flowgraphObservation,
  flowgraphRunInactive,
  flowgraphRunQuiescent,
} from "./status.js"

export type FlowgraphClient = RpcClient<FlowgraphRpcDefinition>

// listRuns is the only public inventory. It returns this location's currently
// stored runs up to the limit and exposes neither a requestID lookup nor a
// tombstone, so no page length can prove that a run was never admitted or that
// its harness execution stopped. Only affirmative evidence may retire a request.
const INVENTORY_LIMIT = 200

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
  readonly sessions: Pick<NativeBridge, "getSession" | "ensureLocation"> &
    Partial<Pick<NativeBridge, "findJobSessions" | "permissions" | "idleBackground">>
  readonly logger: Logger
  readonly canonicalDirectory?: string
  readonly verifyCancellation?: (input: ExecutionInspectionInput) => Promise<void>
  readonly verificationTimeoutMs?: number
  /** True only when findRun reads the complete local workflow state in-process. */
  readonly authoritativeFindRun?: boolean
}

export const PRE_ADMISSION_START_ERRORS = new Set([
  "invalid_input",
  "invalid_state",
  "invalid_workflow",
  "not_found",
  "unsafe_path",
  "too_many_runs",
  "project_busy",
  "idempotency_conflict",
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

export class FlowgraphExecutor implements Executor {
  readonly mode = "workflow" as const
  private readonly client: FlowgraphClient
  private readonly sessions: FlowgraphExecutorOptions["sessions"]
  private readonly logger: Logger
  private readonly verificationTimeoutMs: number

  constructor(private readonly options: FlowgraphExecutorOptions) {
    this.client = options.client
    this.sessions = options.sessions
    this.logger = options.logger
    this.verificationTimeoutMs = options.verificationTimeoutMs ?? 20_000
  }

  async start(input: {
    jobID: string
    task: ExecutionTask
    workspace: Workspace
    execution: ExecutionMode
    prompt: string
    attempt: number
    requestID: string
    executionID?: string
    saveHandle?: (handle: ExecutionHandle) => void
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle> {
    try {
      await this.sessions.ensureLocation(input.workspace.directory)
      await input.verifyAdmission?.()
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(`Flowgraph pre-admission check failed: ${errorText(error)}`, { cause: error })
    }

    const limit = await this.advertisedObjectiveLimit(input.workspace.directory)
    if (limit !== undefined) {
      const bytes = Buffer.byteLength(input.prompt, "utf8")
      if (bytes > limit) {
        throw new PreAdmissionError(
          `Flowgraph advertises a maximum objective of ${limit} bytes, but this task's assembled objective is ${bytes} bytes. ` +
          "Taskfeed will not truncate or rewrite task requirements, authorized instructions, or review feedback. " +
          "Upgrade Flowgraph to a release without an application-level objective limit (companion Flowgraph issue #25), " +
          "or reduce the source task content, then retry this job.",
        )
      }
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

    const handle: ExecutionHandle = { runID: started.runID, nativeID: started.runID, runRevision: started.revision }
    input.saveHandle?.(handle)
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
        if (detail.run.project || flowgraphRunInactive(detail)) {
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

  async preflight(name: string, directory?: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const location = directory ?? this.options.canonicalDirectory
    if (!location) return { ok: false, message: "The host cannot verify the configured workflow without a project location" }
    try {
      const response = await this.client.listWorkflows({}, callOptions(location))
      const parsed = FlowgraphRpc.methods.listWorkflows.output.safeParse(response)
      if (!parsed.success) return { ok: false, message: "Flowgraph returned an incompatible workflow list" }
      const workflow = parsed.data.workflows.find((item) => item.id === name || item.name === name)
      if (!workflow) return { ok: false, message: `The configured workflow "${name}" is not available at this location` }
      if (!workflow.valid) {
        const detail = workflow.errors.map((item) => `${item.path}: ${item.message}`).join("; ")
        return { ok: false, message: `The configured workflow "${name}" is invalid${detail ? `: ${detail}` : ""}` }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, message: `Flowgraph workflow capabilities are unavailable: ${errorText(error)}` }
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
    const evidenceID = flowgraphEvidenceStepID(detail)
    const evidenceStep = evidenceID
      ? detail.run.steps.find((step) => step.stepID === evidenceID) ?? { stepID: evidenceID, sessionID: "" }
      : undefined
    const result = evidenceStep && await this.lastStep(runID, evidenceStep, workspaceDirectory)
    return flowgraphObservation(detail, result)
  }

  async cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean; observation?: ExecutionObservation }> {
    if (!input.runID) return { confirmed: true }
    if (!input.workspaceDirectory) return { confirmed: false }
    try {
      const detail = await this.detail(input.runID, input.workspaceDirectory)
      const ownership = await this.verifyRun(detail, input)
      if (ownership !== "verified") return { confirmed: false }
      if (flowgraphRunInactive(detail)) return { confirmed: true }
      if (detail.readOnly) return { confirmed: false }
      if (["completed", "failed", "cancelled"].includes(detail.run.status)) return { confirmed: false }
      await this.options.verifyCancellation?.(input)
      await this.cancelRun(input.runID, detail.run.revision, input.jobID, input.workspaceDirectory)
      const after = await this.detail(input.runID, input.workspaceDirectory)
      return { confirmed: flowgraphRunInactive(after) && await this.verifyRun(after, input) === "verified" }
    } catch {
      return { confirmed: false }
    }
  }

  async recover(input: {
    jobID: string
    workspace: Workspace
    attempt: number
    requestID: string
    executionID?: string
    workflowID?: string
    objective?: string
    hadHandle?: boolean
    handle?: ExecutionHandle
  }): Promise<ExecutionRecovery> {
    const directory = input.workspace.directory
    const context = `request ${input.requestID} (job ${input.jobID}, attempt ${input.attempt}) in ${directory}`
    const persisted = input.hadHandle ?? Boolean(input.handle?.runID || input.handle?.nativeID || input.handle?.sessionID)
    const findRun = (this.client as Partial<Pick<FlowgraphClient, "findRun">>).findRun
    if (typeof findRun === "function") {
      let parsed: ReturnType<typeof FlowgraphRpc.methods.findRun.output.safeParse> | undefined
      try {
        const response = await findRun.call(this.client, { requestID: input.requestID }, this.observationLocation(directory))
        parsed = FlowgraphRpc.methods.findRun.output.safeParse(response)
        if (!parsed.success) {
          this.logger.debug("Flowgraph returned an incompatible request lookup; falling back to run inventory", {
            requestID: input.requestID,
          })
        }
      } catch (error) {
        this.logger.debug("Flowgraph request lookup unavailable; falling back to run inventory", {
          requestID: input.requestID,
          error: errorText(error),
        })
      }
      if (parsed?.success) {
        if (parsed.data.state === "not_found") {
          if (!persisted && this.options.authoritativeFindRun) {
            return { kind: "not_admitted", message: `Flowgraph confirmed that request ${input.requestID} was not admitted in this workspace. Taskfeed will retire the stale attempt and retry through the normal authorized path.` }
          }
          return {
            kind: "unknown",
            message: persisted
              ? `Flowgraph reported no run for ${context} after a run handle had already been observed. The stored run record may have been lost, so Taskfeed keeps the execution reservation and will not launch a second execution.`
              : `Flowgraph reported no run for ${context}, but only an authoritative in-process lookup can retire an attempt without a persisted handle. Taskfeed keeps the execution reservation and re-observes.`,
          }
        }
        if (parsed.data.run.requestID !== undefined && parsed.data.run.requestID !== input.requestID) {
          return { kind: "unknown", message: `Flowgraph returned a different request for ${context}. Taskfeed keeps the execution reservation and re-observes.` }
        }
        if (input.workflowID !== undefined && parsed.data.run.workflowID !== input.workflowID) {
          return { kind: "unknown", message: `Flowgraph returned a different workflow run for ${context}. Taskfeed keeps the execution reservation and re-observes.` }
        }
        if (parsed.data.run.readOnly) {
          return { kind: "unknown", message: `The Flowgraph run for ${context} belongs to another harness and cannot be adopted by this host.` }
        }
        let detail: FlowgraphRunDetail
        try { detail = await this.detail(parsed.data.run.runID, directory) }
        catch (error) {
          return { kind: "unknown", message: `Flowgraph could not verify its run for ${context}: ${errorText(error)}. Taskfeed keeps the execution reservation and re-observes instead of launching a second execution.` }
        }
        if ((detail.run.requestID !== undefined && detail.run.requestID !== input.requestID) ||
            (input.workflowID !== undefined && detail.run.workflowID !== input.workflowID)) {
          return { kind: "unknown", message: `The Flowgraph run for ${context} no longer matches the recorded request identity. Taskfeed keeps the execution reservation and re-observes.` }
        }
        const verification = await this.verifyRun(detail, {
          jobID: input.jobID, attempt: input.attempt, workspaceDirectory: directory,
          ...(input.executionID ? { executionID: input.executionID } : {}),
        })
        if (verification !== "verified") {
          return { kind: "unknown", message: `The Flowgraph run for ${context} has no verified sessions in the assigned worktree. Taskfeed keeps the execution reservation and re-observes; it will not launch a second execution.` }
        }
        return {
          kind: "found",
          handle: {
            runID: detail.run.runID,
            nativeID: detail.run.runID,
            runRevision: detail.run.revision,
            ...(detail.run.runSessionID ? { rootSessionID: detail.run.runSessionID } : {}),
          },
        }
      }
    }
    let result: Awaited<ReturnType<FlowgraphClient["listRuns"]>>
    try {
      result = await this.client.listRuns({ limit: INVENTORY_LIMIT }, this.observationLocation(directory))
    } catch (error) {
      return { kind: "unknown", message: `Flowgraph could not list its runs for ${context}: ${errorText(error)}. Taskfeed keeps the execution reservation and re-observes instead of launching a second execution.` }
    }
    const truncated = result.runs.length >= INVENTORY_LIMIT
    // Older Flowgraph releases omit requestID from list summaries. Resolve the
    // candidates that could still belong to this request before treating the
    // page as having no match.
    const candidates = result.runs.filter((run) => run.requestID === undefined || run.requestID === input.requestID)
    const detailed: FlowgraphRunDetail[] = []
    try {
      for (const candidate of candidates) {
        detailed.push(await this.detail(candidate.runID, directory))
      }
    } catch (error) {
      return { kind: "unknown", message: `Flowgraph could not verify its run inventory for ${context}: ${errorText(error)}. Taskfeed keeps the execution reservation and re-observes instead of launching a second execution.` }
    }
    const matching = detailed.filter((detail) => detail.run.requestID === input.requestID)
    if (matching.some((detail) => detail.run.project && detail.run.project.directory !== directory)) {
      return { kind: "unknown", message: `A Flowgraph run for ${context} belongs to a different worktree, so Taskfeed can neither adopt it nor prove the assigned worktree idle. The execution reservation is kept; inspect that run before restarting this work.` }
    }
    const runs = matching.filter((detail) => !detail.run.project || detail.run.project.directory === directory)
    if (runs.length > 1) {
      return { kind: "unknown", message: `Flowgraph reports ${runs.length} runs for ${context}. The execution reservation is kept; resolve the duplicate Flowgraph runs before retrying this work.` }
    }
    const detail = runs[0]
    if (!detail) {
      // A short page is not proof of non-admission: listRuns scans the currently
      // stored run records, so a record lost across a restart looks identical to
      // a request that was never admitted, and a stopped harness execution looks
      // identical to one still running. Keep the attempt reserved until Flowgraph
      // or the harness affirms absence or inactivity.
      const inventory = truncated
        ? `a truncated ${result.runs.length}-run page`
        : `a ${result.runs.length}-run inventory`
      return { kind: "unknown", message: `Flowgraph returned ${inventory} without a run for ${context}. listRuns only scans its currently stored run records, so a missing entry proves neither that the request was never admitted nor that its harness execution stopped. Taskfeed keeps the execution reservation and re-observes; it will not launch a second execution until Flowgraph or the harness affirmatively settles this attempt.` }
    }
    const verification = await this.verifyRun(detail, {
      jobID: input.jobID, attempt: input.attempt, workspaceDirectory: directory,
      ...(input.executionID ? { executionID: input.executionID } : {}),
    })
    if (verification !== "verified") {
      return { kind: "unknown", message: `The Flowgraph run for ${context} has no verified sessions in the assigned worktree. Taskfeed keeps the execution reservation and re-observes; it will not launch a second execution.` }
    }
    return {
      kind: "found",
      handle: {
        runID: detail.run.runID,
        nativeID: detail.run.runID,
        runRevision: detail.run.revision,
        ...(detail.run.runSessionID ? { rootSessionID: detail.run.runSessionID } : {}),
      },
    }
  }

  async assessOrphan(input: ExecutionInspectionInput & { requestID: string; promptMessageID?: string }): Promise<OrphanAssessment> {
    const directory = input.workspaceDirectory
    if (!directory) return { kind: "refused_unavailable", message: "The recorded worktree is missing, so Flowgraph inspection cannot prove inactivity." }
    const context = `request ${input.requestID} (job ${input.jobID}, attempt ${input.attempt}) in ${directory}`
    let listed: Awaited<ReturnType<FlowgraphClient["listRuns"]>>
    try {
      listed = await this.client.listRuns({ limit: INVENTORY_LIMIT }, this.observationLocation(directory))
    } catch (error) {
      return { kind: "refused_unavailable", message: `Flowgraph could not list its runs for ${context}: ${errorText(error)}` }
    }
    const truncated = listed.runs.length >= INVENTORY_LIMIT
    const candidates = listed.runs.filter((run) => run.requestID === undefined || run.requestID === input.requestID)
    const detailed: FlowgraphRunDetail[] = []
    try {
      for (const candidate of candidates) detailed.push(await this.detail(candidate.runID, directory))
      if (input.runID && !listed.runs.some((run) => run.runID === input.runID)) {
        try { detailed.push(await this.detail(input.runID, directory)) }
        catch (error) {
          if (!(error instanceof FlowgraphUnavailableError && error.cause === "not_found")) throw error
        }
      }
    } catch (error) {
      return { kind: "refused_unavailable", message: `Flowgraph could not verify its run inventory for ${context}: ${errorText(error)}` }
    }
    const matching = detailed.filter((detail) =>
      detail.run.requestID === input.requestID || (detail.run.requestID === undefined && input.runID !== undefined && detail.run.runID === input.runID))
    if (matching.some((detail) => detail.run.project && detail.run.project.directory !== directory ||
        (this.options.canonicalDirectory && detail.run.project && detail.run.project.canonical !== this.options.canonicalDirectory))) {
      return { kind: "refused_unavailable", message: `A Flowgraph run for ${context} belongs to a different worktree, so ownership cannot be verified.` }
    }
    if (matching.length > 1) {
      return { kind: "refused_active", message: `Flowgraph reports ${matching.length} runs for ${context}. Resolve the duplicate runs before orphan recovery.`,
        evidence: matching.map((detail) => detail.run.runID).join(", ").slice(0, 400) }
    }
    const detail = matching[0]
    if (detail) {
      const active = ["running", "pausing", "paused", "blocked"].includes(detail.run.status) ||
        Boolean(detail.currentStep) || Boolean(detail.currentSteps?.length) || Boolean(detail.pendingPermissions?.length) ||
        !flowgraphRunQuiescent(detail) || (["completed", "failed", "cancelled"].includes(detail.run.status) && !flowgraphRunInactive(detail))
      if (active) {
        return { kind: "refused_active", message: `Flowgraph run ${detail.run.runID} for ${context} is still active, waiting or has not confirmed native cleanup.`,
          evidence: `run ${detail.run.runID} status ${detail.run.status}` }
      }
      return { kind: "refused_active", message: `A matching Flowgraph run ${detail.run.runID} is recorded for ${context}; let Taskfeed reconcile its outcome instead of retiring the attempt.`,
        evidence: `run ${detail.run.runID} status ${detail.run.status}` }
    }
    const sessionCheck = await this.assessAssociatedSessions(input, directory)
    if (sessionCheck.kind !== "clear") return sessionCheck
    const inventory = truncated ? `a truncated ${listed.runs.length}-run page` : `a ${listed.runs.length}-run inventory`
    return { kind: "attestation_required",
      message: `Flowgraph returned ${inventory} without a run for ${context}. A missing inventory entry proves neither non-admission nor that the harness execution stopped; explicit operator attestation is required.`,
      evidence: `${inventory}; ${sessionCheck.evidence}` }
  }

  private async assessAssociatedSessions(
    input: ExecutionInspectionInput & { requestID: string },
    directory: string,
  ): Promise<{ kind: "clear"; evidence: string } | Extract<OrphanAssessment, { kind: "refused_active" | "refused_unavailable" }>> {
    const sessions = this.sessions.findJobSessions
    let matching: Array<{ id: string; time?: { busy?: number; idle?: number } }> = []
    if (sessions) {
      try {
        const rows = await sessions.call(this.sessions, directory, input.jobID)
        matching = rows.filter((session) => {
          const metadata = readTaskfeedMetadata(session.metadata)
          return session.location?.directory === directory && metadata?.jobID === input.jobID && metadata.attempt === input.attempt
        })
      } catch (error) {
        return { kind: "refused_unavailable", message: `OpenCode session inventory could not be inspected for ${input.requestID}: ${errorText(error)}` }
      }
    }
    const sessionIDs = new Set(matching.map((session) => session.id))
    if (input.rootSessionID) sessionIDs.add(input.rootSessionID)
    for (const sessionID of sessionIDs) {
      const session = matching.find((item) => item.id === sessionID)
      if (session) {
        if (session.time?.idle === undefined || (session.time.busy !== undefined && session.time.busy > session.time.idle) ||
            (this.sessions.idleBackground?.(session.id)?.length ?? 0) > 0) {
          return { kind: "refused_active", message: `Native session ${session.id} associated with ${input.requestID} may still be active.`,
            evidence: `session ${session.id} active in ${directory}` }
        }
        if (!this.sessions.permissions) {
          return { kind: "refused_unavailable", message: `OpenCode permissions could not be inspected for session ${session.id}.` }
        }
        try {
          if ((await this.sessions.permissions(session.id)).length > 0) {
            return { kind: "refused_active", message: `Native session ${session.id} associated with ${input.requestID} is waiting for permission.` }
          }
        } catch (error) {
          return { kind: "refused_unavailable", message: `OpenCode permissions could not be inspected for session ${session.id}: ${errorText(error)}` }
        }
      } else {
        try {
          const found = await this.sessions.getSession(sessionID)
          if (found && (found.time?.idle === undefined || (found.time.busy !== undefined && found.time.busy > found.time.idle) ||
              (this.sessions.idleBackground?.(sessionID)?.length ?? 0) > 0)) {
            return { kind: "refused_active", message: `Native session ${sessionID} associated with ${input.requestID} may still be active.` }
          }
          if (found) {
            if (!this.sessions.permissions) {
              return { kind: "refused_unavailable", message: `OpenCode permissions could not be inspected for session ${sessionID}.` }
            }
            if ((await this.sessions.permissions(sessionID)).length > 0) {
              return { kind: "refused_active", message: `Native session ${sessionID} associated with ${input.requestID} is waiting for permission.` }
            }
          }
        } catch (error) {
          return { kind: "refused_unavailable", message: `OpenCode could not inspect associated session ${sessionID}: ${errorText(error)}` }
        }
      }
    }
    return { kind: "clear", evidence: `checked ${sessionIDs.size} associated harness session(s)` }
  }

  private async advertisedObjectiveLimit(directory: string): Promise<number | undefined> {
    try {
      const capabilities = await this.client.capabilities({}, callOptions(directory))
      const parsed = FlowgraphRpc.methods.capabilities.output.safeParse(capabilities)
      if (!parsed.success) return undefined
      const limit = parsed.data.limits?.maxObjectiveBytes
      return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : undefined
    } catch {
      // Capability discovery is advisory: absent, unavailable, or malformed
      // output imposes no fallback cap and leaves the decision to startRun.
      return undefined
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
    if (input.nativeID && run.runID !== input.nativeID) return "mismatch"
    if (input.executionID && input.attempt !== undefined && input.executionID !== executionIDFor(input.jobID, input.attempt)) {
      return "mismatch"
    }
    const identity = run.requestID && /^tf:([^:]+):(\d+)(?::|$)/u.exec(run.requestID)
    if (run.requestID && (!identity || identity[1] !== input.jobID ||
        (input.attempt !== undefined && Number(identity[2]) !== input.attempt))) return "mismatch"
    if (input.rootSessionID && run.runSessionID && input.rootSessionID !== run.runSessionID) return "mismatch"
    const durable = Boolean(run.project && identity)
    if (durable || flowgraphRunInactive(detail)) return "verified"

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
  ): Promise<{ result?: { outcome?: string; summary?: string; feedback?: string } } | undefined> {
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
