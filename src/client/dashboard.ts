import type { OpenCodeClient } from "@opencode/client/promise"
import type { ProjectCatalogEntry, ProjectOverview, ProjectRef } from "../project-contract.js"
import { dashboardModel, type TaskfeedDashboardModel } from "../ui/view-model.js"
import { loadGlobalCapacity, loadProjectOverview } from "./overview.js"
import { waitForTaskfeed } from "./activation.js"
import { anchorForCurrentLocation, discoverTaskfeedProjects, mapLimit, taskfeedRpc } from "./projects.js"
import { withRequestTimeout } from "./request.js"

const REFRESH_CONCURRENCY = 4
const CHANGE_BATCH_MS = 250

export interface DashboardState {
  readonly model: TaskfeedDashboardModel
  readonly loading: boolean
  readonly error: string | null
}

function projectKey(project: ProjectRef): string {
  return `${project.id}\u0000${project.canonical}`
}

function locationIssue(error: unknown): string {
  return error instanceof Error ? error.message : "Taskfeed project state is unavailable"
}

/** Shared non-polling dashboard data owner for TUI and native Desktop views. */
export class TaskfeedDashboardController {
  private readonly client: OpenCodeClient
  private readonly anchorDirectory: () => string
  private readonly onState: (state: DashboardState) => void
  private readonly rpc: ReturnType<typeof taskfeedRpc>
  private entries: ProjectCatalogEntry[] = []
  private readonly overviews = new Map<string, ProjectOverview>()
  private readonly errors = new Map<string, string>()
  private capacity: Awaited<ReturnType<typeof loadGlobalCapacity>> | null = null
  private capacityError: string | null = null
  private catalogError: string | null = null
  private generation = 0
  private fullController?: AbortController
  private batchController?: AbortController
  private readonly projectControllers = new Map<string, AbortController>()
  private readonly dirty = new Set<string>()
  private dirtyTimer?: ReturnType<typeof setTimeout>
  private unsubscribe?: () => void
  private disposed = false
  private loading = false

  constructor(input: {
    client: OpenCodeClient
    anchorDirectory: () => string
    onState: (state: DashboardState) => void
  }) {
    this.client = input.client
    this.anchorDirectory = input.anchorDirectory
    this.onState = input.onState
    this.rpc = taskfeedRpc(input.client)
  }

  start(): void {
    if (this.disposed || this.unsubscribe) return
    this.unsubscribe = this.rpc.events.on("changed", (event) => {
      const directory = event.location.directory
      const entry = this.entries.find((item) => item.project.canonical === directory)
      if (!entry || entry.archived) return
      this.dirty.add(projectKey(entry.project))
      if (this.dirtyTimer) clearTimeout(this.dirtyTimer)
      this.dirtyTimer = setTimeout(() => void this.flushDirty(), CHANGE_BATCH_MS)
    })
    void this.refresh()
  }

