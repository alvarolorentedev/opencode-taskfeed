import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { stateDirectory } from "../storage/database.js"
import { stableHash } from "../util/ids.js"
import { CommandFailure, ExecaCommandRunner, type CommandRunner } from "../util/process.js"

export interface ProjectIdentity {
  readonly kind: "git" | "directory"
  /** Stable Taskfeed project key, independent of host-provided project IDs. */
  readonly key: string
  /** Canonical main checkout (Git's main worktree), used for config and state identity. */
  readonly canonical: string
  /** Canonical Git common directory shared by the main checkout and all linked worktrees. */
  readonly commonDir: string | null
}

export function projectKeyFor(canonical: string, commonDir: string | null = null): string {
  return commonDir
    ? stableHash(`taskfeed:project:git\0${canonical}\0${commonDir}`, 40)
    : stableHash(`taskfeed:project:directory\0${canonical}`, 40)
}

export function legacyProjectKeyFor(id: string, canonical: string): string {
  return stableHash(`${id}\0${canonical}`, 40)
}

async function gitValue(runner: CommandRunner, cwd: string, args: readonly string[]): Promise<string | undefined> {
  const result = await runner.run("git", args, { cwd, timeoutMs: 10_000 })
  if (result.truncated) throw new CommandFailure(result)
  return result.exitCode === 0 ? result.stdout.trim() : undefined
}

export async function gitCommonDir(runner: CommandRunner, directory: string): Promise<string | undefined> {
  let input: string
  try { input = await realpath(directory) } catch { return undefined }
  const common = await gitValue(runner, input, ["rev-parse", "--git-common-dir"])
  if (!common) return undefined
  try { return await realpath(path.resolve(input, common)) } catch { return undefined }
}

export async function isWorktreeRoot(directory: string, runner: CommandRunner): Promise<boolean> {
  let input: string
  try { input = await realpath(directory) } catch { return false }
  const top = await gitValue(runner, input, ["rev-parse", "--show-toplevel"])
  if (!top) return false
  return await realpath(top).catch(() => "") === input
}

async function mainWorktree(runner: CommandRunner, cwd: string, commonDir: string): Promise<string> {
  const raw = await gitValue(runner, cwd, ["worktree", "list", "--porcelain", "-z"])
  const first = raw?.split("\0\0")[0]
  const line = first?.split("\0")[0]
  if (!line?.startsWith("worktree ")) {
    throw new Error("Taskfeed could not resolve the Git main worktree for this checkout")
  }
  const root = await realpath(line.slice("worktree ".length))
  if (await gitCommonDir(runner, root) !== commonDir) {
    throw new Error("Taskfeed could not confirm the Git main worktree matches this checkout")
  }
  return root
}

export async function resolveProjectIdentity(input: {
  directory: string
  runner: CommandRunner
}): Promise<ProjectIdentity> {
  const requested = await realpath(input.directory)
  const top = await gitValue(input.runner, requested, ["rev-parse", "--show-toplevel"])
  if (top) {
    const topLevel = await realpath(top)
    const common = await gitValue(input.runner, requested, ["rev-parse", "--git-common-dir"])
    if (!common) throw new Error("Taskfeed could not resolve the canonical Git common directory")
    const commonDir = await realpath(path.resolve(requested, common))
    const canonical = await mainWorktree(input.runner, topLevel, commonDir)
    return { kind: "git", key: projectKeyFor(canonical, commonDir), canonical, commonDir }
  }
  // Non-Git directories keep normalized filesystem identity without host-provided ids or paths.
  return { kind: "directory", key: projectKeyFor(requested), canonical: requested, commonDir: null }
}

function bodyWorkspaceDirectories(body: unknown): string[] {
  if (typeof body !== "object" || body === null) return []
  const value = body as Record<string, unknown>
  const context = value.context as Record<string, unknown> | undefined
  const workspace = (context?.workspace ?? value.workspace) as { directory?: unknown } | undefined
  return typeof workspace?.directory === "string" ? [workspace.directory] : []
}

/**
 * Existing state may be stored under the old key that included the host project ID.
 * Include raw and normalized path aliases, then inspect existing jobs whose workspace
 * belongs to this Git common directory so a previous host ID cannot hide the bucket.
 */
export async function legacyProjectKeyCandidates(input: {
  id?: string
  paths: readonly string[]
  runner?: CommandRunner
  filename?: string
  identity?: ProjectIdentity
  directory?: string
}): Promise<string[]> {
  const keys = new Set<string>()
  const paths = input.paths.filter(Boolean)
  if (input.id) {
    for (const value of paths) {
      keys.add(legacyProjectKeyFor(input.id, value))
      try { keys.add(legacyProjectKeyFor(input.id, await realpath(value))) } catch {}
    }
  }
  const filename = input.filename ?? path.join(stateDirectory(), "v4.sqlite")
  const runner = input.runner ?? new ExecaCommandRunner()
  let identity = input.identity
  if (!identity) {
    const directory = input.directory ?? paths.find((value) => existsSync(value))
    if (directory) {
      try { identity = await resolveProjectIdentity({ directory, runner }) } catch {}
    }
  }
  const commonDir = identity?.commonDir ?? undefined
  if (existsSync(filename)) {
    const db = new DatabaseSync(filename)
    try {
      db.exec("PRAGMA busy_timeout=3000;")
      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name)),
      )
      if (tables.has("jobs") && commonDir) {
        const workspaces = new Map<string, Set<string>>()
        for (const row of db.prepare("SELECT project, body FROM jobs").all()) {
          const key = String(row.project)
          let body: unknown
          try { body = JSON.parse(String(row.body)) } catch { continue }
          for (const directory of bodyWorkspaceDirectories(body)) {
            const set = workspaces.get(key) ?? new Set<string>()
            set.add(directory)
            workspaces.set(key, set)
          }
        }
        for (const [key, directories] of workspaces) {
          for (const directory of directories) {
            if (await gitCommonDir(runner, directory) === commonDir) {
              keys.add(key)
              break
            }
          }
        }
      }
    } finally {
      db.close()
    }
  }
  if (identity) keys.delete(identity.key)
  return [...keys].sort()
}
