export const PROJECT_POLL_MS = 15_000
export const PROJECT_EVENT_DEBOUNCE_MS = 250

export interface ProjectLiveInput {
  /** Reduced remote hosts may forward neither plugin change nor reconnect events. */
  readonly reduced: boolean
  readonly refresh: () => void
  readonly subscribeChanged?: (onChange: () => void) => (() => void) | undefined
  readonly subscribeConnected?: (onChange: () => void) => (() => void) | undefined
  readonly pollIntervalMs?: number
  /** Overrides document visibility; tests simulate a backgrounded host with it. */
  readonly isHidden?: () => boolean
}

export interface ProjectLive {
  /** True when the view refreshes on a bounded timer instead of relying only on live events. */
  readonly polling: boolean
  dispose(): void
}

function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

/**
 * Wire Taskfeed change and reconnect events to a refresh callback. Reduced hosts can accept a subscription
 * that never emits, so they also refresh on a bounded timer; a rejected subscription falls back to it too.
 * Requests are coalesced and stop while the view is hidden.
 */
export function createProjectLive(input: ProjectLiveInput): ProjectLive {
  const interval = input.pollIntervalMs ?? PROJECT_POLL_MS
  const isHidden = input.isHidden ?? documentHidden
  const disposers: Array<() => void> = []
  let polling = input.reduced
  let disposed = false
  let changeTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined

  function clearPoll(): void {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = undefined
  }

  function armPoll(): void {
    if (disposed || !polling || pollTimer) return
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      if (isHidden()) {
        armPoll()
        return
      }
      trigger()
    }, interval)
  }

  function trigger(): void {
    if (disposed) return
    if (changeTimer) clearTimeout(changeTimer)
    changeTimer = undefined
    clearPoll()
    input.refresh()
    armPoll()
  }

  function onChange(): void {
    if (disposed) return
    if (changeTimer) clearTimeout(changeTimer)
    changeTimer = setTimeout(() => {
      changeTimer = undefined
      trigger()
    }, PROJECT_EVENT_DEBOUNCE_MS)
  }

  function subscribeChanged(): void {
    if (!input.subscribeChanged) {
      polling = true
      return
    }
    try {
      const dispose = input.subscribeChanged(onChange)
      if (typeof dispose === "function") disposers.push(dispose)
      else polling = true
    } catch {
      polling = true
    }
  }

  function subscribeConnected(): void {
    if (!input.subscribeConnected) return
    try {
      const dispose = input.subscribeConnected(onChange)
      if (typeof dispose === "function") disposers.push(dispose)
    } catch {
      // A host without reconnect events cannot be trusted to refresh after a dropped connection.
      polling = true
    }
  }

  subscribeChanged()
  subscribeConnected()

  const visibility = input.isHidden === undefined && typeof document !== "undefined" ? document : undefined
  const onVisibilityChange = () => {
    if (isHidden()) {
      clearPoll()
      return
    }
    trigger()
  }
  visibility?.addEventListener("visibilitychange", onVisibilityChange)
  armPoll()

  return {
    get polling() {
      return polling
    },
    dispose() {
      disposed = true
      if (changeTimer) clearTimeout(changeTimer)
      changeTimer = undefined
      clearPoll()
      visibility?.removeEventListener("visibilitychange", onVisibilityChange)
      for (const dispose of disposers) dispose()
      disposers.length = 0
    },
  }
}
