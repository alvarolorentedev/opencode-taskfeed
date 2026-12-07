import { lstat, readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { ExecutionContext } from "../../core/types.js"
import { stableHash } from "../../util/ids.js"
import { PLUGIN_ID, PLUGIN_NAME } from "../../version.js"

export interface TrustedContextSnapshot extends Omit<ExecutionContext, "workflowHash"> {
  readonly agentDefinitions?: Readonly<Record<string, unknown>>
}

export function contextDigests(snapshot: TrustedContextSnapshot): Omit<ExecutionContext, "workflowHash"> {
  return { agents: snapshot.agents, plugins: executionPluginDigests(snapshot.plugins), configHash: snapshot.configHash }
}

/** Taskfeed owns orchestration, not the policy of the job it admitted. */
export function executionPluginDigests(plugins: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(plugins).filter(([id]) => {
    const packageID = id.startsWith("package:") ? id.slice("package:".length) : id
    return id !== PLUGIN_ID && packageID !== PLUGIN_NAME && !packageID.startsWith(`${PLUGIN_NAME}@`)
  }))
}

export interface TrustedContextProvider {
  snapshot(directory: string): Promise<TrustedContextSnapshot>
  configSnapshot(directory: string): Promise<string>
}

export function changedKeys(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): string[] {
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)])
  return [...keys].filter((key) => expected[key] !== actual[key])
}

export function trustedAgentsKey(projectKey: string, context?: ExecutionContext): string {
  const digest = context ? `/${stableHash(JSON.stringify(Object.entries(context.agents).sort()), 64)}` : ""
  return `${projectKey}/trusted-agents${digest}`
}

/** Hashes project-controlled executable policy before a worktree location is activated. */
export async function hashExecutionConfig(directory: string): Promise<string> {
  const entries: Array<{ path: string; kind: string; mode: number; value: string }> = []
  let bytes = 0
  let count = 0
  const addFile = async (file: string, relative: string) => {
    const info = await lstat(file)
    if (info.isSymbolicLink()) throw new Error(`Execution policy symlinks are not supported: ${relative}`)
    if (!info.isFile()) throw new Error(`Unsupported execution policy file: ${relative}`)
    if (info.size > 2 * 1024 * 1024) throw new Error(`Execution policy file is too large: ${relative}`)
    bytes += info.size
    count++
    if (bytes > 16 * 1024 * 1024 || count > 2_000) throw new Error("Execution policy tree is too large to verify")
    entries.push({ path: relative, kind: "file", mode: info.mode & 0o777, value: await readFile(file, "base64") })
  }
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const file = path.join(directory, name)
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
      throw error
    })
    if (info) await addFile(file, name)
  }
  const root = path.join(directory, ".opencode")
  const rootInfo = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
    throw error
  })
  const visit = async (current: string, relative: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue
      const file = path.join(current, entry.name)
      const child = relative ? `${relative}/${entry.name}` : entry.name
      const info = await lstat(file)
      if (info.isSymbolicLink()) {
        throw new Error(`Execution policy symlinks are not supported: ${child}`)
      } else if (info.isDirectory()) {
        await visit(file, child)
      } else if (info.isFile()) {
        if (info.size > 2 * 1024 * 1024) throw new Error(`Execution policy file is too large: ${child}`)
        bytes += info.size
        count++
        if (bytes > 16 * 1024 * 1024 || count > 2_000) throw new Error("Execution policy tree is too large to verify")
        entries.push({ path: child, kind: "file", mode: info.mode & 0o777, value: await readFile(file, "base64") })
      } else {
        throw new Error(`Unsupported execution policy entry: ${child}`)
      }
    }
  }
  if (rootInfo) {
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error(".opencode must be a real directory")
    await visit(root, ".opencode")
  }
  entries.sort((left, right) => left.path.localeCompare(right.path))
  return stableHash(JSON.stringify(entries), 64)
}

export interface AgentEditorLike {
  list(): readonly unknown[]
  get(id: string): unknown
  update(id: string, update: (agent: Record<string, unknown>) => void): void
  remove(id: string): void
}

function idOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined
  const id = (value as Record<string, unknown>).id
  return typeof id === "string" ? id : undefined
}

/**
 * Replaces every resolved agent with the canonical definition, materializes a
 * canonical agent that the worktree location did not discover, and removes
 * agents that do not exist canonically. Definitions come from the trusted
 * canonical snapshot; the worktree never supplies this policy.
 */
export function applyTrustedAgents(
  editor: AgentEditorLike,
  definitions: Readonly<Record<string, unknown>>,
): void {
  const allowed = new Set(Object.keys(definitions))
  for (const agent of editor.list()) {
    const id = idOf(agent)
    if (id && !allowed.has(id)) editor.remove(id)
  }
  for (const id of allowed) {
    const definition = definitions[id]
    if (definition === null || typeof definition !== "object" || Array.isArray(definition)) continue
    editor.update(id, (agent) => {
      for (const key of Object.keys(agent)) {
        if (!(key in (definition as Record<string, unknown>))) delete agent[key]
      }
      Object.assign(agent, definition)
    })
  }
}
