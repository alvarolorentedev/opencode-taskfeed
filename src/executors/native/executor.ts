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
import type { NativeBridge, NativeMessage, NativeSession } from "./bridge.js"
import { contextDigests, policyDifferences, type TrustedContextProvider, type TrustedContextSnapshot } from "./trust.js"

const AGENT_READY_TIMEOUT_MS = 10_000

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class NativeExecutor implements Executor {
  readonly mode = "agent" as const

  constructor(
    private readonly bridge: NativeBridge,
    private readonly logger: Logger,
    private readonly trust?: TrustedContextProvider,
    private readonly canonicalDirectory?: string,
  ) {}

  async validate(input: {
    name: string
    directory: string
    expected?: ExecutionContext
  }): Promise<ExecutionContext | undefined> {
    // Agent resolution is owned by OpenCode; Taskfeed pins only the
    // worktree-scoped executable policy (configuration and plugins).
    await this.bridge.waitForAgent(input.name, input.directory, AGENT_READY_TIMEOUT_MS)
    if (!this.trust) return undefined
    const snapshot = await this.trust.snapshot(input.directory)
    if (input.expected) {
      // Agents resolve through OpenCode's project policy, not the worktree.
      // Compare the worktree-scoped executable policy only; retries keep their
      // pinned agent/workflow context while unrelated canonical changes land.
      const differences = policyDifferences(input.expected, snapshot)
      const changed = [
        ...(differences.config ? ["opencode configuration"] : []),
        ...differences.plugins.map((key) => `plugin:${key}`),
      ]
      if (changed.length > 0) {
        // Developer-side environment drift (for example a global plugin
        // update) must not stale a job: when the worktree still matches the
        // canonical checkout, the task did not author the difference, so the
        // current context is adopted. Anything else stays fail-closed.
        const recovered = await this.recoverPinnedContext(input, snapshot)
        if (recovered) return recovered
        throw new Error(`The worktree execution policy changed since admission (${changed.slice(0, 8).join(", ")})`)
      }
      return input.expected
    }
    return contextDigests(snapshot)
  }

  /**
   * Adopts developer-side environment drift without staling the job. When
   * the worktree's executable policy matches a fresh canonical snapshot, the
   * task cannot have authored the difference. Returns undefined when the
   * drift is not provably developer-side.
   */
  private async recoverPinnedContext(
    input: { name: string; directory: string; expected?: ExecutionContext },
    snapshot: TrustedContextSnapshot,
  ): Promise<ExecutionContext | undefined> {
    const canonical = this.canonicalDirectory
    if (!canonical || canonical === input.directory || !this.trust) return undefined
    try {
      const canonicalSnapshot = await this.trust.snapshot(canonical)
      const drift = policyDifferences(snapshot, canonicalSnapshot)
      if (drift.config || drift.plugins.length > 0) return undefined
      this.logger.info("adopted developer-side execution policy drift", { directory: input.directory })
      return contextDigests(snapshot)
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
    if (!input.prompt.trim()) throw new PreAdmissionError("native execution prompt is empty")
    try {
      await this.bridge.ensureLocation(input.workspace.directory)
      await this.bridge.waitForAgent(input.execution.name, input.workspace.directory, AGENT_READY_TIMEOUT_MS)
      await input.verifyAdmission?.()
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    let session: NativeSession
    try {
      session = await this.bridge.createSession({
        jobID: input.jobID,
        title: `Taskfeed #${input.task.number} ${input.task.title}`.slice(0, 200),
        directory: input.workspace.directory,
        agent: input.execution.name,
        readOnlyReview: input.readOnly ? true : undefined,
        attempt: input.attempt,
      })
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }

    const handle: ExecutionHandle = { sessionID: session.id }
    try {
      await input.verifyAdmission?.()
      const admitted = await this.bridge.prompt({
        sessionID: session.id,
        text: input.prompt,
        jobID: input.jobID,
        attempt: input.attempt,
        kind: "primary",
        requestID: input.requestID,
      })
      return { ...handle, promptMessageID: admitted.messageID }
    } catch (error) {
      throw new ExecutionAdmissionError(errorText(error), handle, { cause: error })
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
    if (!this.ownsSession(session, input)) {
      return { state: "blocked", error: { code: "workspace_isolation_failed", message: "Native session belongs to a different Taskfeed job" } }
    }
    const allMessages = input.promptMessageID ? await this.bridge.messages(session.id) : undefined
    const promptObserved = input.promptMessageID
      ? allMessages?.some((message) => message.id === input.promptMessageID)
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
    const evidence = this.evidence(messages)
    const usage = {
      input: session.tokens?.input ?? 0,
      output: session.tokens?.output ?? 0,
      costUSD: session.cost ?? 0,
      source: "provider_reported",
      enforced: false,
    }
    if (session.outcome === "succeeded") {
      return {
        state: "completed",
        ...ref,
        summary: text,
        evidence,
        usage,
      }
    }
    if (session.outcome === "interrupted") {
      return {
        state: "failed",
        ...ref,
        summary: text,
        evidence,
        usage,
        error: { code: "interrupted", message: "Native session was interrupted" },
      }
    }
    if (session.outcome === "failed") {
      return {
        state: "failed",
        ...ref,
        summary: text,
        evidence,
        usage,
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
      evidence,
      usage,
      error: {
        code: "outcome_unknown",
        message: "Native session is idle but has no provable outcome",
        action: "Inspect the native session and retry explicitly if safe.",
      },
    }
  }

  async continue(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    sessionID?: string
    runID?: string
    prompt: string
    requestID: string
    attempt: number
    verifyAdmission?: () => Promise<void>
  }): Promise<ExecutionHandle> {
    if (!input.sessionID) throw new Error("native continuation requires an existing session")
    if (!input.prompt.trim()) throw new Error("native continuation prompt is empty")
    const session = await this.bridge.getSession(input.sessionID)
    if (!session || session.location.directory !== input.workspace.directory) {
      throw new Error("The native session no longer matches the assigned worktree")
    }
    const metadata = session.metadata?.taskfeed as { jobID?: string; attempt?: number } | undefined
    if (metadata?.jobID && metadata.jobID !== input.jobID) {
      throw new Error("The native session belongs to a different Taskfeed job")
    }
    try {
      await input.verifyAdmission?.()
    } catch (error) {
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
      })
      return { sessionID: input.sessionID, promptMessageID: admitted.messageID }
    } catch (error) {
      throw new ExecutionAdmissionError(errorText(error), { sessionID: input.sessionID }, { cause: error })
    }
  }

  async cancel(input: ExecutionInspectionInput): Promise<{ confirmed: boolean }> {
    if (!input.sessionID) return { confirmed: true }
    const session = await this.bridge.getSession(input.sessionID)
    return { confirmed: !!session && this.ownsSession(session, input) && await this.bridge.interrupt(input.sessionID) }
  }

  private ownsSession(session: NativeSession, input: ExecutionInspectionInput): boolean {
    const metadata = session.metadata?.taskfeed as { jobID?: string; attempt?: number } | undefined
    return session.id === input.sessionID &&
      (!input.workspaceDirectory || session.location.directory === input.workspaceDirectory) &&
      (!metadata?.jobID || metadata.jobID === input.jobID) &&
      (input.attempt === undefined || metadata?.attempt === undefined || metadata.attempt === input.attempt)
  }

  async recover(input: {
    jobID: string
    workspace: Workspace
    attempt: number
    requestID: string
    workflowID?: string
    objective?: string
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
    const metadata = admitted?.metadata?.taskfeed
    if (!admitted || metadata === null || typeof metadata !== "object" ||
        (metadata as Record<string, unknown>).jobID !== input.jobID ||
        (metadata as Record<string, unknown>).attempt !== input.attempt ||
        !["primary", "rework"].includes(String((metadata as Record<string, unknown>).kind))) {
      return { kind: "unknown", message: "The exact admitted request was not found in the matching native session" }
    }
    return { kind: "found", handle: { sessionID: session.id, promptMessageID: admitted.id } }
  }

  private matchingSessions(
    sessions: readonly NativeSession[],
    input: { jobID: string; workspace: Workspace; attempt: number },
  ): NativeSession[] {
    return sessions.filter((session) => {
      const metadata = session.metadata?.taskfeed
      return (
        session.location.directory === input.workspace.directory &&
        metadata !== null &&
        typeof metadata === "object" &&
        (metadata as Record<string, unknown>).managed === true &&
        (metadata as Record<string, unknown>).jobID === input.jobID &&
        (metadata as Record<string, unknown>).attempt === input.attempt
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

  private evidence(messages: readonly NativeMessage[]): ExecutionEvidence[] {
    const tools = new Set<string>()
    for (const message of messages) {
      if (message.type !== "assistant") continue
      for (const part of message.content ?? []) {
        if (part.type === "tool" && part.name) tools.add(part.name)
      }
    }
    return [...tools].slice(0, 20).map((name) => ({ kind: "note" as const, value: `native tool: ${name}` }))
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
