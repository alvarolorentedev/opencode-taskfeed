import {
  ExecutionAdmissionError,
  PreAdmissionError,
  type ExecutionHandle,
  type ExecutionInspectionInput,
  type ExecutionRecovery,
  type Executor,
  type OrphanAssessment,
} from "../../core/ports.js"
import type { ExecutionObservation, ExecutionMode, ExecutionTask, Workspace } from "../../core/types.js"

/** Shared FlowGraph native harness contract version supported by Taskfeed. */
export const SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION = 1

export interface HarnessAgentDescriptor {
  readonly id: string
  readonly name?: string
  readonly selectable?: boolean
  readonly hidden?: boolean
  readonly mode?: string
  readonly reason?: { readonly code?: string; readonly message: string }
}

export type HarnessExecutionState =
  | "starting"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "unknown"

export interface HarnessExecutionSnapshot {
  readonly sessionRef: string
  readonly state: HarnessExecutionState
  readonly finishedAt?: number
  readonly summary?: string
  readonly error?: { readonly message: string; readonly type?: string; readonly retryAfterMs?: number }
  readonly backgroundWork?:
    | { readonly state: "none" }
    | { readonly state: "pending"; readonly count: number; readonly cleanupConfirmed: boolean }
    | { readonly state: "unknown" }
}

export type HarnessPendingPermissions =
  | { readonly state: "none" }
  | { readonly state: "pending"; readonly items: readonly {
      readonly requestID: string
      readonly action: string
      readonly resources: readonly string[]
      readonly message?: string
    }[] }
  | { readonly state: "unknown" }

export type HarnessSubmissionState = "admitted" | "not_admitted" | "unknown"
export type HarnessSessionRecoveryState = "created" | "missing" | "unknown"

/**
 * Structural subset of the FlowGraph direct `NativeHarnessAdapter` contract.
 * Taskfeed only uses public native session operations; workflow state stays in
 * FlowGraph. Keeping the contract structural lets the package stay optional.
 */
export interface NativeHarnessAdapter {
  readonly capabilities: {
    readonly id: string
    readonly displayName?: string
    readonly version?: string
    readonly results?: { readonly mechanism: string; readonly corrections?: boolean }
    readonly sessions?: { readonly runScope: boolean; readonly adoptLegacyRuns: boolean }
    readonly [key: string]: unknown
  }
  reserveSessionRef?(): string | undefined
  recoverSession(input: {
    ref: string
    metadata: Record<string, string>
    parent?: string
    workspace?: string
  }): Promise<HarnessSessionRecoveryState>
  listAgents(): Promise<readonly HarnessAgentDescriptor[]>
  resolveAgent(agentRef: string): Promise<HarnessAgentDescriptor | undefined>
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
  inspect(session: string): Promise<HarnessExecutionSnapshot>
  pendingPermissions(session: string): Promise<HarnessPendingPermissions>
  cancel(session: string): Promise<boolean>
  submissionState(session: string, submission: string): Promise<HarnessSubmissionState>
  observeSessionChanges?(listener: (session: string) => void): () => void
}

export function isNativeHarnessAdapter(value: unknown): value is NativeHarnessAdapter {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.capabilities === "object" && candidate.capabilities !== null &&
    typeof (candidate.capabilities as { id?: unknown }).id === "string" &&
    typeof candidate.listAgents === "function" &&
    typeof candidate.resolveAgent === "function" &&
    typeof candidate.createSession === "function" &&
    typeof candidate.submit === "function" &&
    typeof candidate.inspect === "function" &&
    typeof candidate.pendingPermissions === "function" &&
    typeof candidate.cancel === "function" &&
    typeof candidate.submissionState === "function" &&
    typeof candidate.recoverSession === "function"
}

export interface CloseableHarnessAdapter extends NativeHarnessAdapter {
  close?(): Promise<void> | void
}

export type NativeHarnessAdapterFactory = (
  directory: string,
) => CloseableHarnessAdapter | Promise<CloseableHarnessAdapter>

export type NativeHarnessSource = CloseableHarnessAdapter | NativeHarnessAdapterFactory

const META = {
  managed: "taskfeed.managed",
  jobID: "taskfeed.jobID",
  attempt: "taskfeed.attempt",
  executionID: "taskfeed.executionID",
  kind: "taskfeed.kind",
} as const

