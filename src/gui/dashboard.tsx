import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePlugin, type ServerRef } from "@opencode/plugin/gui"
import type { JobView, TaskfeedSnapshot } from "../ui/contracts.js"
import { TaskfeedDashboardController, type DashboardState } from "../client/dashboard.js"
import { resolveSessionTarget } from "../client/session-target.js"
import { nativeProjectCapabilities, readSyncedProjectList, type SyncedProjectStore } from "../client/projects.js"
import { createProjectLive } from "../client/project-live.js"
import {
  ProjectBoardController,
  projectBoardMutable,
  type ProjectBoardState,
} from "../client/project-board.js"
import type { ProjectCatalogEntry, ProjectRef } from "../project-contract.js"
import { ProjectRefSchema } from "../project-contract.js"
import { TaskfeedRpc } from "../rpc.js"
import { safeGitHubUrl } from "../ui/links.js"
import { filterAggregateJobs, projectFilterValue, type AggregateJob } from "../ui/view-model.js"
import { TaskfeedDesktopActions, type TaskfeedActionUI } from "./actions.js"
import { createAggregateJobActions, createProjectBoardActions } from "./project-actions.js"
import { LANE_HUES, TASKFEED_LANES, groupJobsByLane, jobCardSummary, laneForJob, resolveKanbanSelection, type TaskfeedLaneID } from "../ui/kanban.js"

export const GUI_CSS = `
:root {
${TASKFEED_LANES.map((lane) => `  --tf-lane-${lane.id}: ${LANE_HUES[lane.id].light};`).join("\n")}
}
@media (prefers-color-scheme: dark) {
  :root {
${TASKFEED_LANES.map((lane) => `    --tf-lane-${lane.id}: ${LANE_HUES[lane.id].dark};`).join("\n")}
  }
}
.tf-surface { display:flex; flex-direction:column; height:100%; min-height:0; container-type:inline-size; overflow:hidden; }
.tf-surface.tf-docked { height:min(45vh, 480px); min-height:220px; border-top:1px solid var(--border-weak-base); background:var(--background-base); }
.tf-surface-header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 12px; border-bottom:1px solid var(--border-weak-base); }
.tf-dashboard { display:flex; flex:1; flex-direction:column; gap:12px; min-height:0; overflow:auto; padding:12px; }
.tf-summary { display:flex; flex-wrap:wrap; gap:6px 16px; opacity:.78; }
.tf-section { display:flex; flex-direction:column; gap:8px; }
.tf-heading { font-weight:600; }
.tf-project { display:flex; align-items:center; justify-content:space-between; gap:12px; border:1px solid var(--border-weak-base); border-radius:8px; padding:10px; }
.tf-main { min-width:0; display:flex; flex-direction:column; gap:3px; }
.tf-title { font-weight:600; overflow-wrap:anywhere; }
.tf-muted { opacity:.68; overflow-wrap:anywhere; }
.tf-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.tf-filter { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.tf-list { display:flex; flex-direction:column; gap:6px; }
.tf-board { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:8px; flex:1; min-height:180px; }
.tf-board[data-lanes="4"] { grid-template-columns:repeat(4,minmax(0,1fr)); }
.tf-lane { display:flex; min-width:0; flex-direction:column; gap:8px; overflow:auto; border:1px solid var(--border-weak-base); border-radius:6px; padding:8px; }
.tf-lane[data-active="true"] { border-color:currentColor; }
.tf-lane-heading { display:flex; align-items:center; justify-content:space-between; gap:4px; font-weight:600; }
${TASKFEED_LANES.map((lane) => `.tf-lane[data-lane="${lane.id}"] { border-top:2px solid var(--tf-lane-${lane.id}); }
.tf-lane[data-lane="${lane.id}"] .tf-lane-heading, .tf-lane-nav button[data-active="true"][data-lane="${lane.id}"] { color:var(--tf-lane-${lane.id}); }`).join("\n")}
.tf-lane-nav { display:none; }
.tf-lane-card { display:flex; width:100%; flex-direction:column; gap:4px; align-items:flex-start; text-align:left; color:inherit; background:transparent; border:1px solid var(--border-weak-base); border-radius:6px; padding:8px; cursor:pointer; }
.tf-lane-card:hover { border-color:currentColor; }
.tf-lane-card:focus-visible { outline:2px solid currentColor; outline-offset:2px; }
.tf-lane-card[data-selected="true"] { border-color:currentColor; }
.tf-lane-card-title { font-weight:600; overflow-wrap:anywhere; }
.tf-lane-card-summary { opacity:.68; overflow-wrap:anywhere; }
.tf-lane-card-meta { opacity:.8; overflow-wrap:anywhere; }
.tf-error { color:var(--text-critical-base); overflow-wrap:anywhere; }
.tf-warning { color:var(--text-warning-base); overflow-wrap:anywhere; }
.tf-detail { border-top:1px solid var(--border-weak-base); padding-top:10px; display:flex; flex-direction:column; gap:7px; }
@container (max-width: 899px) {
  .tf-board { display:block; min-height:180px; }
  .tf-lane { display:none; height:100%; }
  .tf-lane[data-active="true"] { display:flex; }
  .tf-lane-nav { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:4px; }
  .tf-lane-nav[data-lanes="4"] { grid-template-columns:repeat(4,minmax(0,1fr)); }
  .tf-lane-nav button { min-width:0; padding:6px 3px; border:1px solid var(--border-weak-base); border-radius:5px; background:transparent; color:inherit; overflow-wrap:anywhere; }
  .tf-lane-nav button[data-active="true"] { border-color:currentColor; font-weight:600; }
}
@container (max-width: 520px) {
  .tf-lane-nav { grid-template-columns:repeat(3,minmax(0,1fr)); }
  .tf-lane-nav button:nth-child(4) { grid-column:span 2; }
  .tf-board { min-height:140px; }
  .tf-surface-header { padding:6px 8px; }
  .tf-dashboard { padding:8px; }
}
.tf-home-dock { display:flex; height:min(45vh, 480px); min-height:220px; flex-direction:column; overflow:hidden; border-top:1px solid var(--border-weak-base); }
.tf-home-dock .tf-dashboard { max-height:calc(min(45vh, 480px) - 48px); }
`

