import type { HostTransport } from "./host.js"
import type {
  GlobalCapacity,
  ProjectCatalogEntry,
  ProjectInspection,
  ProjectOverview,
  ProjectRef,
  TaskfeedSnapshot,
} from "./types.js"
import { TaskfeedApi } from "./api.js"
import { discoverTaskfeedProjects, listProjectEntries, mapLimit, supervisedEntries, verifyLocation, waitForTaskfeed } from "./discovery.js"
import { dashboardModel, projectKey, type TaskfeedDashboardModel } from "./view-model.js"
import { errorMessage, sameProject } from "./validate.js"

const REFRESH_CONCURRENCY = 4

export interface DashboardState {
  readonly model: TaskfeedDashboardModel
  readonly loading: boolean
  readonly error: string | null
}

export function emptyDashboardState(): DashboardState {
  return {
    model: {
      repositories: [],
      conditions: [],
      projects: [],
      jobs: [],
      scope: "all",
      capacity: null,
      capacityError: null,
      capacityInconsistent: false,
      configuredProjects: 0,
      availableProjects: 0,
      queued: null,
      running: null,
      reviews: null,
      publishing: null,
      interventions: null,
    },
    loading: true,
    error: null,
  }
}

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

export interface DashboardControllerInput {
  readonly transport: HostTransport
  readonly server: string
  readonly anchorDirectory: () => string
  readonly onState: (state: DashboardState) => void
}

/**
 * Shared dashboard data owner for the native Desktop dashboard. One live loop coalesces repeated
 * refreshes while a read is running and keeps one project's failure isolated.
 */
export class TaskfeedDashboardController {
  private entries: ProjectCatalogEntry[] = []
  private readonly overviews = new Map<string, ProjectOverview>()
  private readonly errors = new Map<string, string>()
  private capacity: GlobalCapacity | null = null
  private capacityError: string | null = null
  private catalogError: string | null = null
  private loading = false
  private scope: "all" | "current" = "all"
  private disposed = false
  private inFlight?: Promise<void>
  private rerun = false

  private readonly input: DashboardControllerInput

  constructor(input: DashboardControllerInput) {
    this.input = input
  }

  start(): void {
    if (this.disposed || this.inFlight) return
    void this.refresh()
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.inFlight) {
      this.rerun = true
      return this.inFlight
    }
    this.inFlight = (async () => {
      do {
        this.rerun = false
        await this.readOnce()
      } while (this.rerun && !this.disposed)
    })().finally(() => {
      this.inFlight = undefined
    })
    return this.inFlight
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.rerun = false
  }

  private publish(): void {
    if (this.disposed) return
    this.input.onState({
      model: dashboardModel({
        entries: this.entries,
        overviews: this.overviews,
        errors: this.errors,
        capacity: this.capacity,
        capacityError: this.capacityError,
        scope: this.scope,
        unknownCounts: this.catalogError !== null || (this.loading && this.entries.length === 0),
      }),
      loading: this.loading,
      error: this.catalogError,
    })
  }

  private async readOnce(): Promise<void> {
    if (this.disposed) return
    const anchor = this.input.anchorDirectory()
    const transport = this.input.transport
    const server = this.input.server
    this.loading = true
    this.catalogError = null
    this.capacity = null
    this.capacityError = null
    this.scope = "all"
    this.publish()
    try {
      if (!anchor) throw new Error("OpenCode could not provide a default project location")
      const preloaded = new Map<string, ProjectOverview>()
      let entries: ProjectCatalogEntry[]
      let discovered = true
      try {
        const projects = await listProjectEntries({ transport, server })
        entries = await discoverTaskfeedProjects({
          transport,
          server,
          anchorDirectory: anchor,
          projects,
        })
      } catch (listError) {
        // Reduced servers may not expose the project registry; fall back to the session's project
        // through Taskfeed itself, marking the scope as partial instead of claiming zero projects.
        try {
          const overview = await new TaskfeedApi(transport, { server, directory: anchor }).getProjectOverview(anchor)
          entries = [entryForOverview(overview)]
          preloaded.set(projectKey(overview.project), overview)
          this.scope = "current"
          discovered = false
        } catch {
          throw listError
        }
      }
      if (this.disposed) return
      entries = supervisedEntries(entries, this.entries)
      this.entries = entries
      this.overviews.clear()
      this.errors.clear()
      for (const [key, overview] of preloaded) this.overviews.set(key, overview)
      this.publish()

      const read = discovered
        ? entries.filter((entry) => this.shouldRead(entry))
        : []
      await this.collect(read, anchor, this.capacityFor(anchor))
      if (this.disposed) return
      this.loading = false
      this.publish()
    } catch (error) {
      if (this.disposed) return
      this.catalogError = errorMessage(error)
      this.loading = false
      this.publish()
    }
  }

  private capacityFor(anchor: string): Promise<{ value: GlobalCapacity | null; error: string | null }> {
    return new TaskfeedApi(this.input.transport, { server: this.input.server, directory: anchor })
      .getGlobalCapacity(anchor)
      .then((value) => ({ value, error: null as string | null }), (error) => ({ value: null, error: errorMessage(error) }))
  }

  private async collect(
    entries: readonly ProjectCatalogEntry[],
    anchor: string,
    capacityPromise: Promise<{ value: GlobalCapacity | null; error: string | null }>,
  ): Promise<void> {
    const results = await mapLimit(entries, REFRESH_CONCURRENCY, async (entry) => {
      const result = await this.readProject(entry)
      if (this.disposed) return undefined
      return result
    })
    const shared = await capacityPromise
    if (this.disposed) return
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
  ): Promise<{ entry: ProjectCatalogEntry; overview?: ProjectOverview; error?: string }> {
    try {
      const location = await verifyLocation({
        transport: this.input.transport,
        server: this.input.server,
        project: entry.project,
        directory: entry.project.canonical,
      })
      if (!location.ok) {
        return { entry, error: location.reason === "location_mismatch" ? "OpenCode returned a different project location" : "OpenCode project location is unavailable" }
      }
      const active = await waitForTaskfeed({
        transport: this.input.transport,
        server: this.input.server,
        directory: entry.project.canonical,
      })
      if (!active) return { entry, error: "Taskfeed did not become active in this project" }
      const overview = await new TaskfeedApi(this.input.transport, {
        server: this.input.server,
        directory: entry.project.canonical,
      }).getProjectOverview(entry.project.canonical)
      if (!sameProject(overview.project, entry.project)) {
        return { entry, error: "Taskfeed returned a different project overview" }
      }
      return { entry, overview }
    } catch (error) {
      if (this.disposed) return { entry }
      return { entry, error: errorMessage(error) }
    }
  }
}

export type { ProjectRef, ProjectInspection, TaskfeedSnapshot }
