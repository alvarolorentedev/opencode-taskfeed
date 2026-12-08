import type { ConfigState, LoadedConfig } from "../config/load.js"
import type { DeliveryPort, Executor, Publisher, WorkSource, WorkspaceProvider } from "../core/ports.js"

export interface ReadyBackends {
  readonly config: LoadedConfig
  readonly source: WorkSource
  readonly executors: Readonly<Record<"agent" | "workflow", Executor>>
  readonly workspace: WorkspaceProvider
  readonly publisher: Publisher
  readonly delivery?: DeliveryPort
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
