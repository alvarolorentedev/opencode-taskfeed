import {
  PreAdmissionError,
  type ExecutionInspectionInput,
  type Executor,
  type OrphanRecoveryEvidence,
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
import { buildNativePrompt } from "./prompt.js"
import { contextDigests, executionPluginDigests, policyDifferences, type TrustedContextProvider, type TrustedContextSnapshot } from "./trust.js"

const AGENT_READY_TIMEOUT_MS = 10_000

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function snapshotDifference(active: TrustedContextSnapshot, trusted: TrustedContextSnapshot): string[] {
  const differences = policyDifferences(trusted, active)
  return [
    ...(differences.config ? ["executable OpenCode configuration"] : []),
    ...differences.agents.map((key) => `agent:${key}`),
    ...differences.plugins.map((key) => `plugin:${key}`),
  ]
}

export class NativeExecutor implements Executor {
  readonly mode = "agent" as const
  private trusted?: TrustedContextSnapshot

  constructor(
    private readonly bridge: NativeBridge,
    private readonly logger: Logger,
    private readonly trust?: TrustedContextProvider,
  ) {}

  async validate(input: { name: string; canonicalDirectory: string }): Promise<void> {
    const agent = await this.bridge.validateAgent(input.name, input.canonicalDirectory)
    if (this.trust) {
      const snapshot = await this.trust.snapshot(input.canonicalDirectory)
      if (!snapshot.agents[agent.id]) {
        throw new Error(`Trusted canonical snapshot does not include agent "${agent.id}"`)
      }
      this.trusted = snapshot
    }
  }

  captureContext(): ExecutionContext | undefined {
    return this.trusted && contextDigests(this.trusted)
  }

  forContext(context: ExecutionContext): NativeExecutor {
    const executor = new NativeExecutor(this.bridge, this.logger, this.trust)
    executor.trusted = { ...context, plugins: executionPluginDigests(context.plugins) }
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
    readOnlyReview?: true
    verifyAdmission?: () => Promise<void>
  }): Promise<{ sessionID: string }> {
    const trusted = this.trusted
    try {
      if (this.trust && trusted?.policyVersion !== 2) {
        if (!trusted) throw new Error("Native execution has no canonical trusted configuration snapshot")
        const worktreeConfig = await this.trust.configSnapshot(input.workspace.directory, trusted.configHash)
        if (worktreeConfig !== trusted.configHash) {
          throw new Error("Worktree executable policy differs from the canonical trusted configuration")
        }
      }
      // A fresh worktree location starts with no resolved agents. Activate it and
      // wait for the pinned canonical agent before any session is created.
      await this.bridge.ensureLocation(input.workspace.directory)
      await this.bridge.waitForAgent(input.execution.name, input.workspace.directory, AGENT_READY_TIMEOUT_MS)
      if (this.trust && trusted && trusted.policyVersion !== 2) {
        await this.waitForTrustedContext(input.workspace.directory, trusted)
      }
      await input.verifyAdmission?.()
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }
    // From here on a provider-side session may exist; failures are ambiguous.
    const session = await this.bridge.createSession({
      jobID: input.jobID,
      title: `Taskfeed #${input.task.number} ${input.task.title}`.slice(0, 200),
      directory: input.workspace.directory,
      agent: input.execution.name,
      readOnlyReview: input.readOnlyReview,
      attempt: input.attempt,
    })
    return { sessionID: session.id }
  }

  async submit(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    sessionID?: string
    prompt: string
    requestID: string
    attempt: number
    verifyAdmission?: () => Promise<void>
  }): Promise<{ promptMessageID?: string }> {
    try {
      if (!input.prompt.trim()) throw new Error("native execution prompt is empty")
      if (!input.sessionID) throw new Error("native session reference is missing")
      if (!input.requestID) throw new Error("native execution request ID is missing")
      if (this.trust && this.trusted && this.trusted.policyVersion !== 2) {
        await this.waitForTrustedContext(input.workspace.directory, this.trusted)
      }
      await input.verifyAdmission?.()
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }
    const admitted = await this.bridge.prompt({
      sessionID: input.sessionID,
      text: input.prompt,
      jobID: input.jobID,
      attempt: input.attempt,
      kind: "primary",
      requestID: input.requestID,
    })
    return { promptMessageID: admitted.messageID }
  }

  private async waitForTrustedContext(directory: string, trusted: TrustedContextSnapshot): Promise<void> {
    const trust = this.trust
    if (!trust) return
    const deadline = Date.now() + AGENT_READY_TIMEOUT_MS
    for (;;) {
      const active = await trust.snapshot(directory)
      const differences = snapshotDifference(active, trusted)
      if (differences.length === 0) return
      if (Date.now() >= deadline) {
        throw new Error(
          `Native worktree execution context no longer matches its authorized snapshot (${differences.slice(0, 8).join(", ")})`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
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
    const promptObserved = allMessages?.some((message) => message.id === input.promptMessageID)
    const ref = {
      sessionID: session.id,
      // Provider-side work only: message count plus token usage. Heartbeats
      // and Taskfeed's own writes never change this fingerprint.
      ...(allMessages === undefined ? {} : {
        progress: `${allMessages.length}:${session.tokens?.input ?? 0}:${session.tokens?.output ?? 0}`,
      }),
      ...(promptObserved === undefined ? {} : { promptObserved }),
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
    if (input.promptMessageID && promptIndex < 0) return { state: "running", ...ref }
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
      return { state: "interrupted", ...ref, summary: text, evidence, usage }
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

  async respond(input: {
    jobID: string
    task: IssueTask
    sessionID?: string
    workspaceDirectory: string
    gate: { id: string }
    decision: { kind: "approved" | "changes_requested" | "outcome"; outcome?: string; feedback: string }
    requestID: string
    attempt: number
    verifyAdmission?: () => Promise<void>
  }): Promise<{ sessionID: string; promptMessageID?: string }> {
    if (!input.sessionID) throw new Error("native continuation requires an existing session")
    if (input.decision.kind === "approved") {
      return { sessionID: input.sessionID }
    }
    const feedback = input.decision.feedback.trim()
    if (!feedback) throw new Error("native changes request requires feedback")
    const prompt = buildNativePrompt(input.task, { feedback, attempt: input.attempt })
    try {
      const session = await this.bridge.getSession(input.sessionID)
      if (!session || !this.ownsSession(session, input)) {
        throw new Error("The native session no longer matches the recorded Taskfeed job and worktree")
      }
      if (this.trust && this.trusted?.policyVersion !== 2) {
        if (!this.trusted) throw new Error("Native rework requires an authorized execution context")
        if (await this.trust.configSnapshot(input.workspaceDirectory, this.trusted.configHash) !== this.trusted.configHash) {
          throw new Error("Worktree executable policy differs from the authorized snapshot")
        }
        await this.waitForTrustedContext(input.workspaceDirectory, this.trusted)
      }
      await input.verifyAdmission?.()
    } catch (error) {
      throw new PreAdmissionError(errorText(error), { cause: error })
    }
    const admitted = await this.bridge.prompt({
      sessionID: input.sessionID,
      text: prompt,
      jobID: input.jobID,
      attempt: input.attempt,
      kind: "rework",
      requestID: input.requestID,
    })
    return { sessionID: input.sessionID, promptMessageID: admitted.messageID }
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
  }): Promise<{ sessionID: string; promptMessageID?: string } | undefined> {
    const sessions = await this.bridge.findJobSessions(input.workspace.directory, input.jobID)
    const matching = this.matchingSessions(sessions, input)
    if (matching.length > 1) {
      throw new Error("multiple native sessions match this Taskfeed attempt; refusing to guess")
    }
    const session = matching[0]
    if (!session) return undefined
    const messages = await this.bridge.messages(session.id)
    const prompt = this.taskfeedPrompt(messages, input.jobID, input.attempt)
    return { sessionID: session.id, ...(prompt === undefined ? {} : { promptMessageID: prompt.id }) }
  }

  async inspectOrphan(input: {
    jobID: string
    sessionID: string
    workspace: Workspace
    attempt: number
  }): Promise<OrphanRecoveryEvidence> {
    // getSession returns undefined only for a confirmed SessionNotFoundError;
    // connectivity and other inspection failures are thrown to the caller.
    if (await this.bridge.getSession(input.sessionID)) {
      throw new Error(`Native session ${input.sessionID} still exists; use normal recovery or cancellation`)
    }
    const sessions = this.matchingSessions(
      await this.bridge.findJobSessions(input.workspace.directory, input.jobID),
      input,
    )
    const inspectedSessionIDs: string[] = []
    for (const session of sessions) {
      inspectedSessionIDs.push(session.id)
      const messages = await this.bridge.messages(session.id)
      const prompt = this.taskfeedPrompt(messages, input.jobID, input.attempt)
      const observation = await this.inspect({
        jobID: input.jobID,
        sessionID: session.id,
        workspaceDirectory: input.workspace.directory,
        ...(prompt === undefined ? {} : { promptMessageID: prompt.id }),
      })
      if (!this.orphanInactive(observation)) {
        throw new Error(
          `Native session ${session.id} still shows ${observation.state}; refusing orphan recovery while a discoverable execution may be active`,
        )
      }
    }
    return { missingSessionID: input.sessionID, inspectedSessionIDs }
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

  private taskfeedPrompt(
    messages: readonly NativeMessage[],
    jobID: string,
    attempt: number,
  ): NativeMessage | undefined {
    return [...messages].reverse().find((message) => {
      const metadata = message.metadata?.taskfeed
      return (
        metadata !== null &&
        typeof metadata === "object" &&
        (metadata as Record<string, unknown>).jobID === jobID &&
        (metadata as Record<string, unknown>).attempt === attempt &&
        ((metadata as Record<string, unknown>).kind === "primary" || (metadata as Record<string, unknown>).kind === "rework")
      )
    })
  }

  private orphanInactive(observation: ExecutionObservation): boolean {
    if (
      observation.state === "completed" ||
      observation.state === "failed" ||
      observation.state === "interrupted" ||
      observation.state === "cancelled"
    ) {
      return true
    }
    // A session that disappeared during the search is no longer discoverable.
    return (
      observation.state === "blocked" &&
      (observation.error?.code === "outcome_unknown" || observation.error?.code === "session_missing")
    )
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