const emptyState = (): DashboardState => ({
  model: {
    projects: [], jobs: [], scope: "all", capacity: null, capacityError: null, capacityInconsistent: false,
    configuredProjects: 0, availableProjects: 0, queued: null, running: null, reviews: null,
    publishing: null, interventions: null,
  },
  loading: true,
  error: null,
})

function projectLabel(entry: ProjectCatalogEntry): string {
  if (entry.archived) return "Archived"
  if (entry.availability === "unavailable") return `Unavailable · ${entry.issue ?? "location"}`
  if (entry.inspection?.config === "invalid") return "Invalid config"
  if (!entry.inspection || (entry.inspection.config === "missing" && !entry.inspection.automation)) return "Not configured"
  if (!entry.inspection.automation) return "Automation unavailable"
  return `${entry.inspection.automation.enabled ? "Enabled" : "Disabled in .taskfeed.yaml"}${entry.inspection.automation.paused ? " · paused" : ""}`
}

export function TaskfeedDashboardSurface(props: {
  serverID: string
  anchorDirectory: string
  initialProject?: ProjectRef
  /** Resolve the project owning anchorDirectory from Taskfeed RPC instead of registry discovery. */
  autoResolveProject?: boolean
  docked?: boolean
  onClose?: () => void
}) {
  const ctx = usePlugin()
  const [dashboard, setDashboard] = createSignal<DashboardState>(emptyState())
  const [showAll, setShowAll] = createSignal(!props.initialProject && !props.autoResolveProject)
  const [project, setProject] = createSignal<ProjectRef | undefined>(props.initialProject)
  const [projectState, setProjectState] = createSignal<ProjectBoardState>({ loading: false, stale: false })
  const [selectedJobID, setSelectedJobID] = createSignal<string>()
  const [selectedLane, setSelectedLane] = createSignal<TaskfeedLaneID>("queued")
  const [laneChosen, setLaneChosen] = createSignal(false)
  const [working, setWorking] = createSignal(false)
  const [navError, setNavError] = createSignal<string>()
  const [dashboardRefresh, setDashboardRefresh] = createSignal(0)
  const [aggregateProject, setAggregateProject] = createSignal("all")
  const [aggregateLane, setAggregateLane] = createSignal<TaskfeedLaneID>("queued")
  const [aggregateLaneChosen, setAggregateLaneChosen] = createSignal(false)
  const [selectedAggregateKey, setSelectedAggregateKey] = createSignal<string>()
  const selectedJob = createMemo(() => {
    const jobs = projectState().snapshot?.jobs ?? []
    return selectedJobID() ? jobs.find((job) => job.jobID === selectedJobID()) : undefined
  })
  const board = createMemo(() => groupJobsByLane(projectState().snapshot?.jobs ?? []))
  const activeLane = createMemo(() => {
    const selected = selectedJob()
    return selected ? laneForJob(board(), selected.jobID) ?? selectedLane() : selectedLane()
  })
  const summary = () => dashboard().model
  const capacityLabel = createMemo(() => {
    const capacity = summary().capacity
    return capacity ? `${capacity.used}/${capacity.limit}` : "unknown"
  })
  const aggregateLanes = createMemo(() => TASKFEED_LANES.filter((lane) => lane.id !== "done"))
  const aggregateJobs = createMemo(() => {
    const project = aggregateProject()
    return filterAggregateJobs(summary().jobs, { project: project === "all" ? null : project })
  })
  const aggregateBoard = createMemo(() => groupJobsByLane(aggregateJobs()))
  const selectedAggregate = createMemo(() => {
    const key = selectedAggregateKey()
    return key ? summary().jobs.find((item) => item.key === key) : undefined
  })
  const activeAggregateLane = createMemo(() => {
    const selected = selectedAggregate()
    return selected ? laneForJob(aggregateBoard(), selected.jobID) ?? aggregateLane() : aggregateLane()
  })
  createEffect(() => {
    if (aggregateLaneChosen() || selectedAggregateKey()) return
    const first = aggregateLanes().find((lane) => aggregateBoard()[lane.id].length > 0)
    if (first && first.id !== aggregateLane()) setAggregateLane(first.id)
  })
  const aggregateProjectOptions = createMemo(() => [
    { value: "all", label: "All projects" },
    ...summary().projects.map((item) => ({ value: projectFilterValue(item.entry.project), label: item.entry.name })),
  ])
  const unreadableProjects = createMemo(() =>
    summary().projects.filter((item) => !item.overview && item.error !== null))
  const currentServer = (): ServerRef | undefined => ctx.servers.get(props.serverID)
  const serverLabel = () => currentServer()?.name ?? props.serverID
  const nativeCapabilities = () => {
    const server = currentServer()
    return server ? nativeProjectCapabilities(server.client) : undefined
  }
  const discoveryAvailable = () => {
    const capabilities = nativeCapabilities()
    return Boolean(capabilities?.location && capabilities.project && capabilities.worktree && capabilities.plugin)
  }

  const toast = (title: string, description?: string, variant: "default" | "success" | "error" = "default") =>
    ctx.toast.show({ title, description, variant })

  const applySnapshot = (next: TaskfeedSnapshot) => {
    const selection = resolveKanbanSelection(next.jobs, selectedJobID(), selectedLane(), laneChosen())
    setSelectedLane(selection.lane)
    setSelectedJobID(selection.jobID)
  }

  const projectBoard = new ProjectBoardController({
    server: currentServer,
    anchorDirectory: () => props.anchorDirectory,
    showAll,
    onState: setProjectState,
    onSnapshot: applySnapshot,
  })
  onCleanup(() => projectBoard.dispose())

  const displayProject = () => project() ?? projectState().project
  const currentSnapshot = () => projectState().snapshot
  const canControl = () => projectBoardMutable(projectState(), currentServer())
  const canRefresh = () => Boolean(currentServer()?.connected && !projectState().loading)

  createEffect(() => {
    if (!showAll()) return
    dashboardRefresh()
    const server = currentServer()
    if (!server?.connected) {
      setDashboard((current) => ({ ...current, loading: false, error: "OpenCode server is disconnected" }))
      return
    }
    const client = server.client
    const controller = new TaskfeedDashboardController({
      client,
      anchorDirectory: () => props.anchorDirectory,
      listProjects: async () => {
        const active = currentServer()
        if (!active || active.client !== client) return []
        // Reduced hosts (e.g. OpenCode Mobile) may construct server data without the project store.
        return readSyncedProjectList((active.data as { project?: SyncedProjectStore }).project)
      },
      onState: setDashboard,
    })
    controller.start()
    onCleanup(() => controller.dispose())
  })

  createEffect(() => {
    if (showAll()) return
    const target = project()
    if (!target && !props.autoResolveProject) {
      projectBoard.reset()
      return
    }
    const server = currentServer()
    if (!server?.connected) {
      projectBoard.disconnected()
      return
    }
    const live = createProjectLive({
      reduced: !discoveryAvailable(),
      refresh: () => void projectBoard.load(target),
      subscribeChanged: (onChange) =>
        server.client.rpc(TaskfeedRpc).events.on("changed", (event) => {
          if (target && event.location.directory !== target.canonical) return
          onChange()
        }),
      subscribeConnected: (onChange) => server.data.on("server.connected", onChange),
    })
    void projectBoard.load(target)
    onCleanup(() => live.dispose())
  })

  const actionUI = (): TaskfeedActionUI => ({
    confirm: (options) => ctx.dialogs.confirm(options),
    alert: (options) => ctx.dialogs.alert(options),
    prompt: (options) => ctx.dialogs.prompt(options),
    select: (options) => ctx.dialogs.select(options),
    toast: (options) => ctx.toast.show(options),
  })

  const actions = (): TaskfeedDesktopActions | undefined =>
    createProjectBoardActions({ board: projectBoard, ui: actionUI(), onSnapshot: applySnapshot })

  const aggregateActions = (item: AggregateJob): TaskfeedDesktopActions | undefined => {
    const server = currentServer()
    if (!server?.connected) return undefined
    const rpc = server.client.rpc(TaskfeedRpc)
    return createAggregateJobActions({
      rpc,
      directory: item.job.project.canonical,
      ui: actionUI(),
      scopeCurrent: () => currentServer()?.connected === true && currentServer()?.client === server.client,
      onSnapshot: () => setDashboardRefresh((value) => value + 1),
    })
  }

  const chooseProject = (entry: ProjectCatalogEntry, jobID?: string) => {
    const parsed = ProjectRefSchema.safeParse(entry.project)
    if (!parsed.success || entry.archived || entry.availability !== "available") return
    setNavError(undefined)
    projectBoard.reset()
    setSelectedJobID(jobID)
    setSelectedLane("queued")
    setLaneChosen(false)
    setShowAll(false)
    setProject(parsed.data)
  }

  const selectLane = (lane: TaskfeedLaneID) => {
    setLaneChosen(true)
    setSelectedLane(lane)
    setSelectedJobID(board()[lane][0]?.jobID)
  }

  const selectJob = (job: JobView) => {
    setLaneChosen(true)
    setSelectedJobID(job.jobID)
    setSelectedLane(laneForJob(board(), job.jobID) ?? selectedLane())
  }

  const filterAggregateProject = (value: string) => {
    setAggregateProject(value)
    setAggregateLaneChosen(false)
    setSelectedAggregateKey(undefined)
  }

  const selectAggregateLane = (lane: TaskfeedLaneID) => {
    setAggregateLaneChosen(true)
    setAggregateLane(lane)
    setSelectedAggregateKey(aggregateBoard()[lane][0]?.key)
  }

  const selectAggregateJob = (entry: AggregateJob) => {
    setAggregateLaneChosen(true)
    setSelectedAggregateKey(entry.key)
    setAggregateLane(laneForJob(aggregateBoard(), entry.jobID) ?? aggregateLane())
  }

  const openAggregateProject = (item: AggregateJob | undefined) => {
    if (!item) return
    const entry = summary().projects.find(
      (project) => projectFilterValue(project.entry.project) === projectFilterValue(item.job.project),
    )?.entry
    if (entry) chooseProject(entry, item.jobID)
  }

  const openSession = async (job: {
    project: ProjectRef
    sessionID: string | null
    workspaceDirectory: string | null
    task: { issueNumber: number }
  }) => {
    setNavError(undefined)
    const server = currentServer()
    if (!server?.connected) {
      setNavError("OpenCode server is disconnected")
      return
    }
    if (!job.sessionID) {
      setNavError(`No native session is associated with #${job.task.issueNumber}`)
      return
    }
    if (!nativeCapabilities()?.location) {
      setNavError("This OpenCode host cannot verify native session locations. Open the session from the session list.")
      return
    }
    setWorking(true)
    navigationController?.abort()
    const controller = new AbortController()
    navigationController = controller
    try {
      const result = await resolveSessionTarget({
        client: server.client,
        project: job.project,
        sessionID: job.sessionID,
        workspaceDirectory: job.workspaceDirectory,
        signal: controller.signal,
      })
      if (!result.ok) {
        setNavError(`Session navigation refused: ${result.reason}`)
        return
      }
      const currentProject = displayProject()
      if (
        (currentProject !== undefined && currentProject.canonical !== job.project.canonical) ||
        !server.connected ||
        server.client !== currentServer()?.client
      ) {
        setNavError("Project or server changed; select the job again before opening its session")
        return
      }
      ctx.tabs.open({ server: server.id, id: result.sessionID }, { focus: true })
      props.onClose?.()
    } finally {
      if (navigationController === controller) {
        navigationController = undefined
        setWorking(false)
      }
    }
  }

  const openGitHub = (value: string | null | undefined) => {
    const url = safeGitHubUrl(value)
    if (!url) {
      toast("GitHub link unavailable", "Only validated HTTPS issue and pull request URLs are opened.", "error")
      return
    }
    ctx.system.openExternal(url)
  }

  const job = () => selectedJob()
  const projectSummary = () => summary().projects.find((item) => item.entry.project.canonical === displayProject()?.canonical)
  let navigationController: AbortController | undefined
  onCleanup(() => navigationController?.abort())

  return (
    <div class={`tf-surface${props.docked ? " tf-docked" : ""}`}>
      <header class="tf-surface-header">
        <div class="tf-main">
          <strong>{showAll() ? (summary().scope === "current" ? "Taskfeed · Current project" : "Taskfeed · All projects") : displayProject() ? `Taskfeed · ${currentSnapshot()?.config.repository ?? projectSummary()?.entry.name ?? "Project"}` : "Taskfeed · Current project"}</strong>
          <span class="tf-muted">Server: {serverLabel()}{displayProject()?.canonical ? ` · ${displayProject()?.canonical}` : ""}</span>
        </div>
        <div class="tf-actions">
          <Show when={!showAll()}>
            <ctx.ui.Button size="small" variant="ghost" onClick={() => { setShowAll(true); setProject(undefined); projectBoard.reset(); setSelectedJobID(undefined); setSelectedLane("queued"); setNavError(undefined) }}>{discoveryAvailable() ? "All projects" : "Dashboard"}</ctx.ui.Button>
            <ctx.ui.Button size="small" variant="ghost" disabled={!canRefresh()} onClick={() => void projectBoard.load(project())}>Refresh</ctx.ui.Button>
          </Show>
          <Show when={props.onClose}>
            <ctx.ui.Button size="small" variant="ghost" onClick={props.onClose}>Close</ctx.ui.Button>
          </Show>
        </div>
      </header>
      <div class="tf-dashboard">
        <Show when={showAll()} fallback={(
          <Show when={currentSnapshot()} fallback={<div class="tf-muted">{projectState().loading ? "Loading project Taskfeed…" : projectState().error ?? "No Taskfeed project state is available."}</div>}>
            {(state) => (
              <>
                <Show when={projectState().stale}><div class="tf-warning">Showing last known state — refresh to validate.</div></Show>
                <div class="tf-summary">
                  <span>{state().config.repository ?? "Repository not configured"}</span>
                  <span>Automation {state().scheduler.enabled ? "enabled" : "disabled in .taskfeed.yaml"}{state().scheduler.paused ? " · paused" : ""}</span>
                  <span>Scheduler {state().scheduler.leader ? "owner" : "standby"} · {state().scheduler.ready ? "ready" : "preparing"}</span>
                  <span>Project capacity {state().scheduler.running}/{state().scheduler.concurrency}</span>
                  <span>Global {state().scheduler.capacityAvailable ? `${state().scheduler.globalUsed}/${state().scheduler.globalLimit}` : "unavailable"}</span>
                  <span>Config {state().config.status}</span>
                </div>
                <Show when={state().config.error}><div class="tf-error">{state().config.error}</div></Show>
                <Show when={state().scheduler.lastError}><div class="tf-warning">{state().scheduler.lastError}</div></Show>
                <div class="tf-actions">
                  <ctx.ui.Button disabled={!canControl()} onClick={() => void actions()?.refresh()}>Refresh</ctx.ui.Button>
                </div>
                <div class="tf-section">
                  <div class="tf-heading">Project controls</div>
                  <div class="tf-actions">
                    <ctx.ui.Button size="small" disabled={!canControl()} onClick={() => void actions()?.pause(state())}>{state().scheduler.paused ? "Resume scheduling" : "Pause scheduling"}</ctx.ui.Button>
                    <ctx.ui.Button size="small" disabled={!canControl()} onClick={() => void actions()?.enqueue()}>Re-enqueue issue</ctx.ui.Button>
                    <ctx.ui.Button size="small" disabled={!canControl()} onClick={() => void actions()?.maintenance()}>Maintenance</ctx.ui.Button>
                  </div>
                </div>
                <Show when={state().jobs.length === 0}><div class="tf-muted">No Taskfeed jobs yet. Label an issue ready from an authorized account.</div></Show>
                <div class="tf-lane-nav" role="tablist" aria-label="Taskfeed lanes">
                    {TASKFEED_LANES.map((lane) => (
                      <button type="button" role="tab" aria-selected={activeLane() === lane.id} data-active={activeLane() === lane.id} data-lane={lane.id} onClick={() => selectLane(lane.id)}>
                        {lane.label} {board()[lane.id].length}
                      </button>
                    ))}
                  </div>
                  <div class="tf-board" aria-label="Taskfeed Kanban board">
                    {TASKFEED_LANES.map((lane) => (
                      <section class="tf-lane" data-active={activeLane() === lane.id} data-lane={lane.id} aria-label={`${lane.label}, ${board()[lane.id].length} jobs`}>
                        <div class="tf-lane-heading"><span>{lane.label}</span><span>{board()[lane.id].length}</span></div>
                        <Show when={board()[lane.id].length > 0} fallback={<div class="tf-muted">No jobs</div>}>
                          {board()[lane.id].map((item) => (
                            <button type="button" class="tf-lane-card" data-selected={item.jobID === selectedJob()?.jobID} aria-pressed={item.jobID === selectedJob()?.jobID} onClick={() => selectJob(item)}>
                              <span class="tf-lane-card-title">#{item.task.issueNumber} {item.task.title}</span>
                              <span class="tf-lane-card-summary">{jobCardSummary(item)}</span>
                            </button>
                          ))}
                        </Show>
                      </section>
                    ))}
                  </div>
                <Show when={job()}>
                  {(item) => <JobDetails
                    job={item()}
                    working={working()}
                    disabled={!canControl()}
                    onOpenSession={() => void openSession({
                      project: { id: state().project.id, canonical: state().project.canonical },
                      sessionID: item().sessionID,
                      workspaceDirectory: item().workspaceDirectory,
                      task: { issueNumber: item().task.issueNumber },
                    })}
                    actions={actions()}
                    onGitHub={openGitHub}
                  />}
                </Show>
                <Show when={projectState().error}><div class="tf-error">{projectState().error}</div></Show>
                <Show when={navError()}><div class="tf-warning">{navError()}</div></Show>
              </>
            )}
          </Show>
        )}>
          <Show when={summary().scope === "current"}>
            <div class="tf-warning">
              Project discovery is unavailable on this OpenCode host. Showing the current session's project only; other projects and their totals are unknown, not zero. Global capacity is server-wide. The host synced project list was unavailable, so the full aggregate cannot be shown.
            </div>
            <Show when={props.autoResolveProject}>
              <ctx.ui.Button size="small" variant="ghost" onClick={() => setShowAll(false)}>Current project</ctx.ui.Button>
            </Show>
          </Show>
          <div class="tf-summary">
            <Show when={!dashboard().error} fallback={<span>Project state unavailable</span>}>
              <span>
                {summary().scope === "current"
                  ? "Current project"
                  : `${summary().configuredProjects} configured · ${summary().availableProjects} available`}
              </span>
            </Show>
            <span>Global capacity {capacityLabel()}</span>
            <span>Running {summary().running ?? "?"}</span>
            <span>Queued {summary().queued ?? "?"}</span>
            <span>Awaiting review {summary().reviews ?? "?"}</span>
            <span>Publishing {summary().publishing ?? "?"}</span>
            <span>Intervention {summary().interventions ?? "?"}</span>
            <Show when={summary().capacity?.ambiguous}><span>Retained capacity {summary().capacity?.ambiguous}</span></Show>
          </div>
          <Show when={dashboard().error}><div class="tf-error">{summary().scope === "current" ? "Current project state unavailable" : "Project registry unavailable"}: {dashboard().error}</div></Show>
          <Show when={summary().capacityError}><div class="tf-warning">Global capacity unavailable: {summary().capacityError}</div></Show>
          <Show when={summary().capacityInconsistent}><div class="tf-error">Project scheduler limits disagree with shared server capacity.</div></Show>
          <Show when={dashboard().loading}><div class="tf-muted">Refreshing registered projects…</div></Show>
          <Show when={unreadableProjects().length > 0}>
            <div class="tf-warning">
              Partial data: {unreadableProjects().map((item) => item.entry.name).join(", ")} could not be read. Their jobs and totals are unknown, not zero.
            </div>
          </Show>
          <div class="tf-section">
            <div class="tf-filter">
              <ctx.ui.Select label="Filter by project" options={aggregateProjectOptions()} value={aggregateProject()} onChange={filterAggregateProject} />
              <span class="tf-muted">{aggregateJobs().length} ongoing jobs</span>
            </div>
            <div class="tf-lane-nav" data-lanes={aggregateLanes().length} role="tablist" aria-label="Aggregate Taskfeed lanes">
              {aggregateLanes().map((lane) => (
                <button type="button" role="tab" aria-selected={activeAggregateLane() === lane.id} data-active={activeAggregateLane() === lane.id} onClick={() => selectAggregateLane(lane.id)}>
                  {lane.label} {aggregateBoard()[lane.id].length}
                </button>
              ))}
            </div>
            <Show
              when={aggregateJobs().length === 0}
              fallback={(
                <div class="tf-board" data-lanes={aggregateLanes().length} aria-label="Aggregate Taskfeed Kanban board">
                  {aggregateLanes().map((lane) => (
                    <section class="tf-lane" data-active={activeAggregateLane() === lane.id} aria-label={`${lane.label}, ${aggregateBoard()[lane.id].length} jobs`}>
                      <div class="tf-lane-heading"><span>{lane.label}</span><span>{aggregateBoard()[lane.id].length}</span></div>
                      <Show when={aggregateBoard()[lane.id].length > 0} fallback={<div class="tf-muted">No jobs</div>}>
                        {aggregateBoard()[lane.id].map((item) => (
                          <button type="button" class="tf-lane-card" data-selected={item.key === selectedAggregateKey()} aria-pressed={item.key === selectedAggregateKey()} onClick={() => selectAggregateJob(item)}>
                            <span class="tf-lane-card-meta">{item.projectName} · {item.job.task.repository}</span>
                            <span class="tf-lane-card-title">#{item.job.task.issueNumber} {item.job.task.title}</span>
                            <span class="tf-lane-card-summary">{item.status} · {item.job.priority} · {item.summary}</span>
                          </button>
                        ))}
                      </Show>
                    </section>
                  ))}
                </div>
              )}
            >
              <div class="tf-muted">{unreadableProjects().length > 0 ? "No ongoing jobs in the projects that could be read." : "No ongoing jobs across registered projects."}</div>
            </Show>
            <Show when={selectedAggregate()}>
              {(item) => <AggregateJobDetails
                item={item()}
                working={working()}
                disabled={!currentServer()?.connected}
                actions={aggregateActions(item())}
                onOpenProject={() => openAggregateProject(item())}
                onOpenSession={() => void openSession({
                  project: item().job.project,
                  sessionID: item().job.sessionID,
                  workspaceDirectory: item().job.workspaceDirectory,
                  task: { issueNumber: item().job.task.issueNumber },
                })}
                onGitHub={openGitHub}
              />}
            </Show>
            <Show when={navError()}><div class="tf-warning">{navError()}</div></Show>
          </div>
          <div class="tf-section">
            <div class="tf-heading">Projects</div>
            <div class="tf-list">
              <Show when={summary().projects.length > 0} fallback={<div class="tf-muted">{dashboard().loading ? "Loading registered projects…" : dashboard().error ? "Project list unavailable." : "No registered OpenCode projects found."}</div>}>
                {summary().projects.map((item) => (
                  <div class="tf-project">
                    <div class="tf-main">
                      <span class="tf-title">{item.entry.name} · {item.overview?.config.repository ?? item.entry.inspection?.repository ?? item.entry.project.canonical}</span>
                      <span class="tf-muted">{projectLabel(item.entry)} · {item.overview ? `scheduler ${item.overview.scheduler.leader ? "owner" : "standby"} · Q ${item.counts.queued ?? 0} · R ${item.counts.running ?? 0} · Review ${item.counts.review ?? 0} · Attention ${item.counts.intervention ?? 0}` : item.error ?? "No Taskfeed configuration"}</span>
                    </div>
                    <ctx.ui.Button size="small" disabled={item.entry.archived || item.entry.availability !== "available"} onClick={() => chooseProject(item.entry)}>Open project</ctx.ui.Button>
                  </div>
                ))}
              </Show>
            </div>
          </div>
          <ctx.ui.Button variant="ghost" onClick={() => setDashboardRefresh((value) => value + 1)}>Refresh dashboard</ctx.ui.Button>
        </Show>
      </div>
    </div>
  )
}

