import type { HostTransport, WindowControls } from "./host.js"
import type {
  JobView,
  ProjectCatalogEntry,
  ProjectRef,
  TaskfeedSnapshot,
} from "./types.js"
import { TaskfeedApi, actionRpcFor } from "./api.js"
import { TaskfeedDesktopActions, type TaskfeedActionUI } from "./actions.js"
import { createAggregateJobActions, createProjectBoardActions } from "./project-actions.js"
import { ProjectBoardController, projectBoardMutable, type ProjectBoardServer, type ProjectBoardState } from "./board.js"
import { TaskfeedDashboardController, emptyDashboardState, type DashboardState } from "./dashboard.js"
import { resolveSessionTarget } from "./session-target.js"
import { safeGitHubUrl } from "./links.js"
import { filterAggregateJobs, projectFilterValue, type AggregateJob } from "./view-model.js"
import {
  TASKFEED_LANES,
  groupJobsByLane,
  laneForJob,
  resolveKanbanSelection,
  type TaskfeedLaneID,
} from "./kanban.js"
import { parseProjectRef, sameProject } from "./validate.js"

export type SurfaceMode = "all" | "project"

export interface SurfaceInput {
  readonly transport: HostTransport
  readonly server: string
  readonly anchorDirectory: string
  readonly controls: WindowControls
  readonly serverState: () => { readonly online: boolean; readonly connection: number }
  readonly redraw: () => void
  readonly sessionId?: string
  readonly directory?: string
  readonly initialMode: SurfaceMode
  readonly initialProject?: ProjectRef
  readonly autoResolveProject?: boolean
  readonly docked?: boolean
  readonly onClose?: () => void
}

export class TaskfeedSurface {
  mode: SurfaceMode
  projectTarget?: ProjectRef
  autoResolveProject: boolean
  readonly server: string
  readonly anchorDirectory: string
  readonly docked: boolean
  dashboardState: DashboardState = emptyDashboardState()
  projectState: ProjectBoardState = { loading: false, stale: false }
  selectedJobID?: string
  selectedLane: TaskfeedLaneID = "queued"
  laneChosen = false
  working = false
  navError?: string
  aggregateProject = "all"
  aggregateLane: TaskfeedLaneID = "queued"
  aggregateLaneChosen = false
  selectedAggregateKey?: string
  readonly collapsedRepositories = new Set<string>()
  hideIdleProjects = false
  disposed = false
  started = false
  readonly sessionId?: string
  readonly directory?: string

  private dashboardController?: TaskfeedDashboardController
  private readonly projectBoard: ProjectBoardController
  private refreshTimer?: ReturnType<typeof setTimeout>
  private pendingRefresh?: "dashboard" | "project"
  private navigationGeneration = 0
  private lastConnection: number

  private readonly input: SurfaceInput

  constructor(input: SurfaceInput) {
    this.input = input
    this.mode = input.initialMode
    this.projectTarget = input.initialProject
    this.autoResolveProject = input.autoResolveProject ?? (input.initialMode === "project" && !input.initialProject)
    this.server = input.server
    this.anchorDirectory = input.anchorDirectory
    this.docked = Boolean(input.docked)
    this.sessionId = input.sessionId
    this.directory = input.directory
    this.lastConnection = input.serverState().connection
    this.projectBoard = new ProjectBoardController({
      transport: input.transport,
      server: () => this.boardServer(),
      anchorDirectory: () => this.anchorDirectory,
      showAll: () => this.mode === "all",
      onState: (state) => {
        if (this.disposed) return
        this.projectState = state
        input.redraw()
      },
      onSnapshot: (snapshot) => {
        if (this.disposed) return
        this.applySnapshot(snapshot)
      },
    })
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    if (this.mode === "all") this.ensureDashboard(true)
    else this.loadProject()
  }

  serverName(): string {
    const server = this.input.controls.servers().find((item) => item.key === this.server)
    return server?.name ?? this.server
  }

  serverState(): { online: boolean; connection: number } {
    return this.input.serverState()
  }

  boardServer(): ProjectBoardServer | undefined {
    const state = this.serverState()
    return { connected: state.online, key: this.server, connection: state.connection }
  }

  canControl(): boolean {
    return projectBoardMutable(this.projectState, this.boardServer())
  }

