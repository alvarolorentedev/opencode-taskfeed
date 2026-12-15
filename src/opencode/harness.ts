import {
  SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION,
  isNativeHarnessAdapter,
  type NativeHarnessAdapter,
} from "../executors/native/harness.js"
import { readTaskfeedMetadata } from "../executors/native/metadata.js"
import type { Logger } from "../util/logger.js"
import type { OpenCodePluginContext } from "./bridge.js"

type Importer = (specifier: string) => Promise<unknown>

async function defaultImport(specifier: string): Promise<unknown> {
  return await import(specifier)
}

/**
 * Legacy Taskfeed sessions carry nested `metadata.taskfeed`, while shared
 * adapters write flat `taskfeed.*` string metadata. Verify legacy sessions
 * through the host connection when the shared adapter cannot match flat keys.
 */
function compatibleWithLegacySessions(
  adapter: NativeHarnessAdapter,
  ctx: OpenCodePluginContext,
): NativeHarnessAdapter {
  const recoverSession: NativeHarnessAdapter["recoverSession"] = async (input) => {
    const state = await adapter.recoverSession(input)
    if (state !== "unknown") return state
    try {
      const raw = await ctx.session.get({ sessionID: input.ref as never }) as unknown
      const session = raw as {
        id?: unknown
        parentID?: unknown
        location?: { directory?: unknown }
        metadata?: Record<string, unknown>
      }
      if (session.id !== input.ref) return state
      if (session.parentID !== input.parent) return state
      const workspace = input.workspace ?? ctx.location?.directory
      if (workspace !== undefined && session.location?.directory !== workspace) return state
      const nested = session.metadata?.taskfeed
      if (!nested || typeof nested !== "object" || Array.isArray(nested)) return state
      const legacy = readTaskfeedMetadata(session.metadata)
      if (!legacy) return state
      for (const [key, value] of Object.entries(input.metadata)) {
        const expected = key === "taskfeed.managed"
          ? legacy.managed === undefined ? undefined : String(legacy.managed)
          : key === "taskfeed.jobID"
            ? legacy.jobID
            : key === "taskfeed.attempt"
              ? legacy.attempt === undefined ? undefined : String(legacy.attempt)
              : key === "taskfeed.executionID"
                ? legacy.executionID
                : key === "taskfeed.kind"
                  ? legacy.kind
                  : undefined
        if (key === "taskfeed.kind" && legacy.kind === undefined) continue
        if (expected === undefined || expected !== value) return state
      }
      return "created"
    } catch {
      return state
    }
  }
  return {
    capabilities: adapter.capabilities,
    ...(adapter.reserveSessionRef ? { reserveSessionRef: () => adapter.reserveSessionRef!() } : {}),
    recoverSession,
    listAgents: () => adapter.listAgents(),
    resolveAgent: (agentRef) => adapter.resolveAgent(agentRef),
    createSession: (input) => adapter.createSession(input),
    submit: (input) => adapter.submit(input),
    inspect: (session) => adapter.inspect(session),
    pendingPermissions: (session) => adapter.pendingPermissions(session),
    cancel: (session) => adapter.cancel(session),
    submissionState: (session, submission) => adapter.submissionState(session, submission),
    ...(adapter.observeSessionChanges
      ? { observeSessionChanges: (listener: (session: string) => void) => adapter.observeSessionChanges!(listener) }
      : {}),
  }
}

/**
 * Load the host-provided shared OpenCode adapter from the optional FlowGraph
 * package. Missing or incompatible versions fall back to Taskfeed's existing
 * OpenCode bridge so single-agent mode keeps working without FlowGraph.
 */
export async function loadOpenCodeHarnessAdapter(
  ctx: OpenCodePluginContext,
  logger: Logger,
  importer: Importer = defaultImport,
): Promise<NativeHarnessAdapter | undefined> {
  try {
    const contract = await importer("@alvarolorentedev/opencode-flowgraph/harness") as {
      NATIVE_HARNESS_CONTRACT_VERSION?: unknown
    }
    if (contract.NATIVE_HARNESS_CONTRACT_VERSION !== SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION) {
      logger.warn("Unsupported FlowGraph native harness contract; using the native OpenCode bridge", {
        supported: SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION,
        received: String(contract.NATIVE_HARNESS_CONTRACT_VERSION),
      })
      return undefined
    }
    const entry = await importer("@alvarolorentedev/opencode-flowgraph/harness/opencode") as {
      createOpenCodeHarnessAdapter?: (input: { connection: unknown }) => unknown
    }
    if (typeof entry.createOpenCodeHarnessAdapter !== "function") {
      logger.warn("FlowGraph does not export the OpenCode native harness adapter; using the native OpenCode bridge")
      return undefined
    }
    const adapter = entry.createOpenCodeHarnessAdapter({ connection: ctx })
    if (!isNativeHarnessAdapter(adapter)) {
      logger.warn("FlowGraph returned an incompatible OpenCode native harness adapter; using the native OpenCode bridge")
      return undefined
    }
    logger.debug("Loaded shared FlowGraph OpenCode native harness adapter", {
      contract: SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION,
      adapter: adapter.capabilities.id,
    })
    return compatibleWithLegacySessions(adapter, ctx)
  } catch (error) {
    logger.debug("FlowGraph shared native harness adapter is unavailable; using the native OpenCode bridge", {
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}