function AggregateJobDetails(props: {
  item: AggregateJob
  working: boolean
  disabled: boolean
  actions?: TaskfeedDesktopActions
  onOpenProject: () => void
  onOpenSession: () => void
  onGitHub: (url: string | null | undefined) => void
}) {
  const ctx = usePlugin()
  const job = () => props.item.job
  const asJobView = () => job() as unknown as JobView
  return (
    <div class="tf-detail">
      <div class="tf-title">#{job().task.issueNumber} {job().task.title}</div>
      <div class="tf-muted">{props.item.projectName} · {job().task.repository} · {job().project.canonical}</div>
      <div class="tf-muted">{job().status} · priority {job().priority} · execution {job().attempts} · {job().execution.type} {job().execution.name}</div>
      <Show when={job().queueReason}><div class="tf-muted">{job().queueReason}</div></Show>
      <Show when={job().workspaceDirectory}><div class="tf-muted">Worktree: {job().workspaceDirectory}</div></Show>
      <Show when={job().blocker}><div class="tf-warning">{job().blocker}</div></Show>
      <Show when={job().lastError && !job().blocker}><div class="tf-error">{job().lastError}</div></Show>
      <Show when={job().pullRequestNumber}><div class="tf-muted">Pull request #{job().pullRequestNumber}</div></Show>
      <div class="tf-heading">Navigation</div>
      <div class="tf-actions">
        <ctx.ui.Button size="small" onClick={props.onOpenProject}>Open project job</ctx.ui.Button>
        <Show when={job().sessionID}>
          <ctx.ui.Button size="small" disabled={props.disabled} busy={props.working} onClick={props.onOpenSession}>Open native session</ctx.ui.Button>
        </Show>
        <ctx.ui.Button size="small" variant="ghost" onClick={() => props.onGitHub(job().task.issueURL)}>GitHub issue</ctx.ui.Button>
        <Show when={job().pullRequestURL}>
          <ctx.ui.Button size="small" variant="ghost" onClick={() => props.onGitHub(job().pullRequestURL)}>Pull request</ctx.ui.Button>
        </Show>
      </div>
      <Show when={job().canRecoverOrphan === true || job().canDelete === true}>
        <div class="tf-heading">Job controls</div>
        <div class="tf-actions">
          <Show when={job().canRecoverOrphan === true}>
            <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.recoverOrphan(asJobView())}>Recover orphan</ctx.ui.Button>
          </Show>
          <Show when={job().canDelete === true}>
            <ctx.ui.Button size="small" disabled={props.disabled} variant="danger" onClick={() => void props.actions?.deleteJob(asJobView())}>Delete job</ctx.ui.Button>
          </Show>
        </div>
      </Show>
    </div>
  )
}