function sessionMetadata(input: {
  jobID: string
  attempt: number
  executionID?: string
  kind?: string
}): Record<string, string> {
  return {
    [META.managed]: "true",
    [META.jobID]: input.jobID,
    [META.attempt]: String(input.attempt),
    ...(input.executionID ? { [META.executionID]: input.executionID } : {}),
    [META.kind]: input.kind ?? "primary",
  }
}

function ownershipMetadata(input: { jobID: string; objective?: string }): Record<string, string> {
  return {
    [META.managed]: "true",
    [META.jobID]: input.jobID,
    ...(input.objective === "conflict" ? { [META.kind]: "conflict" } : {}),
  }
}

function submissionMetadata(input: {
  jobID: string
  attempt: number
  executionID?: string
  kind: string
}): Record<string, string> {
  return {
    [META.jobID]: input.jobID,
    [META.attempt]: String(input.attempt),
    ...(input.executionID ? { [META.executionID]: input.executionID } : {}),
    [META.kind]: input.kind,
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

function agentProblem(agent: HarnessAgentDescriptor | undefined): string | undefined {
  if (!agent) return "is not available at this location"
  if (agent.selectable === false) return agent.reason?.message ?? "is not selectable"
  if (agent.hidden) return "is hidden"
  if (agent.mode === "subagent") return "is a subagent and cannot be selected directly"
  return undefined
}

function backgroundSettled(
  snapshot: HarnessExecutionSnapshot,
  adapter: NativeHarnessAdapter,
  recorded: readonly string[] | undefined,
): { ok: true } | { ok: false; message: string } {
  if (recorded && recorded.length > 0) {
    return { ok: false, message: `Native background work (${recorded.length}) recorded by the host has not confirmed cleanup` }
  }
  const work = snapshot.backgroundWork
  if (!work || work.state === "none") return { ok: true }
  if (work.state === "pending" && work.cleanupConfirmed) return { ok: true }
  if (work.state === "pending") {
    return { ok: false, message: `Native background work (${work.count}) has not confirmed cleanup` }
  }
  const background = (adapter.capabilities.security as { backgroundWork?: unknown } | undefined)?.backgroundWork
  if (background === "unobservable") return { ok: true }
  return { ok: false, message: "Native background work state is unknown" }
}

export interface NativeStartInput {
  jobID: string
  task: ExecutionTask
  workspace: Workspace
  execution: ExecutionMode
  prompt: string
  attempt: number
  requestID: string
  executionID?: string
  kind?: "primary" | "conflict"
  saveHandle?: (handle: ExecutionHandle) => void
  verifyAdmission?: () => Promise<void>
}

export interface NativeContinueInput {
  jobID: string
  task: ExecutionTask
  workspace: Workspace
  sessionID?: string
  runID?: string
  prompt: string
  requestID: string
  attempt: number
  executionID?: string
  verifyAdmission?: () => Promise<void>
}

export interface NativeAgentExecutor extends Executor {
  readonly mode: "agent"
  preflight(name: string, directory?: string): Promise<{ ok: true } | { ok: false; message: string }>
  start(input: NativeStartInput): Promise<ExecutionHandle>
  continue(input: NativeContinueInput): Promise<ExecutionHandle>
  close?(): Promise<void>
}

/**
 * Direct single-agent executor over the host-provided shared native harness
 * adapter. It never instantiates a workflow engine.
 */
export class HarnessExecutor implements NativeAgentExecutor {
  readonly mode = "agent" as const
  private readonly adapters = new Map<string, Promise<NativeHarnessAdapter>>()

  constructor(
    private readonly source: NativeHarnessSource,
    private readonly idleBackground?: (sessionID: string) => readonly string[] | undefined,
  ) {}

  private hasIdleBackground(sessionID: string): boolean {
    const background = this.idleBackground?.(sessionID)
    return Boolean(background && background.length > 0)
  }

  private async adapter(directory?: string): Promise<NativeHarnessAdapter> {
    const source = this.source
    if (typeof source !== "function") return source
    if (!directory) throw new Error("A workspace directory is required to create the host native harness adapter")
    const cached = this.adapters.get(directory)
    if (cached) return await cached
    const pending = Promise.resolve().then(() => source(directory))
    this.adapters.set(directory, pending)
    try { return await pending }
    catch (error) {
      if (this.adapters.get(directory) === pending) this.adapters.delete(directory)
      throw error
    }
  }

  async close(): Promise<void> {
    const adapters = new Set<CloseableHarnessAdapter>()
    if (typeof this.source !== "function") adapters.add(this.source)
    for (const pending of this.adapters.values()) {
      try { adapters.add(await pending) } catch { /* failed factories have nothing to close */ }
    }
    this.adapters.clear()
    for (const adapter of adapters) {
      if (typeof adapter.close === "function") await Promise.resolve(adapter.close.call(adapter)).catch(() => undefined)
    }
  }

  private async resolvedAgent(adapter: NativeHarnessAdapter, name: string): Promise<HarnessAgentDescriptor | undefined> {
    return await adapter.resolveAgent(name) ?? (await adapter.listAgents()).find((item) => item.id === name || item.name === name)
  }

  async preflight(name: string, directory?: string): Promise<{ ok: true } | { ok: false; message: string }> {
    let adapter: NativeHarnessAdapter
    try {
      adapter = await this.adapter(directory)
    } catch (error) {
      return { ok: false, message: `Host agent capabilities are unavailable: ${errorText(error)}` }
    }
    try {
      const agent = await this.resolvedAgent(adapter, name)
      const problem = agentProblem(agent)
      if (problem) {
        return { ok: false, message: agent ? `The configured agent "${name}" ${problem}` : `The configured agent "${name}" ${problem}` }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, message: `Host agent capabilities are unavailable: ${errorText(error)}` }
    }
  }

  async start(input: NativeStartInput): Promise<ExecutionHandle> {
    if (!input.prompt.trim()) throw new PreAdmissionError("native execution prompt is empty")
    try {
      await input.verifyAdmission?.()
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    let adapter: NativeHarnessAdapter
    try { adapter = await this.adapter(input.workspace.directory) }
    catch (error) { throw new PreAdmissionError(`Host native harness adapter is unavailable: ${errorText(error)}`, { cause: error }) }

    try {
      const agent = await this.resolvedAgent(adapter, input.execution.name)
      const problem = agentProblem(agent)
      if (problem) throw new Error(`The configured agent "${input.execution.name}" ${problem}`)
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    let session: { ref: string }
    try {
      const ref = adapter.reserveSessionRef?.()
      session = await adapter.createSession({
        ...(ref === undefined ? {} : { ref }),
        agentRef: input.execution.name,
        title: `Taskfeed #${input.task.number} ${input.task.title}`.slice(0, 200),
        metadata: sessionMetadata({
          jobID: input.jobID,
          attempt: input.attempt,
          ...(input.executionID ? { executionID: input.executionID } : {}),
          kind: input.kind ?? "primary",
        }),
        workspace: input.workspace.directory,
      })
      if (!session.ref) throw new Error("The host native adapter did not return a session reference")
      if (ref !== undefined && session.ref !== ref) throw new Error("The host native adapter changed the reserved session identity")
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    const handle: ExecutionHandle = {
      sessionID: session.ref,
      nativeID: session.ref,
      promptMessageID: input.requestID,
    }
    input.saveHandle?.(handle)
    const kind = input.kind ?? "primary"
    try {
      await adapter.submit({
        session: session.ref,
        submission: input.requestID,
        text: input.prompt,
        metadata: submissionMetadata({
          jobID: input.jobID,
          attempt: input.attempt,
          ...(input.executionID ? { executionID: input.executionID } : {}),
          kind,
        }),
        workspace: input.workspace.directory,
      })
      return handle
    } catch (error) {
      const state = await adapter.submissionState(session.ref, input.requestID).catch(() => "unknown" as const)
      if (state === "admitted") return handle
      if (state === "not_admitted") {
        throw new PreAdmissionError(`Native harness did not admit the request: ${errorText(error)}`, { cause: error })
      }
      throw new ExecutionAdmissionError(errorText(error), handle, { cause: error })
    }
  }

  async continue(input: NativeContinueInput): Promise<ExecutionHandle> {
    if (!input.sessionID) throw new PreAdmissionError("native continuation requires an existing session")
    if (!input.prompt.trim()) throw new PreAdmissionError("native continuation prompt is empty")
    const sessionID = input.sessionID
    let adapter: NativeHarnessAdapter
    try { adapter = await this.adapter(input.workspace.directory) }
    catch (error) { throw new PreAdmissionError(`Host native harness adapter is unavailable: ${errorText(error)}`, { cause: error }) }
    try {
      const state = await adapter.recoverSession({
        ref: sessionID,
        metadata: ownershipMetadata({ jobID: input.jobID }),
        workspace: input.workspace.directory,
      })
      if (state !== "created") throw new Error("The native session no longer matches the assigned worktree and job")
    } catch (error) {
      throw new PreAdmissionError(`Native session verification failed: ${errorText(error)}`, { cause: error })
    }
    try {
      await input.verifyAdmission?.()
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    const handle: ExecutionHandle = { sessionID, nativeID: sessionID, promptMessageID: input.requestID }
    try {
      await adapter.submit({
        session: sessionID,
        submission: input.requestID,
        text: input.prompt,
        metadata: submissionMetadata({
          jobID: input.jobID,
          attempt: input.attempt,
          ...(input.executionID ? { executionID: input.executionID } : {}),
          kind: "rework",
        }),
        workspace: input.workspace.directory,
      })
      return handle
    } catch (error) {
      const submitted = await adapter.submissionState(sessionID, input.requestID).catch(() => "unknown" as const)
      if (submitted === "admitted") return handle
      if (submitted === "not_admitted") {
        throw new PreAdmissionError(`Native harness did not admit the continuation: ${errorText(error)}`, { cause: error })
      }
      throw new ExecutionAdmissionError(errorText(error), handle, { cause: error })
    }
  }

  async inspect(input: ExecutionInspectionInput & { promptMessageID?: string }): Promise<ExecutionObservation> {
    const sessionID = input.sessionID
    if (!sessionID) {
      return { state: "blocked", error: { code: "session_missing", message: "Native session reference is missing" } }
    }
    let adapter: NativeHarnessAdapter
    try { adapter = await this.adapter(input.workspaceDirectory) }
    catch (error) {
      return {
        state: "blocked", sessionID,
        error: { code: "workspace_isolation_failed", message: `Native session workspace could not be verified: ${errorText(error)}` },
      }
    }
    let ownership: HarnessSessionRecoveryState
    try {
      ownership = await adapter.recoverSession({
        ref: sessionID,
        metadata: ownershipMetadata({ jobID: input.jobID }),
        ...(input.workspaceDirectory ? { workspace: input.workspaceDirectory } : {}),
      })
    } catch (error) {
      return {
        state: "blocked", sessionID,
        error: { code: "session_unavailable", message: `Native session could not be inspected: ${errorText(error)}` },
      }
    }
    if (ownership === "missing") {
      return {
        state: "blocked", sessionID,
        error: { code: "session_missing", message: "Native session no longer exists" },
      }
    }
    if (ownership !== "created") {
      return {
        state: "blocked", sessionID,
        error: { code: "workspace_isolation_failed", message: "Native session identity or worktree could not be verified" },
      }
    }

    let permissions: HarnessPendingPermissions
    try { permissions = await adapter.pendingPermissions(sessionID) }
    catch (error) {
      return {
        state: "waiting", sessionID,
        error: { code: "permission_unknown", message: `Native permission state could not be confirmed: ${errorText(error)}` },
      }
    }
    if (permissions.state === "pending") {
      const first = permissions.items[0]
      return {
        state: "waiting", sessionID,
        ...(first ? { pendingPermission: {
          requestID: first.requestID, action: first.action, resources: first.resources,
        } } : {}),
        error: {
          code: "permission_pending",
          message: first ? `Native permission is waiting: ${first.action}` : "Native permission is waiting",
        },
      }
    }
    if (permissions.state === "unknown") {
      return {
        state: "waiting", sessionID,
        error: { code: "permission_unknown", message: "Native permission state cannot be proven; waiting without approval" },
      }
    }
    let snapshot: HarnessExecutionSnapshot
    try { snapshot = await adapter.inspect(sessionID) }
    catch (error) {
      return {
        state: "blocked", sessionID,
        error: { code: "session_unavailable", message: `Native session could not be inspected: ${errorText(error)}` },
      }
    }
    if (snapshot.sessionRef !== sessionID) {
      return { state: "blocked", sessionID, error: { code: "workspace_isolation_failed", message: "Native session identity mismatched" } }
    }

    let admitted: boolean | undefined
    if (input.promptMessageID) {
      const state = await adapter.submissionState(sessionID, input.promptMessageID).catch(() => "unknown" as const)
      if (state === "admitted") admitted = true
      else if (state === "not_admitted") admitted = false
    }
    const ref = { sessionID, ...(admitted === undefined ? {} : { admitted }) }
    if (snapshot.state === "starting" || snapshot.state === "running") return { state: "running", ...ref }
    const terminal = ["succeeded", "failed", "interrupted", "cancelled"].includes(snapshot.state)
    if (terminal && admitted !== true) {
      return {
        state: "waiting", ...ref,
        error: { code: "submission_unknown", message: "The exact native submission has not been confirmed as admitted" },
      }
    }
    if (snapshot.state === "unknown") {
      return {
        state: "blocked", ...ref,
        error: { code: "outcome_unknown", message: "Native session outcome cannot be proven" },
      }
    }
    const cleanup = backgroundSettled(snapshot, adapter, this.idleBackground?.(sessionID))
    if (!cleanup.ok) {
      return { state: "blocked", ...ref, error: { code: "native_cleanup_unconfirmed", message: cleanup.message } }
    }
    if (snapshot.state === "succeeded") {
      return {
        state: "completed", ...ref, inactive: true,
        summary: snapshot.summary?.trim() ? snapshot.summary.slice(0, 8_000) : "The configured agent completed without a textual summary.",
      }
    }
    if (snapshot.state === "failed" || snapshot.state === "interrupted") {
      return {
        state: "failed", ...ref, inactive: true,
        ...(snapshot.summary ? { summary: snapshot.summary.slice(0, 8_000) } : {}),
        error: {
          code: snapshot.state === "interrupted" ? "interrupted" : snapshot.error?.type ?? "agent_failed",
          message: snapshot.error?.message ?? (snapshot.state === "interrupted" ? "Native session was interrupted" : "Native session failed"),
        },
      }
    }
    return {
      state: "cancelled", ...ref, inactive: true,
      ...(snapshot.summary ? { summary: snapshot.summary.slice(0, 8_000) } : {}),
    }
  }

  async cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean }> {
    const sessionID = input.sessionID
    if (!sessionID) return { confirmed: false }
    let adapter: NativeHarnessAdapter
    try { adapter = await this.adapter(input.workspaceDirectory) } catch { return { confirmed: false } }
    try {
      const ownership = await adapter.recoverSession({
        ref: sessionID,
        metadata: ownershipMetadata({ jobID: input.jobID }),
        ...(input.workspaceDirectory ? { workspace: input.workspaceDirectory } : {}),
      })
      if (ownership !== "created") return { confirmed: false }
      const accepted = await adapter.cancel(sessionID)
      if (!accepted) return { confirmed: false }
      const permissions = await adapter.pendingPermissions(sessionID)
      if (permissions.state !== "none") return { confirmed: false }
      const snapshot = await adapter.inspect(sessionID)
      const stopped = snapshot.sessionRef === sessionID &&
        ["succeeded", "failed", "interrupted", "cancelled"].includes(snapshot.state) &&
        !this.hasIdleBackground(sessionID) &&
        backgroundSettled(snapshot, adapter, this.idleBackground?.(sessionID)).ok
      return { confirmed: stopped }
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
    const sessionID = input.handle?.sessionID ?? input.handle?.nativeID
    if (!sessionID) {
      return {
        kind: "unknown",
        message: `No native session handle is available to look up request ${input.requestID} (job ${input.jobID}, attempt ${input.attempt}) in ${input.workspace.directory}; Taskfeed keeps the execution reservation and re-observes.`,
      }
    }
    let adapter: NativeHarnessAdapter
    try { adapter = await this.adapter(input.workspace.directory) }
    catch (error) { return { kind: "unknown", message: `Host native harness adapter is unavailable: ${errorText(error)}` } }
    try {
      const recovery = await adapter.recoverSession({
        ref: sessionID,
        metadata: ownershipMetadata({ jobID: input.jobID, ...(input.objective ? { objective: input.objective } : {}) }),
        workspace: input.workspace.directory,
      })
      if (recovery !== "created") {
        return { kind: "unknown", message: "The persisted native session could not be verified in the assigned worktree" }
      }
      const admission = await adapter.submissionState(sessionID, input.requestID).catch(() => "unknown" as const)
      if (admission !== "admitted") {
        return { kind: "unknown", message: "The exact admitted request was not found in the persisted native session" }
      }
      return { kind: "found", handle: { sessionID, nativeID: sessionID, promptMessageID: input.requestID } }
    } catch (error) {
      return { kind: "unknown", message: `The persisted native session could not be inspected: ${errorText(error)}` }
    }
  }

  async assessOrphan(input: ExecutionInspectionInput & { requestID: string; promptMessageID?: string }): Promise<OrphanAssessment> {
    const directory = input.workspaceDirectory
    const sessionID = input.sessionID
    if (!directory) return { kind: "refused_unavailable", message: "The recorded worktree is missing, so provider inspection cannot prove inactivity." }
    if (!sessionID) {
      return {
        kind: "attestation_required",
        message: "No exact native session handle was recorded and the shared adapter exposes no job-session inventory; explicit operator attestation is required.",
        evidence: `request ${input.requestID} has no recorded session handle`,
      }
    }
    let adapter: NativeHarnessAdapter
    try { adapter = await this.adapter(directory) }
    catch (error) { return { kind: "refused_unavailable", message: `Host native harness adapter is unavailable: ${errorText(error)}` } }
    let state: HarnessSessionRecoveryState
    try {
      state = await adapter.recoverSession({
        ref: sessionID,
        metadata: ownershipMetadata({ jobID: input.jobID }),
        workspace: directory,
      })
    } catch (error) {
      return { kind: "refused_unavailable", message: `Native session inventory could not be inspected: ${errorText(error)}` }
    }
    if (state === "unknown") {
      return { kind: "refused_unavailable", message: `Native session ${sessionID} ownership could not be verified.` }
    }
    if (state === "missing") {
      return {
        kind: "attestation_required",
        message: `Native session ${sessionID} was not found, but the shared adapter exposes no job-session inventory to rule out another active execution. Explicit operator attestation is required.`,
        evidence: `recoverSession(${sessionID}) missing in ${directory}`,
      }
    }
    let permissions: HarnessPendingPermissions
    try { permissions = await adapter.pendingPermissions(sessionID) }
    catch (error) {
      return { kind: "refused_unavailable", message: `Native permissions for ${sessionID} could not be inspected: ${errorText(error)}` }
    }
    if (permissions.state === "pending") {
      return {
        kind: "refused_active",
        message: `Native session ${sessionID} is waiting for permission. Stop it before orphan recovery.`,
        evidence: `session ${sessionID} waiting for ${permissions.items[0]?.action ?? "approval"} in ${directory}`,
      }
    }
    if (permissions.state === "unknown") {
      return { kind: "refused_unavailable", message: `Native permissions for ${sessionID} could not be proven absent.` }
    }
    if (this.hasIdleBackground(sessionID)) {
      return {
        kind: "refused_active",
        message: `Native session ${sessionID} still has idle background work. Wait for it to settle before orphan recovery.`,
        evidence: `session ${sessionID} idle background work recorded in ${directory}`,
      }
    }
    let snapshot: HarnessExecutionSnapshot
    try { snapshot = await adapter.inspect(sessionID) }
    catch (error) {
      return { kind: "refused_unavailable", message: `Native session ${sessionID} could not be inspected: ${errorText(error)}` }
    }
    if (snapshot.sessionRef !== sessionID) {
      return { kind: "refused_unavailable", message: `Native session ${sessionID} returned a different session identity.` }
    }
    if (snapshot.backgroundWork?.state === "pending" && !snapshot.backgroundWork.cleanupConfirmed) {
      return {
        kind: "refused_active",
        message: `Native session ${sessionID} has unconfirmed background work.`,
        evidence: `session ${sessionID} active in ${directory}`,
      }
    }
    if (snapshot.backgroundWork?.state === "unknown" &&
        (adapter.capabilities.security as { backgroundWork?: unknown } | undefined)?.backgroundWork !== "unobservable") {
      return { kind: "refused_unavailable", message: `Native background work for ${sessionID} could not be inspected.` }
    }
    if (snapshot.state === "starting" || snapshot.state === "running") {
      return {
        kind: "refused_active",
        message: `Native session ${sessionID} may still be active. Stop it before orphan recovery.`,
        evidence: `session ${sessionID} state ${snapshot.state} in ${directory}`,
      }
    }
    if (["succeeded", "failed", "interrupted", "cancelled"].includes(snapshot.state)) {
      return {
        kind: "refused_active",
        message: `Native session ${sessionID} is present with a settled outcome; let Taskfeed reconcile it instead of retiring it.`,
        evidence: `session ${sessionID} state ${snapshot.state}`,
      }
    }
    return {
      kind: "attestation_required",
      message: `Native session ${sessionID} remains stored with an unknown state; explicit operator attestation is required.`,
      evidence: `session ${sessionID} state ${snapshot.state} in ${directory}`,
    }
  }
}

/** Explicit single-adapter executor used by hosts that already constructed a shared native adapter. */
export class AdapterNativeExecutor extends HarnessExecutor {
  constructor(
    adapter: NativeHarnessAdapter,
    idleBackground?: (sessionID: string) => readonly string[] | undefined,
  ) {
    super(adapter, idleBackground)
  }
}