  canRefresh(): boolean {
    return Boolean(this.serverState().online && !this.projectState.loading)
  }

  displayProject(): ProjectRef | undefined {
    return this.mode === "project" ? this.projectTarget ?? this.projectState.project : undefined
  }

  currentSnapshot(): TaskfeedSnapshot | undefined {
    return this.projectState.snapshot
  }

  job(): JobView | undefined {
    const id = this.selectedJobID
    if (!id) return undefined
    return this.projectState.snapshot?.jobs.find((job) => job.jobID === id)
  }

  board(): ReturnType<typeof groupJobsByLane<JobView>> {
    return groupJobsByLane(this.projectState.snapshot?.jobs ?? [])
  }

  activeLane(): TaskfeedLaneID {
    const selected = this.job()
    const lanes = this.board()
    return selected ? laneForJob(lanes, selected.jobID) ?? this.selectedLane : this.selectedLane
  }

  summary() {
    return this.dashboardState.model
  }

  projectSummary() {
    const project = this.displayProject()
    if (!project) return undefined
    return this.summary().projects.find((item) => item.entry.project.canonical === project.canonical)
  }

  aggregateLanes() {
    return TASKFEED_LANES.filter((lane) => lane.id !== "done")
  }

  aggregateJobs(): readonly AggregateJob[] {
    return filterAggregateJobs(this.summary().jobs, {
      project: this.aggregateProject === "all" ? null : this.aggregateProject,
    })
  }

  aggregateBoard() {
    return groupJobsByLane(this.aggregateJobs())
  }

  selectedAggregate(): AggregateJob | undefined {
    const key = this.selectedAggregateKey
    if (!key) return undefined
    return this.summary().jobs.find((item) => item.key === key)
  }

  activeAggregateLane(): TaskfeedLaneID {
    const selected = this.selectedAggregate()
    if (!selected) return this.aggregateLane
    return laneForJob(this.aggregateBoard(), selected.jobID) ?? this.aggregateLane
  }

  toggleRepository(key: string): void {
    if (this.collapsedRepositories.has(key)) this.collapsedRepositories.delete(key)
    else this.collapsedRepositories.add(key)
    this.input.redraw()
  }

  toggleIdleProjects(): void {
    this.hideIdleProjects = !this.hideIdleProjects
    this.input.redraw()
  }

  unreadableProjects() {
    return this.summary().projects.filter((item) => !item.overview && item.error !== null)
  }

  private ensureDashboard(load: boolean): void {
    if (this.disposed) return
    if (!this.dashboardController) {
      this.dashboardState = emptyDashboardState()
      this.dashboardController = new TaskfeedDashboardController({
        transport: this.input.transport,
        server: this.server,
        anchorDirectory: () => this.anchorDirectory,
        onState: (state) => {
          if (this.disposed || this.mode !== "all") return
          this.dashboardState = state
          if (!this.aggregateLaneChosen && !this.selectedAggregateKey) {
            const first = this.aggregateLanes().find((lane) => this.aggregateBoard()[lane.id].length > 0)
            if (first) this.aggregateLane = first.id
          }
          this.input.redraw()
        },
      })
      this.input.redraw()
    }
    if (load) this.dashboardController.start()
  }

  private loadProject(): void {
    if (this.disposed) return
    void this.projectBoard.load(this.autoResolveProject ? undefined : this.projectTarget)
  }

  setModeAll(): void {
    if (this.disposed) return
    this.started = true
    this.modeSwitch("all")
    this.projectTarget = undefined
    this.autoResolveProject = false
    this.selectedJobID = undefined
    this.selectedLane = "queued"
    this.laneChosen = false
    this.navError = undefined
    this.projectBoard.reset()
    this.ensureDashboard(true)
    this.input.redraw()
  }

  showProject(project?: ProjectRef): void {
    if (this.disposed) return
    this.started = true
    this.modeSwitch("project")
    this.disposeDashboard()
    this.aggregateProject = "all"
    this.aggregateLaneChosen = false
    this.selectedAggregateKey = undefined
    this.navError = undefined
    this.working = false
    this.projectBoard.reset()
    this.projectTarget = project ? parseProjectRef(project) : undefined
    this.autoResolveProject = !this.projectTarget
    this.selectedJobID = undefined
    this.selectedLane = "queued"
    this.laneChosen = false
    this.loadProject()
    this.input.redraw()
  }

