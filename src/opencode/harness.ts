import {
  SUPPORTED_NATIVE_HARNESS_CONTRACT_VERSION,
  isNativeHarnessAdapter,
  type NativeHarnessAdapter,
} from "../executors/native/harness.js"
import type { Logger } from "../util/logger.js"
import type { OpenCodePluginContext } from "./bridge.js"

type Importer = (specifier: string) => Promise<unknown>

async function defaultImport(specifier: string): Promise<unknown> {
  return await import(specifier)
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
    return adapter
  } catch (error) {
    logger.debug("FlowGraph shared native harness adapter is unavailable; using the native OpenCode bridge", {
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}
