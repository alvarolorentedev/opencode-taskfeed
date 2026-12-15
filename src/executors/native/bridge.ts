import { isSessionNotFoundError } from "@opencode/client/promise"
import type { Plugin as PluginType } from "@opencode/plugin"
import type { Logger } from "../../util/logger.js"

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

export type OpenCodePluginContext = Parameters<Parameters<typeof PluginType.define>[0]["setup"]>[0]

export interface NativeSession {
  readonly id: string
  readonly location: { readonly directory: string }
  readonly time: { readonly busy?: number; readonly idle?: number }
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly metadata?: Record<string, unknown>
  readonly agent?: string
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

export interface NativeBridge {
  createSession(input: {
    jobID: string
    title: string
    directory: string
    agent: string
    attempt: number
    executionID?: string
  }): Promise<NativeSession>
  ensureLocation(directory: string): Promise<void>
  agents?(directory: string): Promise<readonly { id?: string; name?: string; mode?: string; hidden?: boolean }[]>
  prompt(input: {
    sessionID: string
    text: string
    jobID: string
    attempt: number
    kind: string
    requestID: string
    metadata?: Record<string, string>
  }): Promise<{ messageID: string; recovered: boolean }>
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

  async createSession(input: {
    jobID: string
    title: string
    directory: string
    agent: string
    attempt: number
    executionID?: string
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
          ...(input.executionID ? { executionID: input.executionID } : {}),
        },
      },
    })
    return session as unknown as NativeSession
  }

  async ensureLocation(directory: string): Promise<void> {
    // A location is activated through a location-scoped API call. Agent listing
    // is read-only and boots the location graph (and its plugins) without
    // creating a session or consuming a model call.
    await this.ctx.agent.list({ location: { directory } })
  }

  async agents(directory: string): Promise<readonly { id?: string; name?: string; mode?: string; hidden?: boolean }[]> {
    const result = await this.ctx.agent.list({ location: { directory } }) as unknown
    const data = Array.isArray(result) ? result : (result as { data?: unknown } | null)?.data
    if (!Array.isArray(data)) throw new Error("OpenCode returned an incompatible agent list")
    return data.map((item) => {
      const agent = item as { id?: unknown; name?: unknown; mode?: unknown; hidden?: unknown }
      return {
        ...(typeof agent.id === "string" ? { id: agent.id } : {}),
        ...(typeof agent.name === "string" ? { name: agent.name } : {}),
        ...(typeof agent.mode === "string" ? { mode: agent.mode } : {}),
        ...(typeof agent.hidden === "boolean" ? { hidden: agent.hidden } : {}),
      }
    })
  }

  async prompt(input: {
    sessionID: string
    text: string
    jobID: string
    attempt: number
    kind: string
    requestID: string
    metadata?: Record<string, string>
  }): Promise<{ messageID: string; recovered: boolean }> {
    try {
      const admitted = await this.ctx.session.prompt({
        sessionID: input.sessionID as never,
        id: input.requestID,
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
      return { messageID: admitted.id, recovered: false }
    } catch (error) {
      const message = errorText(error)
      if (!/conflict|existing durable record|already exists/iu.test(message)) throw error
      const existing = (await this.messages(input.sessionID)).find((item) => item.id === input.requestID)
      const metadata = existing?.metadata?.taskfeed
      if (
        existing &&
        metadata !== null &&
        typeof metadata === "object" &&
        (metadata as Record<string, unknown>).jobID === input.jobID &&
        (metadata as Record<string, unknown>).attempt === input.attempt &&
        (metadata as Record<string, unknown>).kind === input.kind
      ) {
        return { messageID: existing.id, recovered: true }
      }
      throw new Error(
        `Prompt message ID ${input.requestID} is already used by a different durable record; refusing to replay.`,
      )
    }
  }

  async getSession(sessionID: string): Promise<NativeSession | undefined> {
    try {
      return (await this.ctx.session.get({ sessionID: sessionID as never })) as unknown as NativeSession
    } catch (error) {
      if (isSessionNotFoundError(error)) return undefined
      const message = errorText(error)
      // Older servers may not expose the tagged error to the client.
      if (/^Session not found\b/iu.test(message)) return undefined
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
      if (!next) return matches
      if (next === cursor) throw new Error("OpenCode session listing repeated a pagination cursor")
      cursor = next
    }
    throw new Error("OpenCode session listing is incomplete; absence cannot prove inactivity")
  }

  recordIdle(sessionID: string, background: readonly string[]): void {
    this.idle.set(sessionID, background)
  }

  idleBackground(sessionID: string): readonly string[] | undefined {
    return this.idle.get(sessionID)
  }
}
