import type { OpenCodePluginContext } from "../executors/native/bridge.js"
import type { ExecutionHost } from "../executors/provider.js"
import { uuid } from "../util/ids.js"

const hostInstance = uuid()

/** Harness type comes from host registration/app identity; there is no harness setting in Taskfeed config. */
export function hostExecutionIdentity(ctx: OpenCodePluginContext): ExecutionHost {
  const app = (ctx as unknown as { app?: { name?: unknown } }).app
  const raw = typeof app?.name === "string" ? app.name.trim().toLowerCase() : ""
  const harness = /^[a-z0-9][a-z0-9._-]{0,99}$/u.test(raw) ? raw : "opencode"
  return { harness, instance: hostInstance }
}
