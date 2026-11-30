import type { ExecutionInspectionInput, Executor } from "../../core/ports.js"
import type {
  ExecutionEvidence,
  ExecutionObservation,
  ExecutionMode,
  IssueTask,
  Workspace,
} from "../../core/types.js"
import type { Logger } from "../../util/logger.js"
import type { NativeBridge, NativeMessage, NativeSession } from "./bridge.js"
import { buildNativePrompt } from "./prompt.js"

export class NativeExecutor implements Executor {
  readonly mode = "agent" as const

  constructor(
    private readonly bridge: NativeBridge,
    private readonly logger: Logger,
  ) {}

  async validate(input: { name: string; canonicalDirectory: string }): Promise<void> {
    await this.bridge.validateAgent(input.name)
  }

  async start(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    prompt: string
    idempotencyKey: string
    execution: ExecutionMode
    attempt: number
  }): Promise<{ sessionID: string }> {
    const session = await this.bridge.createSession({
      jobID: input.jobID,
      title: `Taskfeed #${input.task.number} ${input.task.title}`.slice(0, 200),
      directory: input.workspace.directory,
      agent: input.execution.name,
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
  }): Promise<{ promptMessageID?: string }> {
    if (!input.prompt.trim()) throw new Error("native execution prompt is empty")
    if (!input.sessionID) throw new Error("native session reference is missing")
    if (!input.requestID) throw new Error("native execution request ID is missing")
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

  async inspect(input: ExecutionInspectionInput): Promise<ExecutionObservation> {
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
    const permissions = await this.bridge.permissions(input.sessionID)
    if (permissions.length > 0) {
      const first = permissions[0]!
      return {
        state: "blocked",
        sessionID: session.id,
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
      return { state: "running", sessionID: session.id }
    }
    const background = this.bridge.idleBackground(session.id)
    if (background && background.length > 0) {
      return { state: "running", sessionID: session.id }
    }
    const messages = await this.bridge.messages(session.id)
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
        sessionID: session.id,
        summary: text,
        evidence,
        usage,
      }
    }
    if (session.outcome === "interrupted") {
      return { state: "interrupted", sessionID: session.id, summary: text, evidence, usage }
    }
    if (session.outcome === "failed") {
      return {
        state: "failed",
        sessionID: session.id,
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
      sessionID: session.id,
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
  }): Promise<{ sessionID: string; promptMessageID?: string }> {
    if (!input.sessionID) throw new Error("native continuation requires an existing session")
    if (input.decision.kind === "approved") {
      return { sessionID: input.sessionID }
    }
    const feedback = input.decision.feedback.trim()
    if (!feedback) throw new Error("native changes request requires feedback")
    const prompt = buildNativePrompt(input.task, { feedback, attempt: input.attempt })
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
    return { confirmed: await this.bridge.interrupt(input.sessionID) }
  }

  async recover(input: {
    jobID: string
    workspace: Workspace
    attempt: number
  }): Promise<{ sessionID: string; promptMessageID?: string } | undefined> {
    const sessions = await this.bridge.findJobSessions(input.workspace.directory, input.jobID)
    const matching = sessions.filter((session) => {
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
    if (matching.length > 1) {
      throw new Error("multiple native sessions match this Taskfeed attempt; refusing to guess")
    }
    const session = matching[0]
    if (!session) return undefined
    const messages = await this.bridge.messages(session.id)
    const prompt = messages.find((message) => {
      const metadata = message.metadata?.taskfeed
      return (
        metadata !== null &&
        typeof metadata === "object" &&
        (metadata as Record<string, unknown>).jobID === input.jobID &&
        (metadata as Record<string, unknown>).attempt === input.attempt &&
        ((metadata as Record<string, unknown>).kind === "primary" || (metadata as Record<string, unknown>).kind === "rework")
      )
    })
    return { sessionID: session.id, ...(prompt === undefined ? {} : { promptMessageID: prompt.id }) }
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
