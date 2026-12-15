import path from "node:path"
import {
  ExecutionAdmissionError,
  PreAdmissionError,
  type ExecutionHandle,
  type ExecutionInspectionInput,
  type ExecutionRecovery,
  type Executor,
  type OrphanAssessment,
} from "../../core/ports.js"
import type { ExecutionMode, ExecutionObservation, ExecutionTask, Workspace } from "../../core/types.js"
import { executionIDFor } from "../../core/ownership.js"
import type { WorkflowProvider, WorkflowProviderFactory, WorkflowProviderInput } from "../../runtime/workflow.js"
import { stateDirectory } from "../../storage/database.js"
import { stableHash } from "../../util/ids.js"
import {
  flowgraphEvidenceStepID,
  flowgraphObservation,
  flowgraphRunInactive,
  type FlowgraphStatusDetail,
  type FlowgraphStepEvidence,
} from "./status.js"

export interface PortableFlowgraphStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: ReadonlyArray<{ key: string; value: unknown }>
    next?: string
  }>
}

export interface PortableFlowgraphHarnessContext {
  readonly project: { readonly id: string; readonly canonical: string; readonly directory: string }
  readonly workflowRoot: string
  readonly store: unknown
  readonly intake: { submit(input: unknown): Promise<unknown> }
  readonly invocations: { get(session: string): unknown }
}

export interface PortableFlowgraphHarness {
  readonly capabilities: {
    readonly id: string
    readonly displayName: string
    readonly version?: string
    readonly agents: { readonly discovery: "native" | "configured" }
    readonly sessions: { readonly runScope: boolean; readonly adoptLegacyRuns: boolean }
    readonly results: { readonly mechanism: "native_tool" | "structured_output" | "mcp_tool" | "none"; readonly corrections: boolean }
    readonly permissions: { readonly survivesRestart: boolean; readonly approval: "native" | "host" | "none" }
    readonly security: {
      readonly nativePermissions: boolean
      readonly protectedPaths: "tool_hook" | "approval_hook" | "best_effort" | "none"
      readonly backgroundWork: "blocked" | "unobservable"
    }
    readonly usage: { readonly tokens: boolean; readonly cost: boolean }
    readonly audit: boolean
  }
  reserveSessionRef?(): string | undefined
  recoverSession?(input: {
    ref: string
    metadata: Record<string, string>
    parent?: string
    workspace?: string
  }): Promise<"created" | "missing" | "unknown">
  listAgents(): Promise<readonly unknown[]>
  resolveAgent(agentRef: string): Promise<unknown>
  createRunScope?(input: {
    ref?: string
    title?: string
    metadata: Record<string, string>
    workspace?: string
  }): Promise<{ ref: string }>
  createSession(input: {
    ref?: string
    agentRef: string
    title?: string
    metadata: Record<string, string>
    parent?: string
    workspace?: string
  }): Promise<{ ref: string }>
  submit(input: {
    session: string
    submission: string
    text: string
    metadata?: Record<string, string>
    workspace?: string
  }): Promise<void>
  inspect(session: string): Promise<unknown>
  pendingPermissions(session: string): Promise<unknown>
  cancel(session: string): Promise<boolean>
  completionInstruction?(input: { nodeID: string; allowedOutcomes: string[] }): string
  submissionState?(session: string, submission: string): Promise<"admitted" | "not_admitted" | "unknown">
  observeSessionChanges?(listener: (session: string) => void): () => void
  close?(): Promise<void> | void
}

interface PortableFlowgraphSummary {
  readonly runID: string
  readonly requestID?: string
  readonly workflowID?: string
  readonly status?: string
  readonly revision: number
  readonly runSessionID?: string | null
  readonly project?: { readonly directory: string; readonly canonical: string }
  readonly readOnly?: true
}

interface PortableFlowgraphService {
  listWorkflows(): Promise<{ workflows: readonly {
    id: string
    name?: string
    valid: boolean
    errors: readonly { path: string; message: string }[]
  }[] }>
  startRun(workflowID: string, objective: string, requestID: string): Promise<PortableFlowgraphSummary>
  getRun(runID: string): Promise<FlowgraphStatusDetail>
  getRunStep(runID: string, stepID: string): Promise<FlowgraphStepEvidence & { stepID?: string }>
  findRun(requestID: string): Promise<PortableFlowgraphSummary | undefined>
  cancelRun(runID: string, requestID: string, expectedRevision: number): Promise<unknown>
}

interface PortableRuntime {
  readonly service: PortableFlowgraphService
  readonly harness?: { close?(): Promise<void> | void }
  start(): Promise<void>
  recover(): Promise<void>
  shutdown(): Promise<void>
}

