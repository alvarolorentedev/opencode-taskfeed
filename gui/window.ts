import ui from "@opencode/ui"
import type { HostTransport, ServerInfoView, SessionInfoView, WindowControls } from "./host.js"
import { TaskfeedApi } from "./api.js"
import { TaskfeedSurface } from "./surface.js"
import { renderDockPlaceholder, renderSurface } from "./render.js"
import { errorMessage, isRecord, parseLocation } from "./validate.js"

interface DockState {
  readonly server: string
  readonly loading: boolean
  readonly error?: string
  readonly anchorDirectory?: string
  readonly surface?: TaskfeedSurface
}


export class WindowRuntime {
  private readonly changed: ScriptSignal<[]>
  private readonly transport: HostTransport
  private readonly controls: WindowControls
  private readonly surfaces = new Map<string, TaskfeedSurface>()
  private readonly connections = new Map<string, number>()
  private readonly online = new Map<string, boolean>()
  private readonly lastSig = new Map<string, string>()
  private readonly eventUp = new Map<string, boolean>()
  private dock?: DockState
  private dockGeneration = 0
  private disposed = false
  private readonly serverService: ServerService
  private readonly serversService: ServersService
  private readonly sessionsService: SessionsService
  private readonly tabsService: TabsService
  private readonly layoutService: LayoutService
  private readonly dialogService: DialogService
  private readonly toastService: ToastService
  private readonly systemService: SystemService
  private readonly appService: AppService
  private readonly consoleService: ConsoleService

  private readonly ctx: WindowContext

  constructor(ctx: WindowContext) {
    this.ctx = ctx
    this.changed = ctx.CreateSignal<[]>()
    this.serverService = ctx.GetService("Server")
    this.serversService = ctx.GetService("Servers")
    this.sessionsService = ctx.GetService("Sessions")
    this.tabsService = ctx.GetService("Tabs")
    this.layoutService = ctx.GetService("Layout")
    this.dialogService = ctx.GetService("Dialog")
    this.toastService = ctx.GetService("Toast")
    this.systemService = ctx.GetService("System")
    this.appService = ctx.GetService("App")
    this.consoleService = ctx.GetService("Console")
    this.transport = {
      request: (method, path, body, options) => this.serverService.RequestAsync(method, path, body, options),
      rpc: (rpcId, method, input, options) => this.serverService.RpcAsync(rpcId, method, input, options),
    }
    this.controls = this.createControls()
    this.subscribe()
    this.syncServers(false)
  }

  private redraw(): void {
    if (!this.disposed) this.changed.Fire()
  }

  private createControls(): WindowControls {
    const mapSession = (session: Session): SessionInfoView => ({
      id: session.id,
      serverId: session.serverId,
      directory: session.directory,
      title: session.title,
      busy: session.busy,
      ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
    })
    return {
      servers: (): readonly ServerInfoView[] => this.serversService.List().map((server) => ({
        key: server.key,
        name: server.name,
        label: server.label,
        state: server.state,
        isLocal: server.isLocal,
        current: server.current,
        version: server.version,
      })),
      currentServer: () => this.serversService.Current(),
      routedSession: () => {
        const session = this.sessionsService.Routed()
        return session ? mapSession(session) : null
      },
      session: (sessionId, server) => {
        try {
          const session = server === undefined
            ? this.sessionsService.Get(sessionId)
            : this.sessionsService.Get(sessionId, server)
          return session ? mapSession(session) : null
        } catch {
          return null
        }
      },
      sessions: (server) => {
        try {
          const list = this.sessionsService.List(server === undefined ? undefined : { server })
          return list.map(mapSession)
        } catch {
          return []
        }
      },
      confirm: (options) => this.dialogService.ConfirmAsync({
        title: options.title,
        body: options.body,
        confirmLabel: options.confirmLabel,
        cancelLabel: options.cancelLabel,
        destructive: options.destructive,
      }),
      alert: (options) => this.dialogService.AlertAsync({
        title: options.title,
        body: options.body,
        okLabel: options.okLabel,
      }),
      prompt: async (options) => {
        const value = await this.dialogService.PromptAsync({
          title: options.title,
          body: options.body,
          placeholder: options.placeholder,
          confirmLabel: options.confirmLabel,
          cancelLabel: options.cancelLabel,
        })
        return value ?? undefined
      },
      toast: (options) => {
        this.toastService.Show({
          title: options.title,
          description: options.description,
          variant: options.variant ?? "default",
        })
      },
      openExternal: (url) => this.systemService.OpenExternal(url),
      openTab: (options) => this.tabsService.Open({
        server: options.server,
        sessionId: options.sessionId,
        focus: options.focus ?? true,
      }),
      openPanel: (panelId, options) => this.layoutService.OpenPanel(panelId, options),
      panelState: (panelId, sessionId) => this.layoutService.PanelState(panelId, sessionId),
      onServerConnected: (listener) => {
        const connection = this.serverService.Connected.Connect(listener)
        return () => connection.Disconnect()
      },
      onServerChanged: (listener) => {
        const connection = this.serversService.Changed.Connect(listener)
        return () => connection.Disconnect()
      },
      onTaskfeedChanged: (server, listener) => {
        const connection = this.serverService.OnEvent("rpc.taskfeed.changed", { server }).Connect((event) => {
          listener(event.directory)
        })
        return () => connection.Disconnect()
      },
      visibilityChanged: (listener) => {
        const connection = this.appService.VisibilityChanged.Connect(listener)
        return () => connection.Disconnect()
      },
      now: () => this.systemService.Now(),
    }
  }

