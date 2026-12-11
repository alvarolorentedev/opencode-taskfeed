import { Command, MenuItem, Panel, Plugin, Slot, Style } from "@opencode/plugin/gui"
import type { MenuItem as MenuItemDefinition } from "@opencode/plugin/gui"
import type { OpenCodeClient } from "@opencode/client/promise"
import { Show, createEffect, createSignal, onCleanup } from "solid-js"
import { TaskfeedActivationController } from "./client/activation.js"
import { hasNativeProjectDiscovery, nativeProjectCapabilities } from "./client/projects.js"
import { withRequestTimeout } from "./client/request.js"
import { ProjectRefSchema, type ProjectRef } from "./project-contract.js"
import { TaskfeedDashboardSurface, GUI_CSS } from "./gui/dashboard.js"

const PANEL_ID = "taskfeed"

type PanelTarget =
  | { readonly kind: "current" }
  | { readonly kind: "dashboard" }
  | { readonly kind: "project"; readonly project: ProjectRef }

export default Plugin.define({
  setup(ctx) {
    const [dock, setDock] = createSignal<{
      serverID: string
      anchorDirectory?: string
      error?: string
    }>()
    const panelTargets = new Map<string, PanelTarget>()
    const [panelTargetsVersion, setPanelTargetsVersion] = createSignal(0)
    let dockGeneration = 0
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
      if (ctx.sessions.current()) {
        dockGeneration++
        setDock(undefined)
      }
    })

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
        if (!hasNativeProjectDiscovery(server.client)) {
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

    const openHomeDashboard = async (serverID?: string) => {
      const generation = ++dockGeneration
      const server = serverID
        ? ctx.servers.get(serverID)
        : ctx.servers.list().map((id) => ctx.servers.get(id))
            .find((candidate) => candidate?.connected && candidate.builtin) ??
          ctx.servers.list().map((id) => ctx.servers.get(id)).find((candidate) => candidate?.connected)
      if (!server?.connected) {
        if (serverID) {
          setDock({ serverID, error: "The selected OpenCode server is disconnected" })
          return
        }
        ctx.toast.show({ title: "OpenCode server disconnected", variant: "error" })
        return
      }
      if (!hasNativeProjectDiscovery(server.client)) {
        // Reduced hosts can read the session's own project through Taskfeed RPC, but not list projects.
        const anchor = anchorDirectory(server.id)
        setDock(anchor
          ? { serverID: server.id, anchorDirectory: anchor }
          : {
            serverID: server.id,
            error: "All-project discovery is unavailable on this OpenCode host and no session directory is known. Open Taskfeed from a session to see its project's ongoing jobs.",
          })
        return
      }
      setDock({ serverID: server.id })
      try {
        const location = await withRequestTimeout(ctx.signal, 12_000, (signal) => server.client.location.get({}, { signal }))
        if (generation !== dockGeneration || ctx.sessions.current() || ctx.servers.get(server.id)?.client !== server.client) return
        ProjectRefSchema.parse({ id: location.project.id, canonical: location.project.canonical })
        setDock({ serverID: server.id, anchorDirectory: location.directory, error: undefined })
      } catch (error) {
        if (generation !== dockGeneration) return
        setDock({ serverID: server.id, error: error instanceof Error ? error.message : String(error) })
      }
    }

    const open = async (target: "dashboard" | "project") => {
      const session = ctx.sessions.current()
      if (!session) {
        await openHomeDashboard()
        return
      }
      const server = ctx.servers.get(session.server.id)
      if (!server?.connected) {
        ctx.toast.show({ title: "OpenCode server disconnected", variant: "error" })
        return
      }
      const capabilities = nativeProjectCapabilities(server.client)
      if (target === "dashboard" || !capabilities.location) {
        panelTargets.set(session.key, target === "dashboard" ? { kind: "dashboard" } : { kind: "current" })
        setPanelTargetsVersion((value) => value + 1)
        setDock(undefined)
        ctx.layout.open(`${ctx.id}:${PANEL_ID}`, session)
        return
      }
      try {
        const directory = session.directory
        const location = await withRequestTimeout(ctx.signal, 12_000, (signal) =>
          server.client.location.get({ location: { directory } }, { signal }),
        )
        if (location.directory !== directory || ctx.sessions.current()?.key !== session.key || ctx.servers.get(server.id)?.client !== server.client) {
          throw new Error("OpenCode session or project changed while opening Taskfeed")
        }
        const project = ProjectRefSchema.parse({ id: location.project.id, canonical: location.project.canonical })
        panelTargets.set(session.key, target === "project" ? { kind: "project", project } : { kind: "dashboard" })
        setPanelTargetsVersion((value) => value + 1)
        setDock(undefined)
        ctx.layout.open(`${ctx.id}:${PANEL_ID}`, session)
      } catch (error) {
        ctx.toast.show({ title: "Could not open Taskfeed", description: error instanceof Error ? error.message : String(error), variant: "error" })
      }
    }

    ctx.add(Style, GUI_CSS)
    ctx.add(Command, () => ({
      id: "open",
      title: "Taskfeed",
      description: "Open Taskfeed in the side panel, or show all projects with /taskfeed dashboard",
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

    ctx.add(MenuItem, (): MenuItemDefinition => ({
      menu: "session.panel",
      id: "open-taskfeed",
      title: "Taskfeed",
      icon: "task",
      opened: ctx.sessions.current()
        ? ctx.layout.state(`${ctx.id}:${PANEL_ID}`, ctx.sessions.current()!) !== "closed"
        : false,
      run: () => void open("project"),
    }))

    ctx.add(Panel, {
      id: PANEL_ID,
      region: "side",
      width: 560,
      wide: true,
      mobile: { title: "Taskfeed", order: 60, kind: "menu", icon: "task" },
      list: (input) => (input.open.includes(PANEL_ID) ? [{ id: PANEL_ID, title: "Taskfeed" }] : []),
      render: (props) => {
        const session = () => props.session
        const target = () => {
          panelTargetsVersion()
          return panelTargets.get(session().key) ?? { kind: "current" as const }
        }
        const renderKey = () => {
          const currentTarget = target()
          return `${session().key}\u0000${session().directory}\u0000${currentTarget.kind}\u0000${currentTarget.kind === "project" ? currentTarget.project.canonical : ""}`
        }
        return (
          <Show when={renderKey()} keyed>
            {(_key) => {
              const current = session()
              const currentTarget = target()
              return <TaskfeedDashboardSurface
                serverID={current.server.id}
                anchorDirectory={current.directory}
                initialProject={currentTarget.kind === "project" ? currentTarget.project : undefined}
                autoResolveProject={currentTarget.kind === "current"}
              />
            }}
          </Show>
        )
      },
      close: (props) => { panelTargets.delete(props.session.key); setPanelTargetsVersion((value) => value + 1) },
    })

    ctx.add(Slot, {
      at: "window.bottom",
      order: 20,
      render: () => {
        const active = dock()
        if (!active) return null
        if (active.anchorDirectory) {
          return <TaskfeedDashboardSurface
            serverID={active.serverID}
            anchorDirectory={active.anchorDirectory}
            docked
            onClose={() => { dockGeneration++; setDock(undefined) }}
          />
        }
        const server = ctx.servers.get(active.serverID)
        return (
          <div class="tf-home-dock">
            <header class="tf-surface-header"><strong>Taskfeed · All projects</strong><div class="tf-actions">
              <ctx.ui.Button size="small" variant="ghost" onClick={() => void openHomeDashboard(active.serverID)}>Retry</ctx.ui.Button>
              <ctx.ui.Button size="small" variant="ghost" onClick={() => { dockGeneration++; setDock(undefined) }}>Close</ctx.ui.Button>
            </div></header>
            <div class="tf-dashboard"><div class="tf-error">{active.error ?? `Connecting to ${server?.name ?? "OpenCode"}…`}</div></div>
          </div>
        )
      },
    })
  },
})