function JobDetails(props: {
  job: JobView
  working: boolean
  disabled: boolean
  onOpenSession: () => void
  actions?: TaskfeedDesktopActions
  onGitHub: (url: string | null | undefined) => void
}) {
  const ctx = usePlugin()
  const job = () => props.job
  return (
    <div class="tf-detail">
      <div class="tf-title">#{job().task.issueNumber} {job().task.title}</div>
      <div class="tf-muted">{job().status} · revision {job().revision} · execution {job().attempts} · priority {job().priority}</div>
      <Show when={job().branch}><div class="tf-muted">Branch: {job().branch}</div></Show>
      <Show when={job().commitSHA}><div class="tf-muted">Commit: {job().commitSHA}</div></Show>
      <Show when={job().workspaceDirectory}><div class="tf-muted">Worktree: {job().workspaceDirectory}</div></Show>
      <Show when={job().blocker}><div class="tf-warning">Blocker {job().blocker?.code}: {job().blocker?.message}</div><Show when={job().blocker?.action}><div class="tf-muted">{job().blocker?.action}</div></Show></Show>
      <Show when={job().waiting}><div class="tf-muted">{job().waiting?.message}</div></Show>
      <Show when={job().summary}><div class="tf-muted">{job().summary}</div></Show>
      <Show when={job().lastError && !job().blocker}><div class="tf-error">{job().lastError}</div></Show>
      <div class="tf-heading">Actions</div>
      <div class="tf-actions">
        <ctx.ui.Button size="small" disabled={props.disabled} onClick={props.onOpenSession} busy={props.working}>Open native session</ctx.ui.Button>
        <ctx.ui.Button size="small" variant="ghost" onClick={() => props.onGitHub(job().task.issueURL)}>GitHub issue</ctx.ui.Button>
        <Show when={job().pullRequestURL}><ctx.ui.Button size="small" variant="ghost" onClick={() => props.onGitHub(job().pullRequestURL)}>Pull request</ctx.ui.Button></Show>
        <Show when={!(["completed", "failed", "cancelled"] as const).includes(job().status as "completed" | "failed" | "cancelled")}>
          <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.cancel(job())}>Cancel</ctx.ui.Button>
        </Show>
        <Show when={job().status === "blocked" || job().status === "failed"}>
          <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.retry(job())}>Retry</ctx.ui.Button>
        </Show>
        <Show when={job().workspaceDirectory}><ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.cleanupWorkspace(job())}>Clean worktree</ctx.ui.Button></Show>
        <Show when={job().canRecoverOrphan === true}>
          <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.recoverOrphan(job())}>Recover orphan</ctx.ui.Button>
        </Show>
        <Show when={job().phase === "done"}>
          <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.archiveJob(job())}>Archive job</ctx.ui.Button>
        </Show>
        <Show when={job().canDelete === true}>
          <ctx.ui.Button size="small" disabled={props.disabled} variant="danger" onClick={() => void props.actions?.deleteJob(job())}>Delete job</ctx.ui.Button>
        </Show>
      </div>
    </div>
  )
}
