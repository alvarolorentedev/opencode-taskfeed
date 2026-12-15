import { normalizeHarness, type TaskfeedHostContext } from "../runtime/host.js"
import type { OpenCodePluginContext } from "./bridge.js"

export function opencodeHost(ctx: OpenCodePluginContext): TaskfeedHostContext {
  const app = (ctx as unknown as { app?: { name?: unknown } }).app
  const globalConcurrency = (ctx as unknown as { options?: { globalConcurrency?: unknown } }).options?.globalConcurrency
  return {
    harness: normalizeHarness(app?.name),
    location: {
      directory: ctx.location.directory,
      project: {
        id: ctx.location.project.id,
        canonical: ctx.location.project.canonical,
      },
    },
    ...(typeof globalConcurrency === "number" ? { globalConcurrency } : {}),
  }
}
