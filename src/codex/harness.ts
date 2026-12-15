import { promises as fs } from "node:fs"
import path from "node:path"
import {
  SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION,
  isNativeHarnessAdapter,
  type CloseableHarnessAdapter,
  type NativeHarnessAdapter,
} from "../executors/native/harness.js"
import { stableHash } from "../util/ids.js"

type Importer = (specifier: string) => Promise<unknown>

async function defaultImport(specifier: string): Promise<unknown> {
  if (specifier === "@alvarolorentedev/opencode-flowgraph/harness") {
    return await import("@alvarolorentedev/opencode-flowgraph/harness")
  }
  if (specifier === "@alvarolorentedev/opencode-flowgraph/harness/codex") {
    return await import("@alvarolorentedev/opencode-flowgraph/harness/codex")
  }
  throw new Error(`Unsupported FlowGraph module specifier: ${specifier}`)
}

export interface CodexHarnessPaths {
  readonly protectedStateDirectory: string
  readonly sessionDirectory: string
}

export function codexHarnessPaths(input: {
  readonly codexHome: string
  readonly canonicalDirectory: string
  readonly workspace: string
}): CodexHarnessPaths {
  const protectedStateDirectory = path.join(input.codexHome, "taskfeed")
  const key = stableHash(`${path.resolve(input.canonicalDirectory)}\u0000${path.resolve(input.workspace)}`, 32)
  return {
    protectedStateDirectory,
    sessionDirectory: path.join(protectedStateDirectory, "sessions", key),
  }
}

function containsPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

async function ensurePrivateStateRoot(codexHome: string, protectedStateDirectory: string): Promise<void> {
  await fs.mkdir(protectedStateDirectory, { recursive: true, mode: 0o700 })
  const info = await fs.lstat(protectedStateDirectory)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Taskfeed Codex state must be a real directory inside Codex's data folder.")
  }
  const [home, root] = await Promise.all([fs.realpath(codexHome), fs.realpath(protectedStateDirectory)])
  if (!containsPath(home, root)) {
    throw new Error("Taskfeed Codex state cannot leave Codex's data folder.")
  }
  await fs.chmod(root, 0o700)
}

export interface LoadCodexHarnessOptions {
  readonly workspace: string
  readonly canonicalDirectory: string
  readonly codex: string
  readonly codexHome: string
  readonly agentDirectory?: string
  readonly sessionDirectory?: string
  readonly protectedStateDirectory?: string
  readonly pluginID?: string
  readonly env?: NodeJS.ProcessEnv
  readonly importer?: Importer
}

/**
 * Loads the pinned FlowGraph Codex adapter for one workspace. Unlike OpenCode,
 * Codex integration is explicit: a missing or incompatible adapter fails closed.
 */
export async function loadCodexHarnessAdapter(options: LoadCodexHarnessOptions): Promise<CloseableHarnessAdapter> {
  const importer = options.importer ?? defaultImport
  let contract: { NATIVE_HARNESS_CONTRACT_VERSION?: unknown }
  try {
    contract = await importer("@alvarolorentedev/opencode-flowgraph/harness") as {
      NATIVE_HARNESS_CONTRACT_VERSION?: unknown
    }
  } catch (error) {
    throw new Error(`Taskfeed Codex integration requires @alvarolorentedev/opencode-flowgraph >=3.1.0: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (contract.NATIVE_HARNESS_CONTRACT_VERSION !== SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION) {
    throw new Error(
      `Taskfeed Codex integration requires FlowGraph native harness contract version ${SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION}, received ${String(contract.NATIVE_HARNESS_CONTRACT_VERSION)}. Upgrade @alvarolorentedev/opencode-flowgraph.`,
    )
  }
  let entry: { createCodexHarnessAdapter?: (input: Record<string, unknown>) => Promise<unknown> }
  try {
    entry = await importer("@alvarolorentedev/opencode-flowgraph/harness/codex") as typeof entry
  } catch (error) {
    throw new Error(`Taskfeed Codex integration could not load the shared Codex adapter: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof entry.createCodexHarnessAdapter !== "function") {
    throw new Error("FlowGraph does not export the Codex native harness adapter. Upgrade @alvarolorentedev/opencode-flowgraph.")
  }

  const workspace = path.resolve(options.workspace)
  const canonicalDirectory = path.resolve(options.canonicalDirectory)
  const codexHome = await fs.realpath(options.codexHome)
  const paths = codexHarnessPaths({ codexHome, canonicalDirectory, workspace })
  const protectedStateDirectory = options.protectedStateDirectory ?? paths.protectedStateDirectory
  const sessionDirectory = options.sessionDirectory ?? paths.sessionDirectory
  const protectedRoot = await fs.realpath(protectedStateDirectory).catch(() => protectedStateDirectory)
  if (!containsPath(codexHome, path.resolve(protectedRoot))) {
    throw new Error("Taskfeed Codex state must stay inside Codex's data folder.")
  }
  await ensurePrivateStateRoot(codexHome, protectedStateDirectory)
  const realProtected = await fs.realpath(protectedStateDirectory)
  const workspaceReal = await fs.realpath(workspace)
  if (containsPath(workspaceReal, realProtected)) {
    throw new Error("Taskfeed Codex state must stay outside the project worktree.")
  }
  if (typeof options.agentDirectory !== "string" || !containsPath(workspaceReal, path.resolve(workspace, options.agentDirectory))) {
    if (options.agentDirectory !== undefined) {
      throw new Error("Codex agent profiles must stay inside the project worktree.")
    }
  }
  if (!containsPath(realProtected, path.resolve(sessionDirectory))) {
    throw new Error("Taskfeed Codex sessions must stay inside Taskfeed's private Codex state directory.")
  }
  const pluginID = options.pluginID ?? process.env.TASKFEED_PLUGIN_ID ?? "taskfeed@taskfeed-alpha"
  const adapter = await entry.createCodexHarnessAdapter({
    workspace,
    agentDirectory: options.agentDirectory ?? path.join(workspace, ".codex", "agents"),
    sessionDirectory,
    protectedStateDirectory,
    codexHome,
    codex: options.codex,
    pluginID,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  if (!isNativeHarnessAdapter(adapter)) {
    throw new Error("FlowGraph returned an incompatible Codex native harness adapter.")
  }
  return adapter as CloseableHarnessAdapter & NativeHarnessAdapter
}

export interface CodexHarnessSourceOptions {
  readonly codex: string
  readonly codexHome: string
  readonly canonicalDirectory: string
  readonly pluginID?: string
  readonly env?: NodeJS.ProcessEnv
  readonly importer?: Importer
}

/** Per-workspace native harness source used by the Taskfeed runtime. */
export function createCodexHarnessSource(options: CodexHarnessSourceOptions) {
  return async (workspace: string): Promise<CloseableHarnessAdapter> =>
    await loadCodexHarnessAdapter({ ...options, workspace })
}
