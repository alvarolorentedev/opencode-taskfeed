import { lstat, readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { isAgentNotFoundError, isSessionNotFoundError } from "@opencode/client/promise"
import type { Plugin as PluginType } from "@opencode/plugin"
import type { Agent } from "@opencode/schema/agent"
import type { Logger } from "../../util/logger.js"
import { stableHash } from "../../util/ids.js"
import { executionConfigDigests, hashExecutionConfig, type TrustedContextSnapshot } from "./trust.js"
export type { TrustedContextSnapshot } from "./trust.js"

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

const localSourceHashCache = new Map<string, { signature: string; hash: string }>()

async function hashLocalSource(root: string): Promise<string> {
  const info = await lstat(root)
  if (info.isFile()) {
    return stableHash(JSON.stringify({ mode: info.mode & 0o777, content: await readFile(root, "base64") }), 64)
  }
  const files: Array<{ relative: string; mode: number; size: number; mtimeMs: number }> = []
  const visited = new Set<string>()
  let bytes = 0
  const add = async (full: string, relative: string): Promise<void> => {
    if (visited.has(relative)) return
    visited.add(relative)
    const stat = await lstat(full)
    if (stat.isSymbolicLink()) throw new Error(`Trusted plugin source symlinks are not supported: ${relative}`)
    if (stat.isDirectory()) {
      for (const entry of await readdir(full, { withFileTypes: true })) {
        if (["node_modules", ".git", ".taskfeed", "dist", "test", "tests", "docs", "examples", "spikes", "coverage"].includes(entry.name)) continue
        await add(path.join(full, entry.name), relative ? `${relative}/${entry.name}` : entry.name)
      }
      return
    }
    if (!stat.isFile()) return
    if (files.length >= 2_000) throw new Error(`trusted plugin source ${root} contains too many files to verify`)
    bytes += stat.size
    if (bytes > 16 * 1024 * 1024) throw new Error(`trusted plugin source ${root} is too large to verify`)
    files.push({ relative, mode: stat.mode & 0o777, size: stat.size, mtimeMs: stat.mtimeMs })
  }
  await add(path.join(root, "package.json"), "package.json").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  for (const name of ["index.ts", "index.js", "index.mjs", "index.cjs", "server.ts", "server.js", "rpc.ts", "rpc.js"]) {
    await add(path.join(root, name), name).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
  }
  await add(root, "")
  const manifest = await readFile(path.join(root, "package.json"), "utf8").catch(() => undefined)
  if (manifest) {
    const targets: string[] = []
    const collect = (value: unknown): void => {
      if (typeof value === "string" && value.startsWith("./")) targets.push(value.slice(2))
      else if (Array.isArray(value)) for (const item of value) collect(item)
      else if (value !== null && typeof value === "object") for (const item of Object.values(value)) collect(item)
    }
    const exportsValue = (JSON.parse(manifest) as { exports?: unknown }).exports
    if (exportsValue !== null && typeof exportsValue === "object" && !Array.isArray(exportsValue)) {
      const record = exportsValue as Record<string, unknown>
      collect(record["."])
      collect(record["./server"])
      collect(record["./rpc"])
    } else {
      collect(exportsValue)
    }
    for (const target of targets) {
      await add(path.resolve(root, target), target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
    }
  }
  files.sort((left, right) => left.relative.localeCompare(right.relative))
  const signature = stableHash(JSON.stringify(files), 64)
  const cached = localSourceHashCache.get(root)
  if (cached?.signature === signature) return cached.hash
  const content = await Promise.all(
    files.map(async (file) => ({ relative: file.relative, mode: file.mode, content: await readFile(path.join(root, file.relative), "base64") })),
  )
  const hash = stableHash(JSON.stringify(content), 64)
  localSourceHashCache.set(root, { signature, hash })
  return hash
}

function normalizeAgent(agent: unknown): Record<string, unknown> {
  const value = agent as Record<string, unknown>
  const permissions = Array.isArray(value.permissions) ? value.permissions : undefined
  if (!permissions) return value
  const seen = new Set<string>()
  return {
    ...value,
    permissions: permissions.filter((permission) => {
      const key = stableJson(permission)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }),
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export type OpenCodePluginContext = Parameters<Parameters<typeof PluginType.define>[0]["setup"]>[0]

export interface NativeSession {
  readonly id: string
  readonly location: { readonly directory: string }
  readonly time: { readonly busy?: number; readonly idle?: number }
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
  validateAgent(name: string, directory?: string): Promise<NativeAgentInfo>
  waitForAgent(name: string, directory: string, timeoutMs: number): Promise<NativeAgentInfo>
  createSession(input: {
    jobID: string
    title: string
    directory: string
    agent: string
    attempt: number
    readOnlyReview?: true
  }): Promise<NativeSession>
  ensureLocation(directory: string): Promise<void>
  executionConfig(directory: string, expected?: string): Promise<string>
  trustedContext(directory: string): Promise<TrustedContextSnapshot>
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

  async validateAgent(name: string, directory?: string): Promise<NativeAgentInfo> {
    const result = await this.ctx.agent.get({
      agentID: name as never,
      ...(directory === undefined ? {} : { location: { directory } }),
    })
    const agent = result.data as unknown as Agent.Info
    if (!agent) throw new Error(`Native agent "${name}" was not found`)
    if (agent.hidden) throw new Error(`Native agent "${name}" is hidden and cannot be dispatched`)
    if (agent.mode === "subagent") throw new Error(`Native agent "${name}" is a subagent; use a primary or all-mode agent`)
    return { id: agent.id, name: agent.name, mode: agent.mode, hidden: agent.hidden }
  }

  async waitForAgent(name: string, directory: string, timeoutMs: number): Promise<NativeAgentInfo> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        return await this.validateAgent(name, directory)
      } catch (error) {
        const missing = isAgentNotFoundError(error) || /agent.*not found/iu.test(errorText(error))
        if (!missing) throw error
        if (Date.now() >= deadline) {
          throw new Error(`Native agent "${name}" was not available at the worktree location ${directory}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }

  async createSession(input: {
    jobID: string
    title: string
    directory: string
    agent: string
    attempt: number
    readOnlyReview?: true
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
        { action: "edit", resource: ".taskfeed.yaml", effect: "deny" },
        { action: "edit", resource: ".taskfeed/**", effect: "deny" },
        ...(input.readOnlyReview ? ["edit", "shell", "bash", "subagent", "task", "codemode"].map((action) =>
          ({ action, resource: "*", effect: "deny" as const })) : []),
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

  async executionConfig(directory: string, expected?: string): Promise<string> {
    return await hashExecutionConfig(directory, expected)
  }

  async trustedContext(directory: string): Promise<TrustedContextSnapshot> {
    const [agents, plugins, config] = await Promise.all([
      this.ctx.agent.list({ location: { directory } }),
      this.ctx.plugin.list({ location: { directory } }),
      executionConfigDigests(directory),
    ])
    const pluginEntries = await Promise.all(
      plugins.data.map(async (plugin) => {
        const source = plugin.source
        const id = plugin.id ?? `${source.type}:${source.type === "local" ? path.basename(source.path)
          : source.type === "package" ? source.target : "plugin"}`
        const digest = (value: unknown) => stableHash(stableJson({ source: value }), 64)
        if (source.type === "package") {
          const { outdated: _outdated, updating: _updating, ...resolved } = source
          const flowgraph = /^@alvarolorentedev\/opencode-flowgraph(?:@[^/]+)?$/u.test(source.target) && id === "flowgraph"
          const aliases = [
            digest(resolved), digest({ ...resolved, outdated: true }),
            digest({ ...resolved, updating: true }), digest({ ...resolved, outdated: true, updating: true }),
          ]
          return { id, hash: digest(flowgraph ? { type: source.type, target: source.target } : resolved), aliases, compatibleRuntime: flowgraph }
        }
        if (source.type === "local") {
          const content = await hashLocalSource(source.path)
          const relative = path.relative(directory, source.path)
          const entry = relative && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)
            ? `project:${relative}` : source.path
          return {
            id, hash: digest({ type: source.type, entry, content }),
            aliases: [digest({ type: source.type, content })],
          }
        }
        return { id, hash: digest(source), aliases: [] }
      }),
    )
    return {
      agents: Object.fromEntries(
        agents.data
          .map((agent) => [agent.id, stableHash(stableJson(normalizeAgent(agent)), 64)] as const)
          .sort(([left], [right]) => left.localeCompare(right)),
      ),
      plugins: Object.fromEntries(pluginEntries.map(({ id, hash }) => [id, hash])),
      pluginAliases: Object.fromEntries(pluginEntries.map(({ id, aliases }) => [id, aliases])),
      compatibleRuntimePlugins: pluginEntries.filter((entry) => entry.compatibleRuntime).map(({ id }) => id),
      ...config,
      agentDefinitions: Object.fromEntries(
        agents.data.map((agent) => [agent.id, normalizeAgent(agent)]),
      ),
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
