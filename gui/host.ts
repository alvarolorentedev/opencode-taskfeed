export interface HostRequestOptions {
  readonly server?: string
  readonly directory?: string
  readonly timeout?: number
  readonly headers?: Record<string, string>
}

export interface HostResponse<T = any> {
  readonly ok: boolean
  readonly status: number
  readonly json?: T
  readonly text?: string
  readonly error?: string
}

export type HostMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"

export interface HostTransport {
  request(method: HostMethod, path: string, body?: any, options?: HostRequestOptions): Promise<HostResponse>
  rpc(rpcId: string, method: string, input?: any, options?: HostRequestOptions): Promise<HostResponse>
}

export interface HostTarget {
  readonly server: string
  readonly directory?: string
}

export interface ServerInfoView {
  readonly key: string
  readonly name: string
  readonly label?: string
  readonly state: "stopped" | "starting" | "auth" | "ready" | "failed" | "incompatible"
  readonly isLocal: boolean
  readonly current: boolean
  readonly version?: string
}

export interface SessionInfoView {
  readonly id: string
  readonly serverId: string
  readonly directory: string
  readonly title: string
  readonly projectId?: string
  readonly busy: boolean
}

export interface DialogConfirmOptions {
  readonly title: string
  readonly body?: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly destructive?: boolean
}

export interface WindowControls {
  servers(): readonly ServerInfoView[]
  currentServer(): string | null
  routedSession(): SessionInfoView | null
  session(sessionId: string, server?: string): SessionInfoView | null
  sessions(server?: string): readonly SessionInfoView[]
  confirm(options: DialogConfirmOptions): Promise<boolean>
  alert(options: { readonly title: string; readonly body?: string; readonly okLabel?: string }): Promise<void>
  prompt(options: { readonly title: string; readonly body?: string; readonly placeholder?: string; readonly confirmLabel?: string; readonly cancelLabel?: string }): Promise<string | undefined>
  toast(options: { readonly title: string; readonly description?: string; readonly variant?: "default" | "success" | "error" }): void
  openExternal(url: string): void
  openTab(options: { readonly server: string; readonly sessionId: string; readonly focus?: boolean }): string | null
  openPanel(panelId: string, options?: { readonly sessionId?: string; readonly background?: boolean }): void
  panelState(panelId: string, sessionId?: string): "closed" | "listed" | "selected" | "visible"
  onServerConnected(listener: () => void): () => void
  onServerChanged(listener: () => void): () => void
  onTaskfeedChanged(server: string, listener: (directory?: string) => void): () => void
  visibilityChanged(listener: (visible: boolean) => void): () => void
  now(): number
}