  openProject(entry: ProjectCatalogEntry, jobID?: string): void {
    if (this.disposed) return
    const parsed = parseProjectRef(entry.project)
    if (!parsed || entry.archived || entry.availability !== "available") return
    this.started = true
    this.modeSwitch("project")
    this.aggregateProject = "all"
    this.aggregateLaneChosen = false
    this.selectedAggregateKey = undefined
    this.disposeDashboard()
    this.navError = undefined
    this.projectBoard.reset()
    this.projectTarget = parsed
    this.autoResolveProject = false
    this.selectedJobID = jobID
    this.selectedLane = "queued"
    this.laneChosen = false
    this.loadProject()
    this.input.redraw()
  }

  private modeSwitch(next: SurfaceMode): void {
    this.mode = next
  }

  refresh(): void {
    if (this.disposed) return
    if (this.mode === "all") void this.dashboardController?.refresh()
    else this.loadProject()
  }

  selectProjectLane(lane: TaskfeedLaneID): void {
    this.laneChosen = true
    this.selectedLane = lane
    this.selectedJobID = this.board()[lane][0]?.jobID
    this.input.redraw()
  }

  selectProjectJob(job: JobView): void {
    this.laneChosen = true
    this.selectedJobID = job.jobID
    this.selectedLane = laneForJob(this.board(), job.jobID) ?? this.selectedLane
    this.input.redraw()
  }

  selectAggregateLane(lane: TaskfeedLaneID): void {
    this.aggregateLaneChosen = true
    this.aggregateLane = lane
    this.selectedAggregateKey = this.aggregateBoard()[lane][0]?.key
    this.input.redraw()
  }

  selectAggregateJob(entry: AggregateJob): void {
    this.aggregateLaneChosen = true
    this.selectedAggregateKey = entry.key
    this.aggregateLane = laneForJob(this.aggregateBoard(), entry.jobID) ?? this.aggregateLane
    this.input.redraw()
  }

  filterAggregateProject(value: string): void {
    this.aggregateProject = value
    this.aggregateLaneChosen = false
    this.selectedAggregateKey = undefined
    this.input.redraw()
  }

  openAggregateProject(item: AggregateJob | undefined): void {
    if (!item) return
    const entry = this.summary().projects.find(
      (project) => projectFilterValue(project.entry.project) === projectFilterValue(item.job.project),
    )?.entry
    if (entry) this.openProject(entry, item.job.jobID)
  }

  applySnapshot(next: TaskfeedSnapshot): void {
    const selection = resolveKanbanSelection(next.jobs, this.selectedJobID, this.selectedLane, this.laneChosen)
    this.selectedLane = selection.lane
    this.selectedJobID = selection.jobID
    this.input.redraw()
  }

  actionUi(): TaskfeedActionUI {
    const controls = this.input.controls
    return {
      confirm: (options) => controls.confirm({
        title: options.title,
        body: options.description,
        confirmLabel: options.confirm,
        cancelLabel: "Cancel",
        destructive: options.danger,
      }),
      alert: (options) => controls.alert({ title: options.title, body: options.description }),
      prompt: async (options) => {
        const value = await controls.prompt({
          title: options.title,
          body: options.description,
          placeholder: options.placeholder,
          confirmLabel: options.submit,
          cancelLabel: "Cancel",
        })
        return value ?? undefined
      },
      select: async () => undefined,
      toast: (options) => controls.toast({
        title: options.title,
        description: options.description,
        variant: options.variant,
      }),
    }
  }

  projectActions(): TaskfeedDesktopActions | undefined {
    return createProjectBoardActions({
      board: this.projectBoard,
      ui: this.actionUi(),
      onSnapshot: (snapshot) => this.applySnapshot(snapshot),
    })
  }

  aggregateActions(item: AggregateJob): TaskfeedDesktopActions | undefined {
    const state = this.serverState()
    if (!state.online) return undefined
    const connection = state.connection
    const server = this.server
    const rpc = actionRpcFor(new TaskfeedApi(this.input.transport, {
      server,
      directory: item.job.project.canonical,
    }))
    return createAggregateJobActions({
      rpc,
      directory: item.job.project.canonical,
      ui: this.actionUi(),
      scopeCurrent: () => {
        if (this.disposed) return false
        const current = this.input.serverState()
        return current.online && current.connection === connection && this.server === server
      },
      onSnapshot: () => {
        if (this.disposed) return
        if (this.mode === "all") void this.dashboardController?.refresh()
      },
    })
  }

