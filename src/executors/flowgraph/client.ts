import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { RpcClient } from "@opencode/client/promise"
import { FlowgraphRpc, type FlowgraphRpcDefinition } from "./rpc.js"

export type FlowgraphClient = RpcClient<FlowgraphRpcDefinition>

/**
 * The plugin context RPC is pinned to its own location. Flowgraph must be
 * invoked at the worktree location, so use the public client and the local
 * OpenCode service registration. This never starts a new service.
 */
export async function createFlowgraphClient(openCodeVersion: string): Promise<FlowgraphClient> {
  const endpoint = await Service.discover({
    version: (value) => value === openCodeVersion || value.startsWith(`${openCodeVersion.split(".")[0]}.`),
  })
  if (!endpoint) {
    throw new Error(
      "Flowgraph location routing requires a discoverable OpenCode service registration; the embedded/standalone server has no public location-preserving RPC endpoint",
    )
  }
  const client = OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
  })
  return client.rpc(FlowgraphRpc)
}
