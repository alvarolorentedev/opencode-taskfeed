import { Plugin } from "@opencode/plugin"
import { ConsoleLogger } from "./util/logger.js"
import { SERVER_STATUS_COMMAND } from "./commands.js"
import { TaskfeedRpc } from "./rpc.js"
import { TaskfeedService } from "./runtime/service.js"
import { PLUGIN_NAME, PLUGIN_VERSION } from "./version.js"

function summaryText(snapshot: Awaited<ReturnType<TaskfeedService["snapshot"]>>): string {
  const active = snapshot.jobs.filter((job) =>
    ["starting", "running", "awaiting_approval", "blocked", "paused"].includes(job.status),
  ).length
  const lines = [
    `Taskfeed ${PLUGIN_VERSION}`,
    `Project: ${snapshot.project.canonical}`,
    `Repository: ${snapshot.config.repository ?? "not configured"}`,
    `Automation: ${snapshot.scheduler.enabled ? "enabled" : "disabled"} · Scheduler: ${
      snapshot.scheduler.leader ? "owner" : "standby"
    }${snapshot.scheduler.paused ? " · paused" : ""}`,
    `Capacity: project ${snapshot.scheduler.running}/${snapshot.scheduler.concurrency} · global ${snapshot.scheduler.globalUsed}/${snapshot.scheduler.globalLimit}`,
    `Active jobs: ${active} · Total jobs: ${snapshot.jobs.length}`,
  ]
  if (snapshot.config.status !== "valid") lines.push(`Config: ${snapshot.config.error ?? snapshot.config.status}`)
  if (snapshot.scheduler.lastError) lines.push(`Last error: ${snapshot.scheduler.lastError}`)
  return lines.join("\n")
}

export default Plugin.define({
  id: "taskfeed",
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
          ...(input.authorizeExtraAttempt === undefined
            ? {}
            : { authorizeExtraAttempt: input.authorizeExtraAttempt }),
        }),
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

    await ctx.command.transform((editor) => {
      editor.add({
        name: SERVER_STATUS_COMMAND,
        description: "Show the current Taskfeed automation status",
        execute: async ({ sessionID, delivery }) => {
          try {
            const snapshot = await current.snapshot()
            await ctx.session.synthetic({
              sessionID,
              text: summaryText(snapshot),
              description: "Taskfeed status",
              delivery,
              resume: false,
            })
          } catch (error) {
            await ctx.session.synthetic({
              sessionID,
              text: `Taskfeed unavailable: ${error instanceof Error ? error.message : String(error)}`,
              description: "Taskfeed status",
              delivery,
              resume: false,
            })
          }
        },
      })
    })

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
