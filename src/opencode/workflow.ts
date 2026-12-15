import { FlowgraphExecutor } from "../executors/flowgraph/executor.js"
import { FlowgraphLocation } from "../executors/flowgraph/location.js"
import { FlowgraphRpc } from "../executors/flowgraph/rpc.js"
import type { WorkflowProvider, WorkflowProviderFactory } from "../runtime/workflow.js"
import type { OpenCodePluginContext } from "./bridge.js"

export function flowgraphWorkflowFactory(ctx: OpenCodePluginContext): WorkflowProviderFactory {
  return (input): WorkflowProvider => {
    const location = new FlowgraphLocation(
      input.database, input.directory, ctx.rpc(FlowgraphRpc) as never, input.sessions,
    )
    const executor = new FlowgraphExecutor({
      client: location.client, sessions: input.sessions, logger: input.logger,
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