async function closeHarness(harness: { close?(): Promise<void> | void } | undefined): Promise<void> {
  if (harness && typeof harness.close === "function") {
    await Promise.resolve(harness.close.call(harness)).catch(() => undefined)
  }
}

interface PortableFlowgraphModule {
  createFlowgraphRuntime(input: unknown): Promise<PortableRuntime>
  FileSystemStoragePort: new (input: { directory: string }) => PortableFlowgraphStorage
}

export interface PortableFlowgraphOptions {
  readonly harness:
    | PortableFlowgraphHarness
    | ((context: PortableFlowgraphHarnessContext) => PortableFlowgraphHarness | Promise<PortableFlowgraphHarness>)
  readonly storage?: (input: {
    readonly canonicalDirectory: string
    readonly directory: string
    readonly projectKey: string
  }) => PortableFlowgraphStorage | Promise<PortableFlowgraphStorage>
  readonly stateRoot?: string
  readonly runtimeOptions?: {
    readonly pollIntervalMs?: number
    readonly recoveryGraceMs?: number
  }
  readonly loader?: () => Promise<PortableFlowgraphModule>
}

const PRE_ADMISSION_ERROR_NAMES = new Set([
  "InvalidWorkflowError",
  "WorkflowNotFoundError",
  "InvalidStateError",
  "TooManyRunsError",
  "IdempotencyConflictError",
  "StorageValueTooLargeError",
  "StorageKeyError",
  "WorkflowFileError",
])

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

function definitePreAdmission(error: unknown): boolean {
  const name = error instanceof Error ? error.name : typeof error === "object" && error !== null && "name" in error
    ? String(error.name) : ""
  return PRE_ADMISSION_ERROR_NAMES.has(name)
}

async function defaultFlowgraphLoader(): Promise<PortableFlowgraphModule> {
  const runtimeSpecifier = "@alvarolorentedev/opencode-flowgraph/runtime"
  const storageSpecifier = "@alvarolorentedev/opencode-flowgraph/storage"
  const runtime = await import(runtimeSpecifier) as {
    createFlowgraphRuntime?: unknown
  }
  const storage = await import(storageSpecifier) as {
    FileSystemStoragePort?: unknown
  }
  if (typeof runtime.createFlowgraphRuntime !== "function" || typeof storage.FileSystemStoragePort !== "function") {
    throw new Error("FlowGraph portable runtime exports are unavailable")
  }
  return {
    createFlowgraphRuntime: runtime.createFlowgraphRuntime as PortableFlowgraphModule["createFlowgraphRuntime"],
    FileSystemStoragePort: storage.FileSystemStoragePort as PortableFlowgraphModule["FileSystemStoragePort"],
  }
}

class PortableFlowgraphExecutor implements Executor {
  readonly mode = "workflow" as const
  private readonly runtimes = new Map<string, Promise<PortableRuntime>>()
  private readonly module: Promise<PortableFlowgraphModule>
  private readonly run: <T>(job: unknown, action: () => Promise<T>) => Promise<T> = (_job, action) => action()

  constructor(
    private readonly input: WorkflowProviderInput,
    private readonly options: PortableFlowgraphOptions,
  ) {
    this.module = (options.loader ?? defaultFlowgraphLoader)().catch((error: unknown) => {
      throw new Error(`FlowGraph portable runtime is unavailable: ${errorText(error)}`)
    })
    this.module.catch(() => undefined)
  }

  runInScope<T>(job: unknown, action: () => Promise<T>): Promise<T> {
    return this.run(job, action)
  }

