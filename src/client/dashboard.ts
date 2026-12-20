import type { OpenCodeClient } from "@opencode/client/promise"
import type { ProjectCatalogEntry, ProjectOverview } from "../project-contract.js"
import { dashboardModel, projectKey, type TaskfeedDashboardModel } from "../ui/view-model.js"
import { loadGlobalCapacity, loadProjectOverviewAt } from "./overview.js"
import { waitForTaskfeed } from "./activation.js"
import {
  anchorForCurrentLocation,
  discoverTaskfeedProjects,
  hasProjectRegistry,
  mapLimit,
  matchesProjectLocation,
  nativeProjectCapabilities,
  sameProject,
  supervisedEntries,
  taskfeedRpc,
  type ProjectListEntry,
} from "./projects.js"
import { createProjectLive, type ProjectLive } from "./project-live.js"
import { withRequestTimeout } from "./request.js"

const REFRESH_CONCURRENCY = 4

export interface DashboardState {
  readonly model: TaskfeedDashboardModel
  readonly loading: boolean
  readonly error: string | null
}

function locationIssue(error: unknown): string {
  return error instanceof Error ? error.message : "Taskfeed project state is unavailable"
}

/** Fallback entry for a reduced host whose synced project list is unavailable: read only the session's own project. */
function entryForOverview(overview: ProjectOverview): ProjectCatalogEntry {
  const name = overview.config.repository?.split("/").filter(Boolean).at(-1) ??
    overview.project.canonical.split(/[\\/]/u).filter(Boolean).at(-1) ??
    overview.project.canonical
  return {
    project: overview.project,
    name,
    archived: false,
    availability: "available",
    issue: null,
    inspection: {
      project: overview.project,
      config: overview.config.status,
      repository: overview.config.repository,
      automation: { enabled: overview.scheduler.enabled, paused: overview.scheduler.paused },
      shouldActivate: false,
      issue: null,
    },
    active: true,
  }
}

/**
 * Shared dashboard data owner for TUI and native Desktop views. One live lifecycle coalesces change events
 * and bounds reduced-host polling; a full refresh rescans the registry, while a project change only re-reads
 * that project and shared capacity.
 */
export class TaskfeedDashboardController {
  private readonly client: OpenCodeClient
  private readonly anchorDirectory: () => string
  private readonly listProjects?: () => Promise<readonly ProjectListEntry[]> | readonly ProjectListEntry[]
  private readonly onState: (state: DashboardState) => void
  private readonly rpc: ReturnType<typeof taskfeedRpc>
  private entries: ProjectCatalogEntry[] = []
  private readonly overviews = new Map<string, ProjectOverview>()
  private readonly errors = new Map<string, string>()
  private capacity: Awaited<ReturnType<typeof loadGlobalCapacity>> | null = null
  private capacityError: string | null = null
  private catalogError: string | null = null
  private generation = 0
  private full?: AbortController
  private batch?: { readonly controller: AbortController; readonly keys: readonly string[] }
  private readonly dirty = new Set<string>()
  private needsFullRefresh = false
  /** A change event's debounce callback is still due; a full refresh may drain its keys first. */
  private changeQueued = false
  private live?: ProjectLive
  private scope: "all" | "current" = "all"
  private disposed = false
  private loading = false

  constructor(input: {
    client: OpenCodeClient
    anchorDirectory: () => string
    /** The host's synced server project list, for reduced clients without a native project namespace. */
    listProjects?: () => Promise<readonly ProjectListEntry[]> | readonly ProjectListEntry[]
    onState: (state: DashboardState) => void
  }) {
    this.client = input.client
    this.anchorDirectory = input.anchorDirectory
    this.listProjects = input.listProjects
    this.onState = input.onState
    this.rpc = taskfeedRpc(input.client)
  }

