import type { Stats } from "node:fs"
import { lstat, readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { ExecutionContext } from "../../core/types.js"
import { stableHash } from "../../util/ids.js"
import { PLUGIN_ID, PLUGIN_NAME } from "../../version.js"

export interface TrustedContextSnapshot extends Omit<ExecutionContext, "workflowHash"> {
  readonly legacyConfigHash?: string
  readonly pluginAliases?: Readonly<Record<string, readonly string[]>>
  readonly compatibleRuntimePlugins?: readonly string[]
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
  configSnapshot(directory: string, expected?: string): Promise<string>
}

export function policyDifferences(expected: TrustedContextSnapshot, actual: TrustedContextSnapshot): {
  config: boolean; agents: string[]; plugins: string[]
} {
  const policy = executionPluginDigests(actual.plugins)
  const plugins = executionPluginDigests(expected.plugins)
  const legacy = expected.configHash === actual.legacyConfigHash
  return {
    config: expected.configHash !== actual.configHash && expected.configHash !== actual.legacyConfigHash,
    agents: changedKeys(expected.agents, actual.agents),
    plugins: changedKeys(plugins, policy).filter((key) => {
      const pin = plugins[key]
      if (!pin) return true
      if (actual.pluginAliases?.[key]?.includes(pin)) return false
      // Legacy pins included runtime versions. Only the verified distribution can use this migration.
      return !(legacy && actual.compatibleRuntimePlugins?.includes(key))
    }),
  }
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

export function trustedAgentsReadyKey(projectKey: string, jobID: string): string {
  return `${projectKey}/trusted-agents-ready/${jobID}`
}

/** Hashes project-controlled executable policy before a worktree location is activated. */
export async function executionConfigDigests(directory: string): Promise<{ configHash: string; legacyConfigHash: string }> {
  const entries: Array<{ path: string; kind: string; mode: number; value: string }> = []
  let bytes = 0
  let count = 0
  const addFile = async (file: string, relative: string, info: Stats) => {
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
    if (info) await addFile(file, name, info)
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
      if (info.isDirectory()) await visit(file, child)
      else await addFile(file, child, info)
    }
  }
  if (rootInfo) {
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error(".opencode must be a real directory")
    await visit(root, ".opencode")
  }
  entries.sort((left, right) => left.path.localeCompare(right.path))
  const legacyConfigHash = stableHash(JSON.stringify(entries), 64)
  const policy = entries.flatMap(({ path: file, mode, value }) => {
    // OpenCode resolves agent definitions and Taskfeed checks the pinned registry before admission.
    if (/^\.opencode\/agents?\/.*\.md$/u.test(file)) return []
    if (/(?:^|\/)opencode\.jsonc?$/u.test(file)) {
      const content = Buffer.from(value, "base64").toString("utf8")
      const config = JSON.parse(content
        .replace(/"(?:[^"\\]|\\[\s\S])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu, (token) => token.startsWith("/") ? " " : token)
        .replace(/"(?:[^"\\]|\\[\s\S])*"|,\s*(?=[}\]])/gu, (token) => token.startsWith(",") ? "" : token))
      if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error(`Invalid OpenCode configuration: ${file}`)
      const { $schema: _schema, ...policy } = config as Record<string, unknown>
      return [{ file, value: JSON.stringify(Object.fromEntries(Object.keys(policy).sort().map((key) => [key, policy[key]]))) }]
    }
    return [{ file, mode: mode & 0o111, value }]
  })
  return { configHash: stableHash(JSON.stringify(policy), 64), legacyConfigHash }
}

export async function hashExecutionConfig(directory: string, expected?: string): Promise<string> {
  const { configHash, legacyConfigHash } = await executionConfigDigests(directory)
  return expected === legacyConfigHash ? legacyConfigHash : configHash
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
