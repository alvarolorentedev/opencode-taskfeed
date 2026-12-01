import type { RpcClient } from "@opencode/client/promise"
import {
  GlobalCapacitySchema,
  ProjectOverviewSchema,
  type GlobalCapacity,
  type ProjectOverview,
  type ProjectRef,
} from "../project-contract.js"
import type { TaskfeedRpcDefinition } from "../rpc.js"
import { withRequestTimeout } from "./request.js"

const REQUEST_TIMEOUT_MS = 12_000

export async function loadProjectOverview(input: {
  rpc: RpcClient<TaskfeedRpcDefinition>
  project: ProjectRef
  signal: AbortSignal
}): Promise<ProjectOverview> {
  const value = await withRequestTimeout(input.signal, REQUEST_TIMEOUT_MS, (signal) =>
    input.rpc.getProjectOverview(
      {},
      { location: { directory: input.project.canonical }, signal },
    ),
  )
  return ProjectOverviewSchema.parse(value)
}

export async function loadGlobalCapacity(input: {
  rpc: RpcClient<TaskfeedRpcDefinition>
  anchorDirectory: string
  signal: AbortSignal
}): Promise<GlobalCapacity> {
  const value = await withRequestTimeout(input.signal, REQUEST_TIMEOUT_MS, (signal) =>
    input.rpc.getGlobalCapacity({}, { location: { directory: input.anchorDirectory }, signal }),
  )
  return GlobalCapacitySchema.parse(value)
}
