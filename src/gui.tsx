import { Command, Plugin, Style } from "@opencode/plugin/gui"
import type { OpenCodeClient } from "@opencode/client/promise"
import { createEffect, onCleanup } from "solid-js"
import { TaskfeedActivationController } from "./client/activation.js"
import { withRequestTimeout } from "./client/request.js"
import { ProjectRefSchema, type ProjectRef } from "./project-contract.js"
import { TaskfeedDashboardDialog, GUI_CSS } from "./gui/dashboard.js"

export default Plugin.define({
  setup(ctx) {
    const activations = new Map<string, {
      client: OpenCodeClient
      directory: string
      controller: TaskfeedActivationController
      unsubscribe: () => void
    }>()
    const pendingAnchors = new Map<string, { client: OpenCodeClient; controller: AbortController }>()

    const sessionFor = (serverID: string) => {
      const current = ctx.sessions.current()
      if (current?.server.id === serverID) return current
      return ctx.sessions.list().find((session) => session.server.id === serverID && session.location?.directory)
    }

    const anchorDirectory = (serverID: string): string | undefined => {
      const session = sessionFor(serverID)
      if (!session) return undefined
      const directory = "directory" in session ? session.directory : session.location?.directory
      return typeof directory === "string" ? directory : undefined
    }

    const disposeActivation = (serverID: string) => {
      const existing = activations.get(serverID)
      if (!existing) return
      existing.unsubscribe()
      existing.controller.dispose()
      activations.delete(serverID)
    }

    const cancelAnchor = (serverID: string) => {
      pendingAnchors.get(serverID)?.controller.abort()
      pendingAnchors.delete(serverID)
    }

    const startActivation = (serverID: string, client: OpenCodeClient, directory: string) => {
      const currentDirectory = anchorDirectory(serverID) ?? directory
      const existing = activations.get(serverID)
      if (existing?.client === client && existing.directory === currentDirectory) return
      disposeActivation(serverID)
      const server = ctx.servers.get(serverID)
      if (!server?.connected || server.client !== client) return
      const controller = new TaskfeedActivationController({
        client: () => ctx.servers.get(serverID)?.client ?? client,
        currentDirectory: () => anchorDirectory(serverID) ?? currentDirectory,
        onResult: (rows) => {
          const failed = rows.filter((row) => row.inspection?.shouldActivate && !row.active).length
          if (failed > 0) {
            ctx.toast.show({
              title: "Taskfeed activation incomplete",
              description: `${failed} enabled or recoverable project(s) could not be confirmed. Open the Taskfeed Dashboard to inspect them.`,
              variant: "error",
            })
          }
        },
        onError: () => ctx.toast.show({
          title: "Taskfeed project restore failed",
          description: "OpenCode could not read registered projects. Reconnect and retry from the Taskfeed Dashboard.",
          variant: "error",
        }),
      })
      const unsubscribe = server.data.on("server.connected", () => void controller.restore())
      activations.set(serverID, { client, directory: currentDirectory, controller, unsubscribe })
      void controller.restore()
    }

    createEffect(() => {
      const ids = ctx.servers.list()
      const present = new Set(ids)
      for (const id of ids) {
        const server = ctx.servers.get(id)
        const connected = server?.connected ?? false
        const directory = connected ? anchorDirectory(id) : undefined
        const existing = activations.get(id)
        if (!server || !connected) {
          cancelAnchor(id)
          if (existing) disposeActivation(id)
          continue
        }
        if (directory) {
          cancelAnchor(id)
          if (existing?.client === server.client && existing.directory === directory) continue
          startActivation(id, server.client, directory)
          continue
        }
        if (existing?.client === server.client) continue
        if (existing) disposeActivation(id)
        const pending = pendingAnchors.get(id)
        if (pending?.client === server.client) continue
        cancelAnchor(id)
        const controller = new AbortController()
        pendingAnchors.set(id, { client: server.client, controller })
        void withRequestTimeout(controller.signal, 12_000, (signal) => server.client.location.get({}, { signal }))
          .then(async (location) => {
            const project = ProjectRefSchema.parse({ id: location.project.id, canonical: location.project.canonical })
            const anchor = await withRequestTimeout(controller.signal, 12_000, (signal) =>
              server.client.location.get({ location: { directory: project.canonical } }, { signal }),
            )
            if (
              anchor.directory !== project.canonical ||
              anchor.project.id !== project.id ||
              anchor.project.canonical !== project.canonical
            ) throw new Error("OpenCode canonical startup location changed identity")
            if (ctx.servers.get(id)?.client === server.client) startActivation(id, server.client, anchor.directory)
          })
          .catch(() => {
            if (!controller.signal.aborted) ctx.toast.show({
              title: "Taskfeed startup location unavailable",
              description: "OpenCode could not provide a default project location for Taskfeed restoration.",
              variant: "error",
            })
          })
          .finally(() => {
            if (pendingAnchors.get(id)?.controller === controller) pendingAnchors.delete(id)
          })
      }
      for (const id of activations.keys()) if (!present.has(id)) disposeActivation(id)
      for (const id of pendingAnchors.keys()) if (!present.has(id)) cancelAnchor(id)
    })

    onCleanup(() => {
      for (const id of [...activations.keys()]) disposeActivation(id)
      for (const id of [...pendingAnchors.keys()]) cancelAnchor(id)
    })

    const open = async (target: "dashboard" | "project") => {
      const session = ctx.sessions.current() ?? ctx.sessions.list()[0]
      const server = session
        ? ctx.servers.get(session.server.id)
        : ctx.servers.list().map((id) => ctx.servers.get(id)).find((candidate) => candidate?.connected)
      if (!server?.connected) {
        ctx.toast.show({ title: "OpenCode server disconnected", variant: "error" })
        return
      }
      const directoryValue = session && ("directory" in session ? session.directory : session.location?.directory)
      const directory = typeof directoryValue === "string" ? directoryValue : undefined
      try {
        const location = await withRequestTimeout(ctx.signal, 12_000, (signal) =>
          directory
            ? server.client.location.get({ location: { directory } }, { signal })
            : server.client.location.get({}, { signal }),
        )
        if (directory && location.directory !== directory) throw new Error("OpenCode returned a different project location")
        const anchor = ProjectRefSchema.parse({ id: location.project.id, canonical: location.project.canonical })
        let initialProject: ProjectRef | undefined
        if (target === "project") initialProject = anchor
        ctx.dialogs.open((dialog) => (
          <TaskfeedDashboardDialog
            serverID={server.id}
            anchorDirectory={location.directory}
            initialProject={initialProject}
            dialog={dialog}
          />
        ))
      } catch (error) {
        ctx.toast.show({
          title: "Could not open Taskfeed",
          description: error instanceof Error ? error.message : String(error),
          variant: "error",
        })
      }
    }

    ctx.add(Style, GUI_CSS)
    ctx.add(Command, () => ({
      id: "open",
      title: "Taskfeed",
      description: "Open this project's Taskfeed view, or use /taskfeed dashboard for all projects",
      group: "Taskfeed",
      slash: { name: "taskfeed", arguments: true as const },
      run: (input) => void open(input?.trim().toLowerCase() === "dashboard" ? "dashboard" : "project"),
    }))
    ctx.add(Command, () => ({
      id: "dashboard",
      title: "Taskfeed Dashboard",
      description: "View enabled Taskfeed projects and actionable jobs",
      group: "Taskfeed",
      section: "navigation" as const,
      run: () => void open("dashboard"),
    }))
  },
})