  openGitHub(value: string | null | undefined): void {
    const url = safeGitHubUrl(value)
    if (!url) {
      this.input.controls.toast({
        title: "GitHub link unavailable",
        description: "Only validated HTTPS issue and pull request URLs are opened.",
        variant: "error",
      })
      return
    }
    this.input.controls.openExternal(url)
  }

  async openSession(job: {
    project: ProjectRef
    sessionID: string | null
    workspaceDirectory: string | null
    task: { issueNumber: number }
  }): Promise<void> {
    this.navError = undefined
    const state = this.serverState()
    if (!state.online) {
      this.navError = "OpenCode server is disconnected"
      this.input.redraw()
      return
    }
    if (!job.sessionID) {
      this.navError = `No native session is associated with #${job.task.issueNumber}`
      this.input.redraw()
      return
    }
    const generation = ++this.navigationGeneration
    const connection = state.connection
    const server = this.server
    this.working = true
    this.input.redraw()
    try {
      const result = await resolveSessionTarget({
        transport: this.input.transport,
        server,
        project: job.project,
        sessionID: job.sessionID,
        workspaceDirectory: job.workspaceDirectory,
      })
      if (this.disposed || generation !== this.navigationGeneration) return
      if (!result.ok) {
        this.navError = `Session navigation refused: ${result.reason}`
        return
      }
      const current = this.serverState()
      const currentProject = this.displayProject()
      if (
        !current.online ||
        current.connection !== connection ||
        this.server !== server ||
        (currentProject !== undefined && !sameProject(currentProject, job.project))
      ) {
        this.navError = "Project or server changed; select the job again before opening its session"
        return
      }
      const tab = this.input.controls.openTab({ server, sessionId: result.sessionID, focus: true })
      if (tab == null) {
        this.navError = "Could not open native session"
        return
      }
      if (this.docked) this.input.onClose?.()
    } finally {
      if (!this.disposed && generation === this.navigationGeneration) {
        this.working = false
        this.input.redraw()
      }
    }
  }

  handleServerChanged(): void {
    if (this.disposed) return
    const state = this.serverState()
    if (!state.online) {
      if (this.mode === "project") this.projectBoard.disconnected()
      else if (this.mode === "all") {
        this.dashboardState = { ...this.dashboardState, loading: false, error: "OpenCode server is disconnected" }
        this.input.redraw()
      }
      this.lastConnection = state.connection
      return
    }
    if (state.connection !== this.lastConnection) {
      this.lastConnection = state.connection
      this.refresh()
      return
    }
    if (this.mode === "project" && !this.projectState.snapshot && !this.projectState.loading && !this.projectState.error) {
      this.refresh()
    }
  }

  handleTaskfeedEvent(directory?: string): void {
    if (this.disposed) return
    if (this.mode === "project") {
      const target = this.displayProject()
      if (directory && target && directory !== target.canonical) return
      this.scheduleRefresh("project")
      return
    }
    if (directory) {
      const known = this.summary().projects.some((item) => item.entry.project.canonical === directory)
      if (!known && this.summary().projects.length > 0) return
    }
    this.scheduleRefresh("dashboard")
  }

  private scheduleRefresh(kind: "dashboard" | "project"): void {
    this.pendingRefresh = kind
    if (this.refreshTimer !== undefined) return
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      const pending = this.pendingRefresh
      this.pendingRefresh = undefined
      if (this.disposed || !pending) return
      if (pending === "dashboard" && this.mode === "all") void this.dashboardController?.refresh()
      else if (pending === "project" && this.mode === "project") this.loadProject()
    }, 250)
  }

  private disposeDashboard(): void {
    this.dashboardController?.dispose()
    this.dashboardController = undefined
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.navigationGeneration++
    if (this.refreshTimer !== undefined) clearTimeout(this.refreshTimer)
    this.refreshTimer = undefined
    this.disposeDashboard()
    this.projectBoard.dispose()
  }
}