  private subscribe(): void {
    this.serversService.Changed.Connect(() => this.syncServers(true))
    this.serverService.Connected.Connect((connected) => this.onServerConnected(connected))
    this.serverService.OnEvent("rpc.taskfeed.changed", { server: "*" }).Connect((event) => this.onTaskfeedEvent(event))
    this.sessionsService.RoutedChanged.Connect((session) => {
      if (session) this.closeDock(true)
    })
    this.appService.RouteChanged.Connect(() => {
      this.ensureDockServer()
      this.redraw()
    })
    this.ctx.Disposing.Connect(() => this.dispose())
  }

  private syncServers(notify: boolean): void {
    if (this.disposed) return
    const list = this.controls.servers()
    const present = new Set<string>()
    let changed = false
    for (const server of list) {
      const key = server.key
      present.add(key)
      const sig = `${server.state}|${server.version ?? ""}`
      const previous = this.lastSig.get(key)
      const wasReady = previous?.startsWith("ready|") ?? false
      if (previous !== sig) {
        this.lastSig.set(key, sig)
        if (server.state === "ready" || wasReady) {
          this.bumpConnection(key)
          changed = true
        }
        if (server.state === "ready" && !wasReady) this.eventUp.set(key, true)
      }
      const online = server.state === "ready" && (this.eventUp.get(key) ?? true)
      const previousOnline = this.online.get(key)
      this.online.set(key, online)
      if (previousOnline !== online) changed = true
    }
    for (const key of [...this.online.keys()]) {
      if (!present.has(key)) {
        if (this.online.get(key) !== false) {
          this.online.set(key, false)
          this.bumpConnection(key)
          changed = true
        }
      }
    }
    if (this.dock && this.dock.server) {
      const active = this.activeServerKey()
      if (active && active !== this.dock.server) {
        this.closeDock(false)
        changed = true
      }
    }
    if (changed) {
      for (const surface of this.surfaces.values()) surface.handleServerChanged()
      this.dock?.surface?.handleServerChanged()
    }
    if (notify || changed) this.redraw()
  }

  private onServerConnected(connected: boolean): void {
    if (this.disposed) return
    const key = this.controls.currentServer() ?? this.activeServerKey() ?? "local"
    const previous = this.eventUp.get(key) ?? true
    if (previous === connected) return
    this.eventUp.set(key, connected)
    this.bumpConnection(key)
    const ready = this.lastSig.get(key)?.startsWith("ready|") ?? false
    this.online.set(key, ready && connected)
    for (const surface of this.surfaces.values()) surface.handleServerChanged()
    this.dock?.surface?.handleServerChanged()
    this.redraw()
  }

