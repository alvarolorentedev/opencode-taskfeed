import { FlowgraphExecutor } from "../executors/flowgraph/executor.js"
import { FlowgraphLocation } from "../executors/flowgraph/location.js"
import { FlowgraphRpc } from "../executors/flowgraph/rpc.js"
import type { NativeBridge } from "../executors/native/bridge.js"
import type { WorkflowProvider, WorkflowProviderFactory } from "../runtime/workflow.js"
import type { OpenCodePluginContext } from "./bridge.js"

export function flowgraphWorkflowFactory(ctx: OpenCodePluginContext, fallback?: NativeBridge): WorkflowProviderFactory {
  return (input): WorkflowProvider => {
    const sessions = input.sessions ?? fallback
    if (!sessions) throw new Error("OpenCode workflow execution requires the host session bridge")
    const location = new FlowgraphLocation(
      input.database, input.directory, ctx.rpc(FlowgraphRpc) as never, sessions,
    )
    const executor = new FlowgraphExecutor({
      client: location.client, sessions, logger: input.logger,
      canonicalDirectory: input.canonicalDirectory,
    })
    return {
      executor,
      run: (job, action) => location.run(job, action),
      start: () => location.start(),
      stop: async () => await location.stop(),
    }
  }
}