  async refresh(): Promise<void> {
    if (this.disposed) return
    this.generation++
    const generation = this.generation
    this.abortRequests()
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer)
    this.dirtyTimer = undefined
    this.dirty.clear()
    this.loading = true
    this.catalogError = null
    this.capacityError = null
    this.publish()
    const controller = new AbortController()
    this.fullController = controller
    try {
      const anchor = await anchorForCurrentLocation(this.client, this.anchorDirectory(), controller.signal)
      const entries = await discoverTaskfeedProjects({
        client: this.client,
        anchor: this.rpc,
        anchorDirectory: anchor.directory,
        signal: controller.signal,
      })
      if (this.disposed || generation !== this.generation) return
      this.entries = entries
      this.overviews.clear()
      this.errors.clear()
      this.publish()

      const batchController = new AbortController()
      this.batchController = batchController
      const capacityPromise = loadGlobalCapacity({
        rpc: this.rpc,
        anchorDirectory: anchor.directory,
        signal: batchController.signal,
      })
      const results = await mapLimit(entries, REFRESH_CONCURRENCY, async (entry) => {
        if (!this.shouldRead(entry)) return undefined
        return await this.readProject(entry, controller.signal)
      })
      const capacity = await capacityPromise.catch((error) => {
        this.capacityError = locationIssue(error)
        return null
      })
      if (this.disposed || generation !== this.generation) return
      if (this.batchController === batchController) this.batchController = undefined
      this.capacity = capacity
      for (const result of results) {
        if (!result) continue
        if (result.overview) this.overviews.set(projectKey(result.entry.project), result.overview)
        else if (result.error) this.errors.set(projectKey(result.entry.project), result.error)
      }
      this.loading = false
      this.publish()
    } catch (error) {
      if (this.disposed || controller.signal.aborted || generation !== this.generation) return
      this.catalogError = locationIssue(error)
      this.loading = false
      this.publish()
    } finally {
      if (this.fullController === controller) this.fullController = undefined
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer)
    this.unsubscribe?.()
    this.abortRequests()
    this.dirty.clear()
  }

  private shouldRead(entry: ProjectCatalogEntry): boolean {
    return !entry.archived && entry.availability === "available" && (
      entry.inspection?.config === "valid" ||
      entry.inspection?.config === "invalid" ||
      entry.inspection?.shouldActivate === true
    )
  }

  private async readProject(
    entry: ProjectCatalogEntry,
    signal: AbortSignal,
  ): Promise<{ entry: ProjectCatalogEntry; overview?: ProjectOverview; error?: string }> {
    try {
      const location = await withRequestTimeout(signal, 12_000, (requestSignal) =>
        this.client.location.get(
          { location: { directory: entry.project.canonical } },
          { signal: requestSignal },
        ),
      )
      if (
        location.directory !== entry.project.canonical ||
        location.project.id !== entry.project.id ||
        location.project.canonical !== entry.project.canonical
      ) {
        return { entry, error: "OpenCode returned a different project location" }
      }
      const active = await waitForTaskfeed(this.client, entry.project.canonical, signal)
      if (!active) return { entry, error: "Taskfeed did not become active in this project" }
      const overview = await loadProjectOverview({ rpc: this.rpc, project: entry.project, signal })
      if (
        overview.project.id !== entry.project.id ||
        overview.project.canonical !== entry.project.canonical
      ) {
        return { entry, error: "Taskfeed returned a different project overview" }
      }
      return { entry, overview }
    } catch (error) {
      if (signal.aborted) return { entry }
      return { entry, error: locationIssue(error) }
    }
  }

  private async flushDirty(): Promise<void> {
    this.dirtyTimer = undefined
    if (this.disposed || this.dirty.size === 0) return
    const keys = [...this.dirty]
    this.dirty.clear()
    const generation = this.generation
    const controller = new AbortController()
    this.batchController?.abort()
    this.batchController = controller
    const anchorDirectory = this.anchorDirectory()
    const entries = keys
      .map((key) => this.entries.find((entry) => projectKey(entry.project) === key))
      .filter((entry): entry is ProjectCatalogEntry => entry !== undefined && this.shouldRead(entry))
    const capacityPromise = loadGlobalCapacity({
      rpc: this.rpc,
      anchorDirectory,
      signal: controller.signal,
    }).then(
      (capacity) => ({ capacity, error: null as string | null }),
      (error) => ({ capacity: null, error: locationIssue(error) }),
    )
    await mapLimit(entries, REFRESH_CONCURRENCY, async (entry) => {
      const key = projectKey(entry.project)
      this.projectControllers.get(key)?.abort()
      const requestController = new AbortController()
      this.projectControllers.set(key, requestController)
      try {
        const result = await this.readProject(entry, requestController.signal)
        if (this.disposed || generation !== this.generation || requestController.signal.aborted) return
        if (result.overview) {
          this.overviews.set(key, result.overview)
          this.errors.delete(key)
        } else if (result.error) {
          this.overviews.delete(key)
          this.errors.set(key, result.error)
        }
      } finally {
        if (this.projectControllers.get(key) === requestController) this.projectControllers.delete(key)
      }
    })
    const capacityResult = await capacityPromise
    if (this.disposed || generation !== this.generation) return
    if (this.batchController !== controller) return
    if (this.batchController === controller) this.batchController = undefined
    this.capacity = capacityResult.capacity
    this.capacityError = capacityResult.error
    this.publish()
  }

  private abortRequests(): void {
    this.fullController?.abort()
    this.fullController = undefined
    this.batchController?.abort()
    this.batchController = undefined
    for (const controller of this.projectControllers.values()) controller.abort()
    this.projectControllers.clear()
  }

  private publish(): void {
    if (this.disposed) return
    this.onState({
      model: dashboardModel({
        entries: this.entries,
        overviews: this.overviews,
        errors: this.errors,
        capacity: this.capacity,
        capacityError: this.capacityError,
      }),
      loading: this.loading,
      error: this.catalogError,
    })
  }
}
