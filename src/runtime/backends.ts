import type { ConfigState, LoadedConfig } from "../config/load.js"
import type { Executor, Publisher, WorkSource, WorkspaceProvider } from "../core/ports.js"
import type { CapacityRef, ExecutionContext } from "../core/types.js"

export interface ReadyBackends {
  readonly config: LoadedConfig
  readonly source: WorkSource
  readonly executors: Readonly<Record<"agent" | "workflow", Executor>>
  readonly workspace: WorkspaceProvider
  readonly publisher: Publisher
  refreshCanonicalAgents?(): Promise<void>
  prepareRefreshedContext?(input: {
    jobID: string
    directory: string
    context: ExecutionContext
    capacity: CapacityRef
    workflow: boolean
  }): Promise<void>
}

export type BackendsResult =
  | {
      readonly kind: "ready"
      readonly configState: ConfigState
      readonly backends: ReadyBackends
    }
  | {
      readonly kind: "unavailable"
      readonly configState: ConfigState
      readonly error?: string
    }

export interface BackendsProvider {
  get(): Promise<BackendsResult>
}