  private async runtimeFor(directory: string): Promise<PortableRuntime> {
    const key = directory
    const existing = this.runtimes.get(key)
    if (existing) return existing
    const pending = (async () => {
      const module = await this.module
      const projectID = `tf_${stableHash(this.input.canonicalDirectory, 32)}`
      const storageDirectory = path.join(
        this.options.stateRoot ?? path.join(stateDirectory(), "flowgraph"),
        projectID,
        stableHash(directory, 32),
      )
      const storage = this.options.storage
        ? await this.options.storage({ canonicalDirectory: this.input.canonicalDirectory, directory, projectKey: projectID })
        : new module.FileSystemStoragePort({ directory: storageDirectory })
      let created: PortableFlowgraphHarness | undefined
      const runtime = await module.createFlowgraphRuntime({
        project: { id: projectID, canonical: this.input.canonicalDirectory, directory },
        harness: async (context: PortableFlowgraphHarnessContext) => {
          const harness = typeof this.options.harness === "function"
            ? await this.options.harness(context)
            : this.options.harness
          if (!harness || typeof harness !== "object") {
            throw new Error("The host did not provide a FlowGraph workflow harness adapter")
          }
          if (harness.capabilities?.results?.mechanism === "none") {
            throw new Error("A direct native harness adapter with results:none cannot run FlowGraph workflow nodes; provide a workflow-capable harness adapter")
          }
          created = harness
          return harness
        },
        storage,
        options: {
          ...(this.options.runtimeOptions?.pollIntervalMs === undefined ? {} : { pollIntervalMs: this.options.runtimeOptions.pollIntervalMs }),
          ...(this.options.runtimeOptions?.recoveryGraceMs === undefined ? {} : { recoveryGraceMs: this.options.runtimeOptions.recoveryGraceMs }),
          recoverOnStart: false,
        },
      })
      try {
        if (typeof runtime.service.findRun !== "function") {
          throw new Error("FlowGraph portable runtime does not support request-scoped findRun; upgrade to FlowGraph 3.1.0 or later")
        }
        await runtime.start()
        try {
          await runtime.recover()
        } catch (error) {
          this.input.logger.warn("FlowGraph portable runtime recovery was incomplete", { directory, error: errorText(error) })
        }
        return runtime
      } catch (error) {
        await runtime.shutdown().catch(() => undefined)
        await closeHarness(created)
        throw error
      }
    })()
    this.runtimes.set(key, pending)
    pending.catch(() => { if (this.runtimes.get(key) === pending) this.runtimes.delete(key) })
    return pending
  }

  private verifyRun(detail: FlowgraphStatusDetail, input: ExecutionInspectionInput): "verified" | "mismatch" | "unknown" {
    const run = detail.run
    if (!run.project) return "unknown"
    if (run.project.directory !== input.workspaceDirectory ||
        run.project.canonical !== this.input.canonicalDirectory) return "mismatch"
    if (input.nativeID && run.runID !== input.nativeID) return "mismatch"
    if (input.executionID && input.attempt !== undefined &&
        input.executionID !== executionIDFor(input.jobID, input.attempt)) return "mismatch"
    const identity = run.requestID && /^tf:([^:]+):(\d+)(?::|$)/u.exec(run.requestID)
    if (!run.requestID || !identity || identity[1] !== input.jobID ||
        (input.attempt !== undefined && Number(identity[2]) !== input.attempt)) return "mismatch"
    if (input.rootSessionID && run.runSessionID && input.rootSessionID !== run.runSessionID) return "mismatch"
    return "verified"
  }

  async preflight(name: string, directory?: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const location = directory ?? this.input.canonicalDirectory
    try {
      const runtime = await this.runtimeFor(location)
      const response = await runtime.service.listWorkflows()
      const workflow = response.workflows.find((item) => item.id === name || item.name === name)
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
      await input.verifyAdmission?.()
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(`Flowgraph pre-admission check failed: ${errorText(error)}`, { cause: error })
    }
    let runtime: PortableRuntime
    try {
      runtime = await this.runtimeFor(input.workspace.directory)
    } catch (error) {
      throw new PreAdmissionError(`Flowgraph is unavailable: ${errorText(error)}`, { cause: error })
    }

    let handle: ExecutionHandle | undefined
    try {
      const summary = await runtime.service.startRun(input.execution.name, input.prompt, input.requestID)
      handle = { runID: summary.runID, nativeID: summary.runID, runRevision: summary.revision }
      input.saveHandle?.(handle)
      const detail = await runtime.service.getRun(summary.runID).catch(() => undefined)
      if (detail) {
        if (detail.run.runID !== summary.runID || detail.run.workflowID !== input.execution.name ||
            (detail.run.requestID !== undefined && detail.run.requestID !== input.requestID)) {
          throw new Error("Flowgraph returned a run for a different workflow or request")
        }
        if (detail.run.project && (detail.run.project.directory !== input.workspace.directory ||
            detail.run.project.canonical !== this.input.canonicalDirectory)) {
          throw new Error("Flowgraph created the run outside the Taskfeed worktree")
        }
        return {
          ...handle,
          ...(detail.run.revision === undefined ? {} : { runRevision: detail.run.revision }),
          ...(detail.run.runSessionID ? { rootSessionID: detail.run.runSessionID } : {}),
        }
      }
      return handle
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      if (!handle && error instanceof Error && error.name === "ProjectBusyError") {
        throw new PreAdmissionError(`Flowgraph rejected the run before admission: ${errorText(error)}`, { cause: error, transient: true })
      }
      if (!handle && definitePreAdmission(error)) {
        throw new PreAdmissionError(`Flowgraph rejected the run before admission: ${errorText(error)}`, { cause: error })
      }
      throw new ExecutionAdmissionError(
        handle ? errorText(error) : `Flowgraph start response is uncertain: ${errorText(error)}`,
        handle,
        { cause: error },
      )
    }
  }