  private onTaskfeedEvent(event: { readonly serverId?: string; readonly server?: string; readonly directory?: string; readonly data?: any }): void {
    if (this.disposed) return
    const server = event.server ?? event.serverId ?? this.activeServerKey() ?? ""
    let directory = event.directory
    if (!directory && isRecord(event.data)) {
      const location = event.data.location
      if (isRecord(location) && typeof location.directory === "string") directory = location.directory
    }
    for (const surface of this.surfaces.values()) {
      if (!server || surface.server === server) surface.handleTaskfeedEvent(directory)
    }
    if (this.dock?.surface && (!server || this.dock.server === server)) {
      this.dock.surface.handleTaskfeedEvent(directory)
    }
  }

  private bumpConnection(key: string): void {
    this.connections.set(key, (this.connections.get(key) ?? 1) + 1)
  }

  private connectionFor(key: string): number {
    return this.connections.get(key) ?? 1
  }

  private serverOnline(key: string): boolean {
    return this.online.get(key) ?? (this.controls.servers().find((server) => server.key === key)?.state === "ready")
  }

  private serverState(key: string): { online: boolean; connection: number } {
    return { online: this.serverOnline(key), connection: this.connectionFor(key) }
  }

  private activeServerKey(): string | undefined {
    const routed = this.controls.routedSession()
    if (routed) return routed.serverId
    const current = this.controls.currentServer()
    if (current) return current
    return this.controls.servers().find((server) => server.state === "ready")?.key
  }

  private ensureDockServer(): void {
    if (!this.dock?.server) return
    const active = this.activeServerKey()
    if (active && active !== this.dock.server) this.closeDock(false)
  }

  private serverDisplayName(key: string): string {
    return this.controls.servers().find((server) => server.key === key)?.name ?? key
  }

  private panelKey(server: string, sessionId: string, directory: string): string {
    return `${server}\u0000${sessionId}\u0000${directory}`
  }

  private createPanelSurface(server: string, sessionId: string, directory: string): TaskfeedSurface {
    const surface = new TaskfeedSurface({
      transport: this.transport,
      server,
      anchorDirectory: directory,
      controls: this.controls,
      serverState: () => this.serverState(server),
      redraw: () => this.redraw(),
      sessionId,
      directory,
      initialMode: "project",
      autoResolveProject: true,
    })
    this.surfaces.set(this.panelKey(server, sessionId, directory), surface)
    return surface
  }

  private getOrCreatePanelSurface(server: string, sessionId: string, directory: string): { surface: TaskfeedSurface; created: boolean } {
    const key = this.panelKey(server, sessionId, directory)
    const existing = this.surfaces.get(key)
    if (existing && !existing.disposed) return { surface: existing, created: false }
    return { surface: this.createPanelSurface(server, sessionId, directory), created: true }
  }

  private sessionForPanel(props: { readonly sessionId: string; readonly directory: string }): SessionInfoView | null {
    const routed = this.controls.routedSession()
    if (routed && routed.id === props.sessionId && routed.directory === props.directory) return routed
    const listed = this.controls.sessions("*").find((session) => session.id === props.sessionId && session.directory === props.directory)
    if (listed) return listed
    const direct = this.controls.session(props.sessionId)
    if (direct && direct.directory === props.directory) return direct
    return null
  }

  private renderPanel(view: View, props: PanelProps): UiNode | null {
    if (this.disposed) return null
    const session = this.sessionForPanel(props)
    const server = session?.serverId ?? this.controls.currentServer() ?? "local"
    const directory = props.directory || session?.directory || ""
    if (!directory) return null
    const { surface, created } = this.getOrCreatePanelSurface(server, props.sessionId, directory)
    if (created) {
      setTimeout(() => {
        if (!this.disposed && !surface.disposed) surface.start()
      }, 0)
    }
    const memoKey = `taskfeed-panel:${server}:${props.sessionId}:${directory}`
    const version = `${this.changed.Version()}:${surface.serverName()}:${surface.mode}:${surface.projectTarget?.canonical ?? ""}:${surface.displayProject()?.canonical ?? ""}`
    return view.Memo(memoKey, version, () => renderSurface(view, surface, {}, String(this.changed.Version())))
  }

