export interface NativeSession {
  readonly id: string
  readonly location: { readonly directory: string }
  readonly time: { readonly busy?: number; readonly idle?: number }
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly metadata?: Record<string, unknown>
  readonly agent?: string
}

export interface NativeMessage {
  readonly id: string
  readonly type: string
  readonly time?: { readonly created?: number }
  readonly metadata?: Record<string, unknown>
  readonly content?: readonly NativeContent[]
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly error?: { readonly message?: string; readonly type?: string }
}

export interface NativeContent {
  readonly type: string
  readonly text?: string
  readonly name?: string
  readonly state?: {
    readonly status?: string
    readonly error?: { readonly message?: string }
  }
}

export interface PendingPermission {
  readonly id: string
  readonly action: string
  readonly resources: readonly string[]
  readonly message?: string
}

export interface NativeBridge {
  createSession(input: {
    jobID: string
    title: string
    directory: string
    agent: string
    attempt: number
    executionID?: string
  }): Promise<NativeSession>
  ensureLocation(directory: string): Promise<void>
  agents?(directory: string): Promise<readonly { id?: string; name?: string; mode?: string; hidden?: boolean }[]>
  prompt(input: {
    sessionID: string
    text: string
    jobID: string
    attempt: number
    kind: string
    requestID: string
    metadata?: Record<string, string>
  }): Promise<{ messageID: string; recovered: boolean }>
  getSession(sessionID: string): Promise<NativeSession | undefined>
  messages(sessionID: string): Promise<readonly NativeMessage[]>
  permissions(sessionID: string): Promise<readonly PendingPermission[]>
  interrupt(sessionID: string): Promise<boolean>
  findJobSessions(directory: string, jobID: string): Promise<readonly NativeSession[]>
  recordIdle(sessionID: string, background: readonly string[]): void
  idleBackground(sessionID: string): readonly string[] | undefined
}
