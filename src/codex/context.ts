import { constants as fsConstants, promises as fs } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const SANDBOX_STATE = "codex/sandbox-state"
export const SANDBOX_STATE_META = "codex/sandbox-state-meta"
export const SANDBOX_LAUNCHER = "codex/sandbox-launcher"

export const CODEX_MCP_CAPABILITIES = {
  tools: {},
  experimental: {
    [SANDBOX_STATE]: {},
    [SANDBOX_STATE_META]: {},
  },
} as const

type Message = Record<string, unknown>

export interface CodexProjectContext {
  readonly project: string
  readonly codex: string
  readonly codexHome: string
}

export type ResolvedCodexContext = CodexProjectContext

function record(value: unknown): Message | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined
}

/** Project identity comes only from Codex's trusted tool metadata, never from tool arguments. */
export function codexProjectContextFromToolParams(params: unknown): { projectPath: string; codexExecutable: string } {
  const metadata = record(record(params)?._meta)
  const state = record(metadata?.[SANDBOX_STATE] ?? metadata?.[SANDBOX_STATE_META])
  if (!state) {
    throw new Error("Taskfeed could not verify the open project. Update Codex CLI to version 0.172.0 or later and reopen the trusted project.")
  }
  const cwd = state.sandboxCwd
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new Error("Taskfeed could not read the open project path from Codex. Reopen the project in Codex and try again.")
  }
  let projectPath: string
  if (cwd.startsWith("file:")) {
    try {
      projectPath = fileURLToPath(cwd)
    } catch {
      throw new Error("Taskfeed received an unverified project path from Codex and stopped safely.")
    }
  } else {
    projectPath = path.normalize(cwd)
  }
  if (!path.isAbsolute(projectPath)) {
    throw new Error("Taskfeed received a non-absolute open project path from Codex and stopped safely.")
  }
  const launcher = record(metadata?.[SANDBOX_LAUNCHER])
  const codexExecutable = launcher?.codexExecutable
  if (typeof codexExecutable !== "string" || codexExecutable.length === 0) {
    throw new Error("Taskfeed could not verify the Codex executable from Codex metadata. Update Codex and reopen the project.")
  }
  if (!path.isAbsolute(codexExecutable)) {
    throw new Error("Taskfeed received a non-absolute Codex executable from Codex and stopped safely.")
  }
  return { projectPath, codexExecutable }
}

export function projectContextFromToolParams(params: unknown): { projectPath: string; codexExecutable: string } {
  return codexProjectContextFromToolParams(params)
}

export async function resolveCodexContext(
  params: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodexProjectContext> {
  const { projectPath, codexExecutable } = codexProjectContextFromToolParams(params)
  let project: string
  try {
    project = await fs.realpath(projectPath)
    if (!(await fs.stat(project)).isDirectory()) throw new Error("not a directory")
  } catch {
    throw new Error(`Taskfeed cannot find the open Codex project: ${projectPath}`)
  }
  let codex: string
  try {
    codex = await fs.realpath(codexExecutable)
  } catch {
    throw new Error(`Taskfeed cannot find the Codex executable: ${codexExecutable}`)
  }
  try {
    if (!(await fs.stat(codex)).isFile()) throw new Error("not a file")
    await fs.access(codex, fsConstants.X_OK)
  } catch {
    throw new Error(`The Codex executable is not executable: ${codex}`)
  }
  const configuredHome = path.resolve(env.CODEX_HOME ?? path.join(homedir(), ".codex"))
  let codexHome: string
  try {
    codexHome = await fs.realpath(configuredHome)
  } catch {
    throw new Error("Taskfeed cannot locate Codex's signed-in data folder. Start Codex once, sign in, and reopen the project.")
  }
  return { project, codex, codexHome }
}

export const resolveCodexProjectContext = resolveCodexContext