  private closePanel(props: PanelProps): void {
    for (const [key, surface] of [...this.surfaces.entries()]) {
      if (surface.sessionId === props.sessionId) {
        surface.dispose()
        this.surfaces.delete(key)
      }
    }
    this.redraw()
  }

  private renderDockSlot(view: View, props: SlotProps): UiNode | null {
    if (this.disposed || !this.dock) return null
    if (props.sessionId || this.controls.routedSession()) return null
    if (props.server && props.server !== this.dock.server) return null
    const dock = this.dock
    const serverName = this.serverDisplayName(dock.server)
    const height = Math.min(Math.max(Math.round((props.height ?? 800) * 0.45), 220), 480)
    const memoKey = `taskfeed-dock:${dock.server}`
    const version = `${this.changed.Version()}:${dock.surface ? 1 : 0}:${dock.loading}:${dock.error ?? ""}:${serverName}:${props.server ?? ""}:${props.height ?? ""}`
    const node = view.Memo(memoKey, version, () => {
      if (!dock.surface) {
        return renderDockPlaceholder(view, {
          serverName,
          loading: dock.loading,
          error: dock.error,
          onRetry: () => {
            if (dock.server) void this.openHomeDashboard(dock.server)
          },
          onClose: () => this.closeDock(),
        })
      }
      return renderSurface(view, dock.surface, { onClose: () => this.closeDock() }, String(this.changed.Version()))
    })
    return ui.frame(
      {
        key: "taskfeed-dock-shell",
        w: "full",
        h: height,
        minH: 0,
        direction: "col",
        fill: "bg-base",
        border: "border-weak",
        borderWidth: 1,
      },
      [node],
    )
  }

  private disposeDockSurface(): void {
    if (this.dock?.surface && !this.dock.surface.disposed) this.dock.surface.dispose()
  }

  private closeDock(redraw = true): void {
    if (!this.dock) return
    this.dockGeneration++
    this.disposeDockSurface()
    this.dock = undefined
    if (redraw) this.redraw()
  }

  private async openHomeDashboard(serverID?: string): Promise<void> {
    if (this.disposed) return
    const generation = ++this.dockGeneration
    this.disposeDockSurface()
    const servers = this.controls.servers()
    let target = serverID ? servers.find((server) => server.key === serverID) : undefined
    if (!serverID) {
      const currentKey = this.controls.currentServer()
      target = currentKey ? servers.find((server) => server.key === currentKey && server.state === "ready") : undefined
      if (!target) target = servers.find((server) => server.state === "ready" && server.isLocal)
      if (!target) target = servers.find((server) => server.state === "ready")
    }
    if (!target) {
      if (serverID) {
        this.dock = { server: serverID, loading: false, error: "The selected OpenCode server is disconnected" }
        this.redraw()
      } else {
        this.controls.toast({ title: "OpenCode server disconnected", variant: "error" })
      }
      return
    }
    if (serverID && target.state !== "ready") {
      this.dock = { server: target.key, loading: false, error: "The selected OpenCode server is disconnected" }
      this.redraw()
      return
    }
    const server = target.key
    this.dock = { server, loading: true }
    this.redraw()
    try {
      const api = new TaskfeedApi(this.transport, { server })
      const raw = await api.request("GET", "/api/location", undefined, 12, undefined)
      const location = parseLocation(raw)
      if (!location) throw new Error("OpenCode returned an invalid default location")
      if (this.disposed || generation !== this.dockGeneration || !this.dock || this.dock.server !== server) return
      if (!this.serverOnline(server)) throw new Error("OpenCode server is disconnected")
      const surface = new TaskfeedSurface({
        transport: this.transport,
        server,
        anchorDirectory: location.directory,
        controls: this.controls,
        serverState: () => this.serverState(server),
        redraw: () => this.redraw(),
        initialMode: "all",
        docked: true,
        onClose: () => this.closeDock(),
      })
      surface.start()
      if (this.disposed || generation !== this.dockGeneration || !this.dock || this.dock.server !== server) {
        surface.dispose()
        return
      }
      this.dock = { server, loading: false, anchorDirectory: location.directory, surface }
      this.redraw()
    } catch (error) {
      if (this.disposed || generation !== this.dockGeneration || !this.dock || this.dock.server !== server) return
      this.dock = { server, loading: false, error: errorMessage(error) }
      this.redraw()
    }
  }

