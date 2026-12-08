import { Plugin } from "@opencode/plugin"
import { ConsoleLogger } from "./util/logger.js"
import { registerServerCommands } from "./runtime/server-commands.js"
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

    service = await TaskfeedService.create({
      ctx,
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
      dispatch: async (input) => await current.requestControl({ action: "dispatch", jobID: input.jobID }),
      cancel: async (input) => await current.requestControl({ action: "cancel", jobID: input.jobID }),
      retry: async (input) =>
        await current.requestControl({
          action: "retry",
          jobID: input.jobID,
          ...(input.refreshExecutionPolicy ? { refreshExecutionPolicy: true } : {}),
          ...(input.authorizeExtraAttempt === undefined
            ? {}
            : { authorizeExtraAttempt: input.authorizeExtraAttempt }),
        }),
      continueJob: async (input) => await current.requestControl({ action: "resume_job", jobID: input.jobID }),
      adoptCandidate: async (input) => await current.adoptCandidate(input),
      recover: async (input) => await current.requestControl({ action: "recover", jobID: input.jobID }),
      recoverOrphan: async (input) =>
        await current.requestControl({ action: "recover_orphan", jobID: input.jobID }),
      deleteJob: async (input) => await current.deleteJob(input.jobID, input.authorizeAmbiguous === true),
      maintenance: async () => await current.maintenance(),
      maintenanceAction: async (input) =>
        await current.maintenanceAction({
          kind: input.kind,
          id: input.id,
          ...(input.authorizeAmbiguous === undefined
            ? {}
            : { authorizeAmbiguous: input.authorizeAmbiguous }),
        }),
      reset: async (input) => await current.reset(input.dryRun),
      reEnqueue: async (input) => await current.reEnqueue(input.issueNumber),
      cleanupWorkspace: async (input) =>
        await current.requestControl({ action: "cleanup_workspace", jobID: input.jobID }),
      pauseWorkflow: async (input) =>
        await current.requestControl({ action: "pause_workflow", jobID: input.jobID }),
      resumeWorkflow: async (input) =>
        await current.requestControl({ action: "resume_workflow", jobID: input.jobID }),
    })
    emitChanged = async (data) => {
      await rpcRegistration.events.emit("changed" as never, data as never)
    }
    disposeRpc = async () => {
      await rpcRegistration.dispose()
    }

    await ctx.session.hook("experimental.idle", async (event) => {
      try {
        current.bridge.recordIdle(
          event.sessionID,
          event.background.map((item) => item.kind),
        )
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
