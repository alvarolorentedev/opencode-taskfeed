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
import type { NativeBridge, NativeMessage, NativeSession } from "./bridge.js"

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type TaskfeedMetadata = { jobID?: string; attempt?: number; executionID?: string }

function metadataMatchesExecution(metadata: TaskfeedMetadata | undefined, executionID: string | undefined): boolean {
  return !executionID || !metadata || metadata.executionID === undefined || metadata.executionID === executionID
}

export class NativeExecutor implements Executor {
  readonly mode = "agent" as const

  constructor(
    private readonly bridge: NativeBridge,
  ) {}

  async start(input: {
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
  }): Promise<ExecutionHandle> {
    if (!input.prompt.trim()) throw new PreAdmissionError("native execution prompt is empty")
    try {
      await input.verifyAdmission?.()
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    let session: NativeSession
    try {
      session = await this.bridge.createSession({
        jobID: input.jobID,
        title: `Taskfeed #${input.task.number} ${input.task.title}`.slice(0, 200),
        directory: input.workspace.directory,
        agent: input.execution.name,
        attempt: input.attempt,
        ...(input.executionID ? { executionID: input.executionID } : {}),
      })
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    const handle: ExecutionHandle = { sessionID: session.id, nativeID: session.id, promptMessageID: input.requestID }
    input.saveHandle?.(handle)
    try {
      const admitted = await this.bridge.prompt({
        sessionID: session.id,
        text: input.prompt,
        jobID: input.jobID,
        attempt: input.attempt,
        kind: input.kind ?? "primary",
        requestID: input.requestID,
        ...(input.executionID ? { metadata: { executionID: input.executionID } } : {}),
      })
      return { ...handle, promptMessageID: admitted.messageID }
    } catch (error) {
      throw new ExecutionAdmissionError(errorText(error), handle, { cause: error })
    }
  }

  async preflight(name: string, directory?: string): Promise<{ ok: true } | { ok: false; message: string }> {
    if (!this.bridge.agents) return { ok: true }
    if (!directory) return { ok: false, message: "The host cannot verify the configured agent without a project location" }
    try {
      const agents = await this.bridge.agents(directory)
      if (!agents.some((agent) => agent.id === name || agent.name === name)) {
        return { ok: false, message: `The configured agent "${name}" is not available at this location` }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, message: `Host agent capabilities are unavailable: ${errorText(error)}` }
    }
  }

  async inspect(input: ExecutionInspectionInput & { promptMessageID?: string }): Promise<ExecutionObservation> {
    if (!input.sessionID) {
      return { state: "blocked", error: { code: "session_missing", message: "Native session reference is missing" } }
    }
    const session = await this.bridge.getSession(input.sessionID)
    if (!session) {
      return {
        state: "blocked",
        sessionID: input.sessionID,
        error: { code: "session_missing", message: "Native session no longer exists" },
      }
    }
    if (input.workspaceDirectory && session.location.directory !== input.workspaceDirectory) {
      return { state: "blocked", error: { code: "workspace_isolation_failed", message: "Native session is outside the assigned worktree" } }
    }
    if (!this.ownsSession(session, { ...input, attempt: input.promptMessageID ? undefined : input.attempt })) {
      return { state: "blocked", error: { code: "workspace_isolation_failed", message: "Native session belongs to a different Taskfeed job" } }
    }
    const allMessages = input.promptMessageID ? await this.bridge.messages(session.id) : undefined
    const promptObserved = input.promptMessageID
      ? allMessages?.some((message) => {
          const metadata = message.metadata?.taskfeed as TaskfeedMetadata | undefined
          return message.id === input.promptMessageID && metadata?.jobID === input.jobID &&
            (input.attempt === undefined || metadata.attempt === input.attempt) &&
            metadataMatchesExecution(metadata, input.executionID)
        })
      : undefined
    const ref = {
      sessionID: session.id,
      ...(promptObserved === undefined ? {} : { admitted: promptObserved }),
    }
    const permissions = await this.bridge.permissions(input.sessionID)
    if (permissions.length > 0) {
      const first = permissions[0]!
      return {
        state: "blocked",
        ...ref,
        pendingPermission: {
          requestID: first.id,
          action: first.action,
          resources: first.resources,
        },
        error: {
          code: "permission_pending",
          message: `Native permission is waiting: ${first.action}`,
        },
      }
    }
    if (session.time.idle === undefined) {
      return { state: "running", ...ref }
    }
    if (session.time.busy !== undefined && session.time.busy > session.time.idle) {
      return { state: "running", ...ref }
    }
    const background = this.bridge.idleBackground(session.id)
    if (background && background.length > 0) {
      return { state: "running", ...ref }
    }
    const messagesInSession = allMessages ?? await this.bridge.messages(session.id)
    if (!input.promptMessageID && this.hasAdmittedTaskfeedPrompt(messagesInSession, input.jobID)) {
      return { state: "running", ...ref }
    }
    if (this.hasPendingInput(messagesInSession) &&
        !(promptObserved && (session.outcome === "interrupted" || session.outcome === "failed") && messagesInSession.at(-1)?.id === input.promptMessageID)) {
      return { state: "running", ...ref }
    }
    const promptIndex = input.promptMessageID
      ? messagesInSession.findIndex((message) => message.id === input.promptMessageID)
      : -1
    if (input.promptMessageID && promptIndex < 0) return { state: "waiting", ...ref }
    const messages = promptIndex >= 0 ? messagesInSession.slice(promptIndex + 1) : messagesInSession
    if (input.promptMessageID && session.outcome === "succeeded" &&
        !messages.some((message) => message.type === "assistant" || message.type === "idle")) {
      return { state: "running", ...ref }
    }
    const text = this.summary(messages)
    if (session.outcome === "succeeded") {
      return {
        state: "completed",
        ...ref,
        summary: text,
      }
    }
    if (session.outcome === "interrupted") {
      return {
        state: "failed",
        ...ref,
        summary: text,
        error: { code: "interrupted", message: "Native session was interrupted" },
      }
    }
    if (session.outcome === "failed") {
      return {
        state: "failed",
        ...ref,
        summary: text,
        error: {
          code: "agent_failed",
          message: this.lastError(messages) ?? "Native session failed",
        },
      }
    }
    return {
      state: "blocked",
      ...ref,
      summary: text,
      error: {
        code: "outcome_unknown",
        message: "Native session is idle but has no provable outcome",
        action: "Inspect the native session and retry explicitly if safe.",
      },
    }
  }

  async continue(input: {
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
  }): Promise<ExecutionHandle> {
    if (!input.sessionID) throw new Error("native continuation requires an existing session")
    if (!input.prompt.trim()) throw new Error("native continuation prompt is empty")
    const session = await this.bridge.getSession(input.sessionID)
    if (!session || session.location.directory !== input.workspace.directory) {
      throw new Error("The native session no longer matches the assigned worktree")
    }
    const metadata = session.metadata?.taskfeed as TaskfeedMetadata | undefined
    if (metadata?.jobID !== input.jobID) {
      throw new Error("The native session belongs to a different Taskfeed job")
    }
    try {
      await input.verifyAdmission?.()
    } catch (error) {
      if (error instanceof PreAdmissionError) throw error
      throw new PreAdmissionError(errorText(error), { cause: error })
    }
    try {
      const admitted = await this.bridge.prompt({
        sessionID: input.sessionID,
        text: input.prompt,
        jobID: input.jobID,
        attempt: input.attempt,
        kind: "rework",
        requestID: input.requestID,
        ...(input.executionID ? { metadata: { executionID: input.executionID } } : {}),
      })
      return { sessionID: input.sessionID, nativeID: input.sessionID, promptMessageID: admitted.messageID }
    } catch (error) {
      throw new ExecutionAdmissionError(errorText(error), { sessionID: input.sessionID, nativeID: input.sessionID }, { cause: error })
    }
  }

  async cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean }> {
    if (!input.sessionID) return { confirmed: false }
    const session = await this.bridge.getSession(input.sessionID)
    return { confirmed: !!session && this.ownsSession(session, input) && await this.bridge.interrupt(input.sessionID) }
  }

  private ownsSession(session: NativeSession, input: ExecutionInspectionInput & { promptMessageID?: string }): boolean {
    const metadata = session.metadata?.taskfeed as TaskfeedMetadata | undefined
    const executionID = input.promptMessageID ? undefined : input.executionID
    return session.id === input.sessionID &&
      (!input.nativeID || session.id === input.nativeID) &&
      (!input.workspaceDirectory || session.location.directory === input.workspaceDirectory) &&
      metadata?.jobID === input.jobID &&
      (input.attempt === undefined || metadata?.attempt === undefined || metadata.attempt === input.attempt) &&
      metadataMatchesExecution(metadata, executionID)
  }

  async recover(input: {
    jobID: string
    workspace: Workspace
    attempt: number
    requestID: string
    executionID?: string
    workflowID?: string
    objective?: string
    handle?: ExecutionHandle
  }): Promise<ExecutionRecovery> {
    const sessions = await this.bridge.findJobSessions(input.workspace.directory, input.jobID)
    const matching = this.matchingSessions(sessions, input)
    if (matching.length > 1) {
      return { kind: "unknown", message: "multiple native sessions match this Taskfeed attempt; refusing to guess" }
    }
    const session = matching[0]
    if (!session) {
      // Session absence after a possible admission is not proof that no work happened.
      return { kind: "unknown", message: "No native session matches the admitted request; inactivity cannot be proven" }
    }
    const messages = await this.bridge.messages(session.id)
    const admitted = messages.find((message) => message.id === input.requestID)
    const metadata = admitted?.metadata?.taskfeed as Record<string, unknown> | null | undefined
    if (!admitted || metadata === null || typeof metadata !== "object" ||
        metadata.jobID !== input.jobID ||
        metadata.attempt !== input.attempt ||
        !metadataMatchesExecution(metadata as TaskfeedMetadata, input.executionID) ||
        (input.objective === "conflict"
          ? metadata.kind !== "conflict"
          : !["primary", "rework"].includes(String(metadata.kind)))) {
      return { kind: "unknown", message: "The exact admitted request was not found in the matching native session" }
    }
    return { kind: "found", handle: { sessionID: session.id, nativeID: session.id, promptMessageID: admitted.id } }
  }

  async assessOrphan(input: ExecutionInspectionInput & { requestID: string; promptMessageID?: string }): Promise<OrphanAssessment> {
    const directory = input.workspaceDirectory
    if (!directory) return { kind: "refused_unavailable", message: "The recorded worktree is missing, so provider inspection cannot prove inactivity." }
    let sessions: readonly NativeSession[]
    try {
      sessions = await this.bridge.findJobSessions(directory, input.jobID)
    } catch (error) {
      return { kind: "refused_unavailable", message: `OpenCode session inventory could not be inspected: ${errorText(error)}` }
    }
    const matching = sessions.filter((session) => {
      const metadata = session.metadata?.taskfeed as TaskfeedMetadata | undefined
      return session.location?.directory === directory && metadata?.jobID === input.jobID && metadata.attempt === input.attempt &&
        metadataMatchesExecution(metadata, input.executionID)
    })
    let exact: NativeSession | undefined
    if (input.sessionID) {
      try {
        exact = await this.bridge.getSession(input.sessionID)
      } catch (error) {
        return { kind: "refused_unavailable", message: `OpenCode could not inspect native session ${input.sessionID}: ${errorText(error)}` }
      }
      if (exact && (exact.location?.directory !== directory || !this.ownsSession(exact, { ...input, attempt: input.attempt }))) {
        return { kind: "refused_unavailable", message: `Native session ${input.sessionID} does not match the recorded job, attempt and worktree identity.` }
      }
    }
    const checked = new Map<string, NativeSession>()
    for (const session of matching) checked.set(session.id, session)
    if (exact) checked.set(exact.id, exact)
    for (const session of checked.values()) {
      const state = await this.nativeSessionState(session)
      if (state === "unavailable") {
        return { kind: "refused_unavailable", message: `OpenCode could not inspect pending work for native session ${session.id}.` }
      }
      if (state === "active") {
        return { kind: "refused_active", message: `Native session ${session.id} may still be active or waiting for permission. Stop it before orphan recovery.`,
          evidence: `session ${session.id} is active in ${directory}` }
      }
    }
    const evidenceSessions = `checked ${checked.size} matching job/attempt session(s) in ${directory}`
    if (exact) {
      let messages: readonly NativeMessage[]
      try {
        messages = await this.bridge.messages(exact.id)
      } catch (error) {
        return { kind: "refused_unavailable", message: `OpenCode could not inspect native session ${exact.id} messages: ${errorText(error)}` }
      }
      const admitted = messages.some((message) => message.id === input.requestID || message.id === input.promptMessageID)
      if (admitted && ["succeeded", "failed", "interrupted"].includes(exact.outcome ?? "")) {
        return { kind: "refused_active", message: `Native session ${exact.id} is present with a settled outcome; let Taskfeed reconcile it instead of retiring it.`,
          evidence: `${evidenceSessions}; session outcome ${exact.outcome}` }
      }
      return { kind: "attestation_required",
        message: `Native session ${exact.id} still exists but is idle; absence of the execution cannot be conclusively proven. Explicit operator attestation is required.`,
        evidence: `${evidenceSessions}; session ${exact.id} found idle` }
    }
    if (matching.length > 0) {
      return { kind: "attestation_required",
        message: `OpenCode could not confirm the recorded native session handle, and ${matching.length} matching job/attempt session(s) remain stored. Explicit operator attestation is required.`,
        evidence: `${evidenceSessions}; matching sessions: ${matching.map((session) => session.id).join(", ").slice(0, 300)}` }
    }
    if (input.sessionID) {
      return { kind: "inactive",
        message: `OpenCode reported native session ${input.sessionID} as not found and no matching job/attempt session is active. Confirm to retire this attempt.`,
        evidence: `getSession(${input.sessionID}) not found; ${evidenceSessions}` }
    }
    return { kind: "attestation_required",
      message: "No exact native session handle was recorded; checks found no active matching session, but absence cannot be conclusively settled. Explicit operator attestation is required.",
      evidence: evidenceSessions }
  }

  private async nativeSessionState(session: NativeSession): Promise<"active" | "inactive" | "unavailable"> {
    if (session.time?.idle === undefined) return "active"
    if (session.time.busy !== undefined && session.time.busy > session.time.idle) return "active"
    const background = this.bridge.idleBackground?.(session.id)
    if (background && background.length > 0) return "active"
    if (typeof this.bridge.permissions === "function") {
      try {
        if ((await this.bridge.permissions(session.id)).length > 0) return "active"
      } catch {
        return "unavailable"
      }
    }
    return "inactive"
  }

  private matchingSessions(
    sessions: readonly NativeSession[],
    input: { jobID: string; workspace: Workspace; attempt: number; executionID?: string },
  ): NativeSession[] {
    return sessions.filter((session) => {
      const metadata = session.metadata?.taskfeed
      return (
        session.location.directory === input.workspace.directory &&
        metadata !== null &&
        typeof metadata === "object" &&
        (metadata as Record<string, unknown>).managed === true &&
        (metadata as Record<string, unknown>).jobID === input.jobID &&
        (metadata as Record<string, unknown>).attempt === input.attempt &&
        metadataMatchesExecution(metadata as TaskfeedMetadata, input.executionID)
      )
    })
  }

  private hasAdmittedTaskfeedPrompt(messages: readonly NativeMessage[], jobID: string): boolean {
    return messages.some((message) => {
      if (message.type !== "user") return false
      const metadata = message.metadata?.taskfeed
      return (
        metadata !== null &&
        typeof metadata === "object" &&
        (metadata as Record<string, unknown>).jobID === jobID
      )
    })
  }

  private hasPendingInput(messages: readonly NativeMessage[]): boolean {
    const last = messages.at(-1)
    return last?.type === "user" || last?.type === "synthetic"
  }

  private summary(messages: readonly NativeMessage[]): string {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!
      if (message.type !== "assistant") continue
      const text = (message.content ?? [])
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text!.trim())
        .filter(Boolean)
        .join("\n\n")
      if (text) return text.slice(0, 8_000)
    }
    return "The configured agent completed without a textual summary."
  }

  private lastError(messages: readonly NativeMessage[]): string | undefined {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!
      if (message.type === "idle" && message.error?.message) return message.error.message.slice(0, 1_000)
      if (message.type === "assistant") {
        for (const part of message.content ?? []) {
          if (part.type === "tool" && part.state?.status === "error" && part.state.error?.message) {
            return part.state.error.message.slice(0, 1_000)
          }
        }
      }
    }
    return undefined
  }
}
