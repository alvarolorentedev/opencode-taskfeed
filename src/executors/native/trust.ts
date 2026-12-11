import type { Stats } from "node:fs"
import { lstat, readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { ExecutionContext } from "../../core/types.js"
import { stableHash } from "../../util/ids.js"
import { PLUGIN_ID, PLUGIN_NAME } from "../../version.js"

export interface TrustedContextSnapshot extends ExecutionContext {}

export function contextDigests(snapshot: TrustedContextSnapshot): ExecutionContext {
  return { ...snapshot, plugins: executionPluginDigests(snapshot.plugins) }
}

/** Taskfeed owns orchestration, not the policy of the job it admitted. */
export function executionPluginDigests(plugins: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(plugins).filter(([id]) => {
    const packageID = id.startsWith("package:") ? id.slice("package:".length) : id
    return id !== PLUGIN_ID && packageID !== PLUGIN_NAME && !packageID.startsWith(`${PLUGIN_NAME}@`)
  }))
}

export interface TrustedContextProvider {
  snapshot(directory: string, previous?: ExecutionContext): Promise<TrustedContextSnapshot>
}

export function sameExecutionPolicy(expected: ExecutionContext, actual: ExecutionContext): boolean {
  return expected.configHash === actual.configHash &&
    sameDigests(expected.agents, actual.agents) &&
    sameDigests(executionPluginDigests(expected.plugins), executionPluginDigests(actual.plugins))
}

function sameDigests(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): boolean {
  return Object.keys(expected).length === Object.keys(actual).length &&
    Object.entries(expected).every(([key, digest]) => actual[key] === digest)
}

export function sameExecutionContext(expected: ExecutionContext, actual: ExecutionContext): boolean {
  return expected.workflowHash === actual.workflowHash && sameExecutionPolicy(expected, actual)
}

export async function authorizeExecutionContext(
  current: ExecutionContext,
  previous?: ExecutionContext,
  canonical?: () => Promise<ExecutionContext>,
): Promise<ExecutionContext> {
  if (!previous || sameExecutionContext(previous, current)) return current
  if (canonical && sameExecutionContext(await canonical(), current)) return current
  throw new Error("Worktree execution policy differs from both the previous execution and the canonical project")
}

/** Hashes project-controlled executable policy before a worktree location is activated. */
export async function executionConfigDigests(directory: string): Promise<{ configHash: string }> {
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
  const policy = entries.flatMap(({ path: file, mode, value }) => {
    // OpenCode resolves agent definitions and Taskfeed checks the pinned registry before admission.
    if (/^\.opencode\/agents?\/.*\.md$/u.test(file)) return []
    if (/(?:^|\/)opencode\.jsonc?$/u.test(file)) {
      const content = Buffer.from(value, "base64").toString("utf8")
      const config = JSON.parse(content
        .replace(/"(?:[^"\\]|\\[\s\S])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu, (token) => token.startsWith("/") ? " " : token)
        .replace(/"(?:[^"\\]|\\[\s\S])*"|,\s*(?=[}\]])/gu, (token) => token.startsWith(",") ? "" : token))
      if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error(`Invalid OpenCode configuration: ${file}`)
      // Slash commands are user-invoked templates, not agent execution policy; Taskfeed never runs them.
      const { $schema: _schema, commands: _commands, ...policy } = config as Record<string, unknown>
      return [{ file, value: JSON.stringify(Object.fromEntries(Object.keys(policy).sort().map((key) => [key, policy[key]]))) }]
    }
    return [{ file, mode: mode & 0o111, value }]
  })
  return { configHash: stableHash(JSON.stringify(policy), 64) }
}