  start(): void {
    if (this.disposed || this.live) return
    this.live = createProjectLive({
      reduced: !hasProjectRegistry(this.client),
      refresh: () => void this.reload(),
      subscribeChanged: (onChange) => this.rpc.events.on("changed", (event) => {
        const entry = this.entries.find((item) => item.project.canonical === event.location.directory)
        if (hasProjectRegistry(this.client) && entry && !entry.archived) this.dirty.add(projectKey(entry.project))
        // Worktree events carry the worktree directory, and reduced hosts have no registry;
        // refresh the aggregate instead of dropping the change.
        else this.needsFullRefresh = true
        this.changeQueued = true
        onChange()
      }),
    })
    void this.refresh()
  }

  async refresh(): Promise<void> {
    if (this.disposed) return
    const generation = ++this.generation
    this.abortRequests()
    this.dirty.clear()
    this.needsFullRefresh = false
    this.loading = true
    this.catalogError = null
    this.capacity = null
    this.capacityError = null
    this.scope = hasProjectRegistry(this.client) ? "all" : "current"
    this.publish()
    const controller = new AbortController()
    this.full = controller
    try {
      const anchorDirectory = this.anchorDirectory()
      const native = hasProjectRegistry(this.client)
      const preloaded = new Map<string, ProjectOverview>()
      let directory = anchorDirectory
      let entries: ProjectCatalogEntry[]
      let discovered = native
      if (native) {
        if (nativeProjectCapabilities(this.client).location) {
          directory = (await anchorForCurrentLocation(this.client, anchorDirectory, controller.signal)).directory
        }
        entries = await discoverTaskfeedProjects({
          client: this.client,
          anchor: this.rpc,
          anchorDirectory: directory,
          signal: controller.signal,
        })
      } else {
        // A reduced client may still read the host's synced server project list, then use the
        // same server-side inspection and RPC overview path for every project.
        const projects = this.listProjects
          ? await Promise.resolve().then(() => this.listProjects!()).catch(() => [])
          : []
        if (projects.length > 0) {
          entries = await discoverTaskfeedProjects({
            client: this.client,
            anchor: this.rpc,
            anchorDirectory: directory,
            signal: controller.signal,
            projects,
          })
          discovered = true
          this.scope = "all"
        } else {
          // A reduced host forwards only Taskfeed RPC: read the session's own project overview
          // from the server instead of requiring native project/worktree discovery.
          const overview = await loadProjectOverviewAt({ rpc: this.rpc, directory, signal: controller.signal })
          entries = [entryForOverview(overview)]
          preloaded.set(projectKey(overview.project), overview)
        }
      }
      if (this.disposed || generation !== this.generation) return
      entries = supervisedEntries(entries, this.entries)
      this.entries = entries
      this.overviews.clear()
      this.errors.clear()
      for (const [key, overview] of preloaded) this.overviews.set(key, overview)
      this.publish()

      const read = discovered
        ? entries.filter((entry) => this.shouldRead(entry))
        : []
      await this.collect(read, directory, controller.signal, generation)
      if (this.disposed || generation !== this.generation) return
      this.loading = false
      // Changes received while this full read ran stay dirty. Release ownership first, then drain them
      // so their newer project and capacity reads publish instead of this older full snapshot.
      if (this.full === controller) this.full = undefined
      if (this.dirty.size > 0 || this.needsFullRefresh) {
        // Drain without consuming the change notification its live debounce callback still owns.
        await this.reload(true)
        return
      }
      this.publish()
    } catch (error) {
      if (this.disposed || controller.signal.aborted || generation !== this.generation) return
      this.catalogError = locationIssue(error)
      this.loading = false
      // A change received while this failed read owned the store is still dirty. Release ownership first,
      // then drain it so the requested refresh happens once instead of waiting for another event.
      if (this.full === controller) this.full = undefined
      this.publish()
      if (this.dirty.size > 0 || this.needsFullRefresh) await this.reload(true)
    } finally {
      if (this.full === controller) this.full = undefined
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    this.live?.dispose()
    this.live = undefined
    this.abortRequests()
    this.dirty.clear()
  }

  /** Re-read only the projects reported by coalesced change events, or rescan when one is not registered. */
  private async reload(draining = false): Promise<void> {
    if (this.disposed) return
    // A full refresh owns every key until it drains: starting a batch now would let a newer read be
    // overwritten by that older snapshot, so leave the change dirty for the full refresh to drain.
    if (this.full) {
      if (!draining) this.changeQueued = false
      return
    }
    const queued = this.changeQueued
    if (!draining) this.changeQueued = false
    if (this.needsFullRefresh || this.dirty.size === 0) {
      // The full refresh already drained this change before its debounced callback arrived.
      if (queued && !this.needsFullRefresh && this.dirty.size === 0 && !draining) return
      await this.refresh()
      return
    }
    const generation = this.generation
    if (this.batch) {
      // A superseded batch keeps its projects dirty so the next batch re-reads them.
      this.batch.controller.abort()
      for (const key of this.batch.keys) this.dirty.add(key)
      this.batch = undefined
    }
    const keys = [...this.dirty]
    const controller = new AbortController()
    this.batch = { controller, keys }
    const entries = keys
      .map((key) => this.entries.find((entry) => projectKey(entry.project) === key))
      .filter((entry): entry is ProjectCatalogEntry => entry !== undefined && this.shouldRead(entry))
    this.dirty.clear()
    this.needsFullRefresh = false
    try {
      await this.collect(entries, this.anchorDirectory(), controller.signal, generation)
      if (this.disposed || generation !== this.generation || controller.signal.aborted) return
      this.publish()
    } finally {
      if (this.batch?.controller === controller) this.batch = undefined
    }
  }

  /** Read shared capacity and every selected project, keeping one project's failure isolated. */
  private async collect(
    entries: readonly ProjectCatalogEntry[],
    anchorDirectory: string,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    const capacity = loadGlobalCapacity({ rpc: this.rpc, anchorDirectory, signal }).then(
      (value) => ({ value, error: null as string | null }),
      (error) => ({ value: null, error: locationIssue(error) }),
    )
    const results = await mapLimit(entries, REFRESH_CONCURRENCY, async (entry) => {
      const result = await this.readProject(entry, signal)
      // A newer refresh or project reload owns the cache once this request is cancelled.
      if (signal.aborted) return undefined
      return result
    })
    const shared = await capacity
    if (this.disposed || generation !== this.generation || signal.aborted) return
    this.capacity = shared.value
    this.capacityError = shared.error
    for (const result of results) {
      if (!result) continue
      const key = projectKey(result.entry.project)
      if (result.overview) {
        this.overviews.set(key, result.overview)
        this.errors.delete(key)
      } else if (result.error) {
        this.overviews.delete(key)
        this.errors.set(key, result.error)
      }
    }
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
      const capabilities = nativeProjectCapabilities(this.client)
      if (capabilities.location) {
        const location = await withRequestTimeout(signal, 12_000, (requestSignal) =>
          this.client.location.get(
            { location: { directory: entry.project.canonical } },
            { signal: requestSignal },
          ),
        )
        if (!matchesProjectLocation(location, entry.project)) {
          return { entry, error: "OpenCode returned a different project location" }
        }
      }
      if (capabilities.plugin) {
        const active = await waitForTaskfeed(this.client, entry.project.canonical, signal)
        if (!active) return { entry, error: "Taskfeed did not become active in this project" }
      }
      const overview = await loadProjectOverviewAt({ rpc: this.rpc, directory: entry.project.canonical, signal })
      if (!sameProject(overview.project, entry.project)) {
        return { entry, error: "Taskfeed returned a different project overview" }
      }
      return { entry, overview }
    } catch (error) {
      if (signal.aborted) return { entry }
      return { entry, error: locationIssue(error) }
    }
  }

  private abortRequests(): void {
    this.full?.abort()
    this.full = undefined
    this.batch?.controller.abort()
    this.batch = undefined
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
        scope: this.scope,
        // An initial read or a failed registry read leaves the aggregate totals unknown, not zero.
        unknownCounts: this.catalogError !== null || (this.loading && this.entries.length === 0),
      }),
      loading: this.loading,
      error: this.catalogError,
    })
  }
}
