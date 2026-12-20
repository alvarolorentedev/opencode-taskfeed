import plugin from "@opencode/plugin"
import { WindowRuntime } from "./window.js"

export default plugin.defineWindow((ctx) => {
  const runtime = new WindowRuntime(ctx)
  runtime.register(ctx)
})
