import { Plugin } from "@opencode/plugin"
import { ConsoleLogger } from "./util/logger.js"
import { OpenCodeNativeBridge } from "./opencode/bridge.js"
import { registerServerCommands } from "./opencode/commands.js"
import { loadOpenCodeHarnessAdapter } from "./opencode/harness.js"
import { opencodeHost } from "./opencode/host.js"
import { flowgraphWorkflowFactory } from "./opencode/workflow.js"
import { TaskfeedRpc } from "./rpc.js"
import { TaskfeedService } from "./runtime/service.js"
import { PLUGIN_ID, PLUGIN_NAME, PLUGIN_VERSION } from "./version.js"

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const logger = new ConsoleLogger()
    let emitChanged: ((data: { at: number }) => Promise<void>) | undefined
    let service: TaskfeedService | undefined
    let disposeRpc: (() => Promise<void>) | undefined

    const bridge = new OpenCodeNativeBridge(ctx, logger)
    const harness = await loadOpenCodeHarnessAdapter(ctx, logger)
    service = await TaskfeedService.create({
      host: opencodeHost(ctx),
      agent: harness ?? bridge,
      sessions: bridge,
      worktree: ctx.worktree,
      workflow: flowgraphWorkflowFactory(ctx, bridge),
      logger,
      onChange: async () => {
        await emitChanged?.({ at: Date.now() })
      },
    })
    const current = service

    const rpcRegistration = await ctx.rpc.register(TaskfeedRpc, {
      inspectProject: async (input) => await current.inspectProject(input),
      getProjectOverview: async (_input, call) => {
        try {
          return await current.projectOverview()
        } catch {
          return call.error("unavailable", "Taskfeed project state is unavailable", {})
        }
      },
      getGlobalCapacity: async (_input, call) => {
        try {
          return await current.globalCapacity()
        } catch {
          return call.error("unavailable", "Taskfeed global capacity is unavailable", {})
        }
      },
      getSnapshot: async () => await current.snapshot(),
      setAutomation: async (input) => await current.setEnabled(input.enabled),
      setPaused: async (input) => await current.setPaused(input.paused),
      refresh: async () => await current.refresh(),
      cancel: async (input) => await current.requestControl({ action: "cancel", jobID: input.jobID }),
      retry: async (input) => await current.requestControl({ action: "retry", jobID: input.jobID }),
      adoptCandidate: async (input) => await current.adoptCandidate(input),
      archiveJob: async (input) => await current.archiveJob(input.jobID),
      deleteJob: async (input) => await current.deleteJob(input),
      assessOrphan: async (input) => await current.assessOrphan(input),
      recoverOrphan: async (input) => await current.recoverOrphan(input),
      maintenance: async () => await current.maintenance(),
      reEnqueue: async (input) => await current.reEnqueue(input.issueNumber),
      cleanupWorkspace: async (input) =>
        await current.requestControl({ action: "cleanup_workspace", jobID: input.jobID }),
    })
    emitChanged = async (data) => {
      await rpcRegistration.events.emit("changed" as never, data as never)
    }
    disposeRpc = async () => {
      await rpcRegistration.dispose()
    }

    await ctx.session.hook("experimental.idle", async (event) => {
      try {
        current.bridge?.recordIdle(
          event.sessionID,
          event.background.map((item) => item.kind),
        )
        current.sessionIdle(event.sessionID)
      } catch (error) {
        logger.warn("could not record native idle state", {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })

    await registerServerCommands(ctx, current)

    await current.start()
    logger.info("Taskfeed loaded", { plugin: PLUGIN_NAME, version: PLUGIN_VERSION })

    return async () => {
      await disposeRpc?.()
      await current.stop()
    }
  },
})

export { TaskfeedRpc } from "./rpc.js"
export { TaskfeedService } from "./runtime/service.js"
