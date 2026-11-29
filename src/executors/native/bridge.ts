import type { Plugin as PluginType } from "@opencode/plugin"
import type { Agent } from "@opencode/schema/agent"
import type { Session } from "@opencode/schema/session"
import type { Logger } from "../../util/logger.js"

export type OpenCodePluginContext = Parameters<Parameters<typeof PluginType.define>[0]["setup"]>[0]

export interface NativeSession {
  readonly id: string
  readonly location: { readonly directory: string }
  readonly time: { readonly idle?: number }
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly metadata?: Record<string, unknown>
  readonly agent?: string
  readonly cost?: number
  readonly tokens?: { readonly input?: number; readonly output?: number }
}

export interface NativeMessage {
  readonly id: string
  readonly type: string
  readonly time?: { readonly created?: number }
  readonly metadata?: Record<string, unknown>
  readonly content?: readonly NativeContent[]
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly error?: { readonly message?: string; readonly type?: string }
}

export interface NativeContent {
  readonly type: string
  readonly text?: string
  readonly name?: string
  readonly state?: {
    readonly status?: string
    readonly error?: { readonly message?: string }
  }
}

export interface PendingPermission {
  readonly id: string
  readonly action: string
  readonly resources: readonly string[]
  readonly message?: string
}

export interface NativeAgentInfo {
  readonly id: string
  readonly name: string
  readonly mode: string
  readonly hidden: boolean
}

export interface NativeBridge {
  validateAgent(name: string): Promise<NativeAgentInfo>
  createSession(input: {
    jobID: string
    title: string
    directory: string
    agent: string
    attempt: number
  }): Promise<NativeSession>
  ensureLocation(directory: string): Promise<void>
  prompt(input: {
    sessionID: string
    text: string
    jobID: string
    attempt: number
    kind: string
    metadata?: Record<string, string>
  }): Promise<{ messageID: string }>
  getSession(sessionID: string): Promise<NativeSession | undefined>
  messages(sessionID: string): Promise<readonly NativeMessage[]>
  permissions(sessionID: string): Promise<readonly PendingPermission[]>
  interrupt(sessionID: string): Promise<boolean>
  findJobSessions(directory: string, jobID: string): Promise<readonly NativeSession[]>
  recordIdle(sessionID: string, background: readonly string[]): void
  idleBackground(sessionID: string): readonly string[] | undefined
}

export class OpenCodeNativeBridge implements NativeBridge {
  private readonly idle = new Map<string, readonly string[]>()

  constructor(
    private readonly ctx: OpenCodePluginContext,
    private readonly logger: Logger,
  ) {}

  async validateAgent(name: string): Promise<NativeAgentInfo> {
    const result = await this.ctx.agent.get({ agentID: name as never })
    const agent = result.data as unknown as Agent.Info
    if (!agent) throw new Error(`Native agent "${name}" was not found`)
    if (agent.hidden) throw new Error(`Native agent "${name}" is hidden and cannot be dispatched`)
    if (agent.mode === "subagent") throw new Error(`Native agent "${name}" is a subagent; use a primary or all-mode agent`)
    return { id: agent.id, name: agent.name, mode: agent.mode, hidden: agent.hidden }
  }

  async createSession(input: {
    jobID: string
    title: string
    directory: string
    agent: string
    attempt: number
  }): Promise<NativeSession> {
    const session = await this.ctx.session.create({
      title: input.title.slice(0, 200),
      agent: input.agent as never,
      location: { directory: input.directory },
      metadata: {
        taskfeed: {
          jobID: input.jobID,
          attempt: input.attempt,
          managed: true,
        },
      },
      permissions: [
        { action: "external_directory", resource: "*", effect: "deny" },
        { action: "edit", resource: ".taskfeed/**", effect: "deny" },
      ],
    })
    return session as unknown as NativeSession
  }

  async ensureLocation(directory: string): Promise<void> {
    // A location is activated through a location-scoped API call. Agent listing
    // is read-only and boots the location graph (and its plugins) without
    // creating a session or consuming a model call.
    await this.ctx.agent.list({ location: { directory } })
  }

  async prompt(input: {
    sessionID: string
    text: string
    jobID: string
    attempt: number
    kind: string
    metadata?: Record<string, string>
  }): Promise<{ messageID: string }> {
    const admitted = await this.ctx.session.prompt({
      sessionID: input.sessionID as never,
      text: input.text,
      metadata: {
        taskfeed: {
          jobID: input.jobID,
          attempt: input.attempt,
          kind: input.kind,
          ...(input.metadata ?? {}),
        },
      },
    })
    return { messageID: admitted.id }
  }

  async getSession(sessionID: string): Promise<NativeSession | undefined> {
    try {
      return (await this.ctx.session.get({ sessionID: sessionID as never })) as unknown as NativeSession
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/not found|NotFound/iu.test(message)) return undefined
      throw error
    }
  }

  async messages(sessionID: string): Promise<readonly NativeMessage[]> {
    return (await this.ctx.session.context({ sessionID: sessionID as never })) as unknown as NativeMessage[]
  }

  async permissions(sessionID: string): Promise<readonly PendingPermission[]> {
    try {
      const result = await this.ctx.permission.list({ sessionID: sessionID as never })
      return result.map((request) => ({
        id: request.id,
        action: request.action,
        resources: request.resources,
        ...(request.message === undefined ? {} : { message: request.message }),
      }))
    } catch (error) {
      this.logger.warn("could not inspect native permissions", {
        sessionID,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  async interrupt(sessionID: string): Promise<boolean> {
    const result = await this.ctx.session.interrupt({ sessionID: sessionID as never, resume: false })
    return result.interrupted
  }

  async findJobSessions(directory: string, jobID: string): Promise<readonly NativeSession[]> {
    const matches: NativeSession[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const result = (await this.ctx.session.list({
        directory,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      } as never)) as unknown as {
        data?: readonly NativeSession[]
        cursor?: { next?: string | null }
      }
      for (const session of result.data ?? []) {
        const taskfeed = session.metadata?.taskfeed
        if (
          taskfeed !== null &&
          typeof taskfeed === "object" &&
          (taskfeed as Record<string, unknown>).jobID === jobID
        ) {
          matches.push(session)
        }
      }
      const next = result.cursor?.next
      if (!next) break
      cursor = next
    }
    return matches
  }

  recordIdle(sessionID: string, background: readonly string[]): void {
    this.idle.set(sessionID, background)
  }

  idleBackground(sessionID: string): readonly string[] | undefined {
    return this.idle.get(sessionID)
  }
}

export function taskfeedMetadata(session: Session.Info): Record<string, unknown> | undefined {
  const metadata = session.metadata
  if (!metadata || typeof metadata !== "object") return undefined
  const taskfeed = (metadata as Record<string, unknown>).taskfeed
  return taskfeed && typeof taskfeed === "object" ? (taskfeed as Record<string, unknown>) : undefined
}
