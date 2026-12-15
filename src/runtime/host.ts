import type { ExecutionHost } from "../executors/provider.js"
import { uuid } from "../util/ids.js"

const hostInstance = uuid()
const HARNESS = /^[a-z0-9][a-z0-9._-]{0,99}$/u

export interface TaskfeedHostContext {
  readonly harness: string
  readonly instance?: string
  readonly connection?: string
  readonly location: {
    readonly directory: string
    readonly project: {
      readonly id: string
      readonly canonical: string
    }
  }
  readonly globalConcurrency?: number
}

interface HostRegistration {
  readonly harness?: unknown
  readonly instance?: string
  readonly connection?: string
  readonly app?: { readonly name?: unknown }
}

export function normalizeHarness(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return HARNESS.test(raw) ? raw : "opencode"
}

/** Harness type comes from host registration/app identity; there is no harness setting in Taskfeed config. */
export function hostExecutionIdentity(registration: HostRegistration): ExecutionHost {
  const harness = normalizeHarness(registration.harness ?? registration.app?.name)
  const instance = typeof registration.instance === "string" && registration.instance.length > 0
    ? registration.instance
    : hostInstance
  return {
    harness,
    instance,
    ...(typeof registration.connection === "string" && registration.connection.length > 0
      ? { connection: registration.connection }
      : {}),
  }
}
