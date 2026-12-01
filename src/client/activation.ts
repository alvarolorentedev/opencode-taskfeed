import type { OpenCodeClient } from "@opencode/client/promise"
import type { TaskfeedRpcClient } from "./projects.js"
import { anchorForCurrentLocation, discoverTaskfeedProjects, mapLimit, taskfeedRpc } from "./projects.js"
import type { ProjectCatalogEntry } from "../project-contract.js"
import { withRequestTimeout } from "./request.js"

const ACTIVATION_TIMEOUT_MS = 12_000
const PLUGIN_WAIT_MS = 5_000
const PLUGIN_POLL_MS = 250
const ACTIVATION_CONCURRENCY = 4

function abortError(): Error {
  return new DOMException("Taskfeed activation was cancelled", "AbortError")
}

export async function waitForTaskfeed(
  client: OpenCodeClient,
  directory: string,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + PLUGIN_WAIT_MS
  while (Date.now() < deadline) {
    if (signal.aborted) throw abortError()
    try {
      const response = await withRequestTimeout(signal, Math.min(1_000, deadline - Date.now()), (requestSignal) =>
        client.plugin.list({ location: { directory } }, { signal: requestSignal }),
      )
      if (response.data.some((plugin) => plugin.id === "taskfeed" && plugin.state.status === "active")) return true
    } catch {
      if (signal.aborted) throw abortError()
    }
    await delay(PLUGIN_POLL_MS, signal)
  }
  return false
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    const done = () => {
      signal.removeEventListener("abort", aborted)
      resolve()
    }
    const aborted = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", aborted)
      reject(abortError())
    }
    const timer = setTimeout(done, milliseconds)
    signal.addEventListener("abort", aborted, { once: true })
  })
}

async function activateOne(
  client: OpenCodeClient,
  entry: ProjectCatalogEntry,
  signal: AbortSignal,
): Promise<ProjectCatalogEntry> {
  if (
    entry.archived ||
    entry.availability !== "available" ||
    entry.inspection === null ||
    !entry.inspection.shouldActivate
  ) {
    return entry
  }
  try {
    const location = await withRequestTimeout(
      signal,
      ACTIVATION_TIMEOUT_MS,
      (requestSignal) =>
        client.location.get(
          { location: { directory: entry.project.canonical } },
          { signal: requestSignal },
        ),
    )
    if (
      location.project.id !== entry.project.id ||
      location.project.canonical !== entry.project.canonical ||
      location.directory !== entry.project.canonical
    ) {
      return { ...entry, availability: "unavailable", issue: "stale_project", active: false }
    }
    const active = await withRequestTimeout(signal, PLUGIN_WAIT_MS, async (waitSignal) =>
      await waitForTaskfeed(client, entry.project.canonical, waitSignal),
    )
    return active
      ? { ...entry, active: true }
      : { ...entry, availability: "unavailable", issue: "state_unavailable", active: false }
  } catch {
    return signal.aborted
      ? entry
      : { ...entry, availability: "unavailable", issue: "state_unavailable", active: false }
  }
}

export async function restoreTaskfeedProjects(input: {
  client: OpenCodeClient
  currentDirectory: string
  signal: AbortSignal
}): Promise<ProjectCatalogEntry[]> {
  const anchor = await anchorForCurrentLocation(input.client, input.currentDirectory, input.signal)
  const rpc: TaskfeedRpcClient = taskfeedRpc(input.client)
  const discovered = await discoverTaskfeedProjects({
    client: input.client,
    anchor: rpc,
    anchorDirectory: anchor.directory,
    signal: input.signal,
  })
  return await mapLimit(discovered, ACTIVATION_CONCURRENCY, async (entry) =>
    await activateOne(input.client, entry, input.signal),
  )
}

export class TaskfeedActivationController {
  private readonly client: () => OpenCodeClient
  private readonly currentDirectory: () => string
  private readonly onResult: (rows: readonly ProjectCatalogEntry[]) => void
  private readonly onError: () => void
  private controller?: AbortController
  private inFlight?: Promise<void>
  private disposed = false

  constructor(input: {
    client: () => OpenCodeClient
    currentDirectory: () => string
    onResult: (rows: readonly ProjectCatalogEntry[]) => void
    onError?: () => void
  }) {
    this.client = input.client
    this.currentDirectory = input.currentDirectory
    this.onResult = input.onResult
    this.onError = input.onError ?? (() => undefined)
  }

  restore(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.inFlight) return this.inFlight
    this.controller = new AbortController()
    const controller = this.controller
    this.inFlight = restoreTaskfeedProjects({
      client: this.client(),
      currentDirectory: this.currentDirectory(),
      signal: controller.signal,
    })
      .then((rows) => {
        if (!this.disposed && !controller.signal.aborted) this.onResult(rows)
      })
      .catch(() => {
        if (!this.disposed && !controller.signal.aborted) this.onError()
      })
      .finally(() => {
        this.controller = undefined
        this.inFlight = undefined
      })
    return this.inFlight
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.controller?.abort()
  }
}