  async inspect(input: ExecutionInspectionInput): Promise<ExecutionObservation> {
    const blocked = (code: string, message: string): ExecutionObservation =>
      ({ state: "blocked", ...(input.runID ? { runID: input.runID } : {}), error: { code, message } })
    if (!input.runID || !input.workspaceDirectory) return blocked("run_missing", "The recorded Flowgraph run or worktree is missing")
    let runtime: PortableRuntime
    try { runtime = await this.runtimeFor(input.workspaceDirectory) }
    catch (error) { return blocked("flowgraph_unavailable", errorText(error)) }
    let detail: FlowgraphStatusDetail
    try { detail = await runtime.service.getRun(input.runID) }
    catch (error) {
      const missing = error instanceof Error && (/not found|WorkflowNotFound|RunNotFound/iu.test(error.message) || error.name === "WorkflowNotFoundError" || error.name === "RunNotFoundError")
      return blocked(missing ? "run_missing" : "flowgraph_unavailable", errorText(error))
    }
    const identity = this.verifyRun(detail, input)
    if (identity !== "verified") {
      return blocked(identity === "mismatch" ? "workspace_isolation_failed" : "workspace_unverified",
        "The Flowgraph run and worktree ownership could not be verified")
    }
    const evidenceID = flowgraphEvidenceStepID(detail)
    let evidence: (FlowgraphStepEvidence & { stepID?: string }) | undefined
    if (evidenceID) {
      try { evidence = await runtime.service.getRunStep(input.runID, evidenceID) }
      catch (error) {
        this.input.logger.debug("Flowgraph step evidence unavailable", { runID: input.runID, stepID: evidenceID, error: errorText(error) })
      }
    }
    return flowgraphObservation(detail, evidence)
  }