  private async openSessionPanel(session: SessionInfoView, target: "dashboard" | "project"): Promise<void> {
    const server = session.serverId
    const serverInfo = this.controls.servers().find((item) => item.key === server)
    if (!this.serverOnline(server) || (serverInfo && serverInfo.state !== "ready")) {
      this.controls.toast({ title: "OpenCode server disconnected", variant: "error" })
      return
    }
    if (target === "dashboard") {
      const { surface } = this.getOrCreatePanelSurface(server, session.id, session.directory)
      surface.setModeAll()
      this.controls.openPanel("taskfeed", { sessionId: session.id })
      this.redraw()
      return
    }
    try {
      const api = new TaskfeedApi(this.transport, { server, directory: session.directory })
      const raw = await api.request("GET", "/api/location", undefined, 12, session.directory)
      const location = parseLocation(raw)
      if (!location || location.directory !== session.directory) {
        throw new Error("OpenCode session or project changed while opening Taskfeed")
      }
      const routed = this.controls.routedSession()
      const current = this.controls.session(session.id, server)
      if (
        (routed && routed.id !== session.id && routed.serverId === server) ||
        !this.serverOnline(server) ||
        !current ||
        current.directory !== session.directory
      ) {
        throw new Error("OpenCode session or project changed while opening Taskfeed")
      }
      const { surface } = this.getOrCreatePanelSurface(server, session.id, session.directory)
      surface.showProject(location.project)
      this.controls.openPanel("taskfeed", { sessionId: session.id })
      this.redraw()
    } catch (error) {
      this.controls.toast({
        title: "Could not open Taskfeed",
        description: errorMessage(error),
        variant: "error",
      })
    }
  }

  private async open(target: "dashboard" | "project"): Promise<void> {
    if (this.disposed) return
    const session = this.controls.routedSession()
    if (!session) {
      await this.openHomeDashboard()
      return
    }
    await this.openSessionPanel(session, target)
  }

  register(ctx: WindowContext): void {
    ctx.AddCommand({
      id: "open",
      title: "Taskfeed",
      description: "Open Taskfeed in the side panel, or show all projects with /taskfeed dashboard",
      group: "Taskfeed",
      slash: { name: "taskfeed", arguments: true },
      run: (input) => {
        const target = input?.trim().toLowerCase() === "dashboard" ? "dashboard" : "project"
        void this.open(target)
      },
    })
    ctx.AddCommand({
      id: "dashboard",
      title: "Taskfeed Dashboard",
      description: "View enabled Taskfeed projects and actionable jobs",
      group: "Taskfeed",
      section: "navigation",
      run: () => {
        void this.open("dashboard")
      },
    })
    ctx.AddMenuItem({
      menu: "session.panel",
      id: "open-taskfeed",
      title: "Taskfeed",
      icon: "task",
      opened: (sessionId) => this.controls.panelState("taskfeed", sessionId) !== "closed",
      run: (target) => {
        const sessionId = typeof target === "string" && target.length > 0 ? target : this.controls.routedSession()?.id
        const routed = this.controls.routedSession()
        const session = sessionId
          ? (routed && routed.id === sessionId ? routed : this.controls.session(sessionId)) ?? routed
          : routed
        if (session) void this.openSessionPanel(session, "project")
        else void this.open("project")
      },
    })
    ctx.AddPanel({
      id: "taskfeed",
      title: "Taskfeed",
      description: "Taskfeed dashboard and job controls",
      icon: "task",
      width: 560,
      wide: true,
      mobile: { title: "Taskfeed", order: 60, kind: "menu", icon: "task" },
      render: (view, props) => this.renderPanel(view, props),
      onClose: (props) => this.closePanel(props),
    })
    ctx.AddSlot({
      id: "home-dashboard",
      at: "window.bottom",
      order: 20,
      render: (view, props) => this.renderDockSlot(view, props),
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.dockGeneration++
    this.disposeDockSurface()
    this.dock = undefined
    for (const surface of this.surfaces.values()) surface.dispose()
    this.surfaces.clear()
  }
}