  async cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean; observation?: ExecutionObservation }> {
    if (!input.runID) return { confirmed: true }
    if (!input.workspaceDirectory) return { confirmed: false }
    try {
      const runtime = await this.runtimeFor(input.workspaceDirectory)
      let cancelled = false
      for (let attempt = 0; attempt < 3 && !cancelled; attempt++) {
        const detail = await runtime.service.getRun(input.runID)
        if (this.verifyRun(detail, input) !== "verified") return { confirmed: false }
        if (flowgraphRunInactive(detail)) return { confirmed: true }
        if (["completed", "failed", "cancelled"].includes(detail.run.status)) return { confirmed: false }
        try {
          await runtime.service.cancelRun(
            input.runID,
            `tf:${input.jobID}:0:cancel:${stableHash(`${detail.run.revision ?? 0}`, 24)}`,
            detail.run.revision ?? 0,
          )
          cancelled = true
        } catch (error) {
          if (attempt === 2 || !/revision|conflict|stale/iu.test(errorText(error))) return { confirmed: false }
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      if (!cancelled) return { confirmed: false }
      const after = await runtime.service.getRun(input.runID)
      return {
        confirmed: flowgraphRunInactive(after) &&
          this.verifyRun(after, { ...input, workspaceDirectory: input.workspaceDirectory }) === "verified",
      }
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
    const persisted = input.hadHandle ?? Boolean(input.handle?.runID || input.handle?.nativeID || input.handle?.sessionID)
    const directory = input.workspace.directory
    const context = `request ${input.requestID} (job ${input.jobID}, attempt ${input.attempt}) in ${directory}`
    let runtime: PortableRuntime
    try { runtime = await this.runtimeFor(directory) }
    catch (error) {
      return { kind: "unknown", message: `Flowgraph is unavailable for ${context}: ${errorText(error)}. Taskfeed keeps the execution reservation and re-observes.` }
    }
    let found: Awaited<ReturnType<PortableFlowgraphService["findRun"]>>
    try { found = await runtime.service.findRun(input.requestID) }
    catch (error) {
      return { kind: "unknown", message: `Flowgraph could not look up ${context}: ${errorText(error)}. Taskfeed keeps the execution reservation and re-observes instead of launching a second execution.` }
    }
    if (!found) {
      if (persisted) {
        return { kind: "unknown", message: `Flowgraph reported no run for ${context} after a run handle was observed. Taskfeed keeps the execution reservation and re-observes.` }
      }
      return { kind: "not_admitted", message: `Flowgraph confirmed that request ${input.requestID} was not admitted in this workspace. Taskfeed will retire the stale attempt and retry through the normal authorized path.` }
    }
    const summary = found
    if (summary.requestID !== undefined && summary.requestID !== input.requestID) {
      return { kind: "unknown", message: `Flowgraph returned a different request for ${context}. Taskfeed keeps the execution reservation and re-observes.` }
    }
    if (input.workflowID !== undefined && summary.workflowID !== undefined && summary.workflowID !== input.workflowID) {
      return { kind: "unknown", message: `Flowgraph returned a different workflow run for ${context}. Taskfeed keeps the execution reservation and re-observes.` }
    }
    if (summary.readOnly) {
      return { kind: "unknown", message: `The Flowgraph run for ${context} belongs to another harness and cannot be adopted by this host.` }
    }
    let detail: FlowgraphStatusDetail
    try { detail = await runtime.service.getRun(summary.runID) }
    catch (error) {
      return { kind: "unknown", message: `Flowgraph could not verify its run for ${context}: ${errorText(error)}. Taskfeed keeps the execution reservation and re-observes.` }
    }
    if (detail.run.requestID !== input.requestID ||
        (input.workflowID !== undefined && detail.run.workflowID !== input.workflowID) ||
        this.verifyRun(detail, {
          jobID: input.jobID, attempt: input.attempt, workspaceDirectory: directory,
          ...(input.executionID ? { executionID: input.executionID } : {}),
        }) !== "verified") {
      return { kind: "unknown", message: `The Flowgraph run for ${context} does not match the recorded request and worktree identity. Taskfeed keeps the execution reservation and re-observes.` }
    }
    return {
      kind: "found",
      handle: {
        runID: detail.run.runID,
        nativeID: detail.run.runID,
        ...(detail.run.revision === undefined ? {} : { runRevision: detail.run.revision }),
        ...(detail.run.runSessionID ? { rootSessionID: detail.run.runSessionID } : {}),
      },
    }
  }

  async assessOrphan(input: ExecutionInspectionInput & { requestID: string; promptMessageID?: string }): Promise<OrphanAssessment> {
    const directory = input.workspaceDirectory
    if (!directory) return { kind: "refused_unavailable", message: "The recorded worktree is missing, so Flowgraph inspection cannot prove inactivity." }
    const context = `request ${input.requestID} (job ${input.jobID}, attempt ${input.attempt}) in ${directory}`
    let runtime: PortableRuntime
    try { runtime = await this.runtimeFor(directory) }
    catch (error) { return { kind: "refused_unavailable", message: `Flowgraph is unavailable for ${context}: ${errorText(error)}` } }
    let found: Awaited<ReturnType<PortableFlowgraphService["findRun"]>>
    try { found = await runtime.service.findRun(input.requestID) }
    catch (error) { return { kind: "refused_unavailable", message: `Flowgraph could not inspect ${context}: ${errorText(error)}` } }
    if (found) {
      if (found.project && (found.project.directory !== directory ||
          found.project.canonical !== this.input.canonicalDirectory)) {
        return { kind: "refused_unavailable", message: `A Flowgraph run for ${context} belongs to a different worktree, so ownership cannot be verified.` }
      }
      return {
        kind: "refused_active",
        message: `A Flowgraph run ${found.runID} is recorded for ${context}; let Taskfeed reconcile it instead of retiring the attempt.`,
        evidence: `run ${found.runID} status ${found.status ?? "unknown"}`,
      }
    }
    return {
      kind: "attestation_required",
      message: `Flowgraph's request lookup found no run for ${context}. Native session inventory is unavailable to the shared adapter, so explicit operator attestation is required.`,
      evidence: `findRun(${input.requestID}) not_found in ${directory}`,
    }
  }

  async shutdown(): Promise<void> {
    const runtimes = [...this.runtimes.values()]
    this.runtimes.clear()
    await Promise.allSettled(runtimes.map(async (pending) => {
      const runtime = await pending
      try {
        await runtime.shutdown()
      } finally {
        await closeHarness(runtime.harness)
      }
    }))
  }
}

/**
 * Host-supplied portable FlowGraph workflow provider. FlowGraph is imported
 * lazily only when the workflow executor is used; direct agent execution never
 * loads this module or starts the workflow engine.
 */
export function portableFlowgraphWorkflowFactory(options: PortableFlowgraphOptions): WorkflowProviderFactory {
  return (input): WorkflowProvider => {
    const executor = new PortableFlowgraphExecutor(input, options)
    return {
      executor,
      run: (job, action) => executor.runInScope(job, action),
      start: () => undefined,
      stop: async () => await executor.shutdown(),
    }
  }
}

export const portableWorkflowFactory = portableFlowgraphWorkflowFactory
