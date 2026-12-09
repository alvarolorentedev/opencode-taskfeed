import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePlugin, type ServerRef } from "@opencode/plugin/gui"
import type { JobView, TaskfeedSnapshot } from "../core/types.js"
import { TaskfeedDashboardController, type DashboardState } from "../client/dashboard.js"
import { resolveSessionTarget } from "../client/session-target.js"
import { waitForTaskfeed } from "../client/activation.js"
import { nativeProjectCapabilities, resolveCurrentProject } from "../client/projects.js"
import { withRequestTimeout } from "../client/request.js"
import type { ProjectCatalogEntry, ProjectRef } from "../project-contract.js"
import { ProjectRefSchema } from "../project-contract.js"
import { TaskfeedRpc } from "../rpc.js"
import { safeGitHubUrl } from "../ui/links.js"
import { executionOutcomeText } from "../core/comments.js"
import { TaskfeedDesktopActions } from "./actions.js"
import { TASKFEED_LANES, groupJobsByLane, jobCardSummary, laneForJob, resolveKanbanSelection, type TaskfeedLaneID } from "../ui/kanban.js"

export const GUI_CSS = `
.tf-surface { display:flex; flex-direction:column; height:100%; min-height:0; container-type:inline-size; overflow:hidden; }
.tf-surface.tf-docked { height:min(45vh, 480px); min-height:220px; border-top:1px solid var(--border-weak-base); background:var(--background-base); }
.tf-surface-header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 12px; border-bottom:1px solid var(--border-weak-base); }
.tf-dashboard { display:flex; flex:1; flex-direction:column; gap:12px; min-height:0; overflow:auto; padding:12px; }
.tf-summary { display:flex; flex-wrap:wrap; gap:6px 16px; opacity:.78; }
.tf-section { display:flex; flex-direction:column; gap:8px; }
.tf-heading { font-weight:600; }
.tf-project, .tf-job { display:flex; align-items:center; justify-content:space-between; gap:12px; border:1px solid var(--border-weak-base); border-radius:8px; padding:10px; }
.tf-main { min-width:0; display:flex; flex-direction:column; gap:3px; }
.tf-title { font-weight:600; overflow-wrap:anywhere; }
.tf-muted { opacity:.68; overflow-wrap:anywhere; }
.tf-actions { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.tf-list { display:flex; flex-direction:column; gap:6px; }
.tf-board { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:8px; flex:1; min-height:180px; }
.tf-lane { display:flex; min-width:0; flex-direction:column; gap:8px; overflow:auto; border:1px solid var(--border-weak-base); border-radius:6px; padding:8px; }
.tf-lane[data-active="true"] { border-color:currentColor; }
.tf-lane-heading { display:flex; align-items:center; justify-content:space-between; gap:4px; font-weight:600; }
.tf-lane-nav { display:none; }
.tf-lane-card { display:flex; width:100%; flex-direction:column; gap:4px; align-items:flex-start; text-align:left; color:inherit; background:transparent; border:1px solid var(--border-weak-base); border-radius:6px; padding:8px; cursor:pointer; }
.tf-lane-card:hover { border-color:currentColor; }
.tf-lane-card:focus-visible { outline:2px solid currentColor; outline-offset:2px; }
.tf-lane-card[data-selected="true"] { border-color:currentColor; }
.tf-lane-card-title { font-weight:600; overflow-wrap:anywhere; }
.tf-lane-card-summary { opacity:.68; overflow-wrap:anywhere; }
.tf-error { color:var(--text-critical-base); overflow-wrap:anywhere; }
.tf-warning { color:var(--text-warning-base); overflow-wrap:anywhere; }
.tf-detail { border-top:1px solid var(--border-weak-base); padding-top:10px; display:flex; flex-direction:column; gap:7px; }
@container (max-width: 899px) {
  .tf-board { display:block; min-height:180px; }
  .tf-lane { display:none; height:100%; }
  .tf-lane[data-active="true"] { display:flex; }
  .tf-lane-nav { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:4px; }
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
    projects: [], capacity: null, capacityError: null, capacityInconsistent: false,
    configuredProjects: 0, availableProjects: 0, queued: 0, running: 0, reviews: 0,
    interventions: 0, attention: [],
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
  return `${entry.inspection.automation.enabled ? "Enabled" : "Disabled"}${entry.inspection.automation.paused ? " · paused" : ""}`
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
  const [snapshot, setSnapshot] = createSignal<TaskfeedSnapshot>()
  const [selectedJobID, setSelectedJobID] = createSignal<string>()
  const [selectedLane, setSelectedLane] = createSignal<TaskfeedLaneID>("queued")
  const [laneChosen, setLaneChosen] = createSignal(false)
  const [loadingProject, setLoadingProject] = createSignal(false)
  const [projectError, setProjectError] = createSignal<string>()
  const [working, setWorking] = createSignal(false)
  const [navError, setNavError] = createSignal<string>()
  const [refreshVersion, setRefreshVersion] = createSignal(0)
  const [dashboardRefresh, setDashboardRefresh] = createSignal(0)
  const selectedJob = createMemo(() => {
    const jobs = snapshot()?.jobs ?? []
    return selectedJobID() ? jobs.find((job) => job.jobID === selectedJobID()) : undefined
  })
  const board = createMemo(() => groupJobsByLane(snapshot()?.jobs ?? []))
  const activeLane = createMemo(() => {
    const selected = selectedJob()
    return selected ? laneForJob(board(), selected.jobID) ?? selectedLane() : selectedLane()
  })
  const currentServer = (): ServerRef | undefined => ctx.servers.get(props.serverID)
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

  const rpc = () => currentServer()?.client.rpc(TaskfeedRpc)

  const applySnapshot = (next: TaskfeedSnapshot) => {
    setSnapshot(next)
    const selection = resolveKanbanSelection(next.jobs, selectedJobID(), selectedLane(), laneChosen())
    setSelectedLane(selection.lane)
    setSelectedJobID(selection.jobID)
  }

  const loadSnapshot = async (target: ProjectRef | undefined, signal: AbortSignal): Promise<ProjectRef | undefined> => {
    const server = currentServer()
    if (!server?.connected) throw new Error("OpenCode server is disconnected")
    const capabilities = nativeProjectCapabilities(server.client)
    if (!target) {
      let resolved: Awaited<ReturnType<typeof resolveCurrentProject>>
      try {
        resolved = await resolveCurrentProject({ client: server.client, directory: props.anchorDirectory, signal })
      } catch (error) {
        throw new Error(`Could not load this session's Taskfeed project: ${errorText(error)}`)
      }
      const activeServer = currentServer()
      if (signal.aborted || showAll() || !activeServer?.connected || activeServer.client !== server.client) return undefined
      applySnapshot(resolved.snapshot)
      setProject(resolved.project)
      setProjectError(undefined)
      return resolved.project
    }
    if (capabilities.location) {
      const location = await withRequestTimeout(signal, 12_000, (requestSignal) =>
        server.client.location.get({ location: { directory: target.canonical } }, { signal: requestSignal }),
      )
      if (
        location.directory !== target.canonical ||
        location.project.id !== target.id ||
        location.project.canonical !== target.canonical
      ) throw new Error("OpenCode project identity changed; refusing to open this Taskfeed project")
    }
    if (capabilities.plugin) {
      const active = await waitForTaskfeed(server.client, target.canonical, signal)
      if (!active) throw new Error("Taskfeed did not become active in this project")
    }
    const next = await withRequestTimeout(signal, 12_000, (requestSignal) =>
      server.client.rpc(TaskfeedRpc).getSnapshot({}, { location: { directory: target.canonical }, signal: requestSignal }),
    )
    if (next.project.id !== target.id || next.project.canonical !== target.canonical) {
      throw new Error("Taskfeed returned a different project than the selected registry entry")
    }
    const activeServer = currentServer()
    const activeProject = project()
    if (
      signal.aborted ||
      showAll() ||
      activeProject?.id !== target.id ||
      activeProject.canonical !== target.canonical ||
      !activeServer?.connected ||
      activeServer.client !== server.client
    ) return undefined
    applySnapshot(next)
    setProjectError(undefined)
    return target
  }

  createEffect(() => {
    if (!showAll() || !discoveryAvailable()) return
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
      onState: setDashboard,
    })
    controller.start()
    onCleanup(() => controller.dispose())
  })

  createEffect(() => {
    if (showAll()) {
      setLoadingProject(false)
      return
    }
    const target = project()
    if (!target && !props.autoResolveProject) {
      setSnapshot(undefined)
      setLoadingProject(false)
      return
    }
    refreshVersion()
    const server = currentServer()
    if (!server?.connected) {
      setProjectError("OpenCode server is disconnected")
      setLoadingProject(false)
      return
    }
    const controller = new AbortController()
    let changeTimer: ReturnType<typeof setTimeout> | undefined
    setLoadingProject(true)
    setProjectError(undefined)
    const subscribeChanged = () => {
      try {
        return server.client.rpc(TaskfeedRpc).events.on("changed", (event) => {
          if (target && event.location.directory !== target.canonical) return
          if (changeTimer) clearTimeout(changeTimer)
          changeTimer = setTimeout(() => setRefreshVersion((value) => value + 1), 250)
        })
      } catch {
        // Reduced remote hosts may not forward plugin events; the Refresh button remains the reliable path.
        return () => {}
      }
    }
    const unsubscribe = subscribeChanged()
    let unsubscribeConnected = () => {}
    try {
      unsubscribeConnected = server.data.on("server.connected", () => setRefreshVersion((value) => value + 1))
    } catch {
      // Reconnect events are optional on remote hosts.
    }
    void loadSnapshot(target, controller.signal).catch((error) => {
      if (!controller.signal.aborted) setProjectError(errorText(error))
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingProject(false)
    })
    onCleanup(() => {
      controller.abort()
      unsubscribe()
      unsubscribeConnected()
      if (changeTimer) clearTimeout(changeTimer)
    })
  })

  const actions = (): TaskfeedDesktopActions | undefined => {
    const target = project()
    const targetServer = currentServer()
    if (!target || !targetServer?.connected) return undefined
    const taskfeedRPC = rpc()
    if (!taskfeedRPC) return undefined
    return new TaskfeedDesktopActions({
      rpc: () => rpc() ?? taskfeedRPC,
      directory: target.canonical,
      scopeCurrent: () => {
        const currentProject = project()
        const server = currentServer()
        return currentProject?.id === target.id && currentProject.canonical === target.canonical &&
          server?.connected === true && server.client === targetServer.client
      },
      ui: {
        confirm: (options) => ctx.dialogs.confirm(options),
        alert: (options) => ctx.dialogs.alert(options),
        prompt: (options) => ctx.dialogs.prompt(options),
        select: (options) => ctx.dialogs.select(options),
        toast: (options) => ctx.toast.show(options),
      },
      onSnapshot: applySnapshot,
    })
  }

  const chooseProject = (entry: ProjectCatalogEntry) => {
    const parsed = ProjectRefSchema.safeParse(entry.project)
    if (!parsed.success || entry.archived || entry.availability !== "available") return
    setNavError(undefined)
    setSnapshot(undefined)
    setSelectedJobID(undefined)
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
      const currentProject = project()
      if (
        currentProject?.id !== job.project.id ||
        currentProject.canonical !== job.project.canonical ||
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

  const openAttentionProject = (entry: ProjectCatalogEntry) => chooseProject(entry)
  const summary = () => dashboard().model
  const currentSnapshot = () => snapshot()
  const job = () => selectedJob()
  const canControl = () => Boolean(project() && snapshot() && currentServer()?.connected && !loadingProject())
  const projectSummary = () => summary().projects.find((item) => item.entry.project.id === project()?.id && item.entry.project.canonical === project()?.canonical)
  let navigationController: AbortController | undefined
  onCleanup(() => navigationController?.abort())

  return (
    <div class={`tf-surface${props.docked ? " tf-docked" : ""}`}>
      <header class="tf-surface-header">
        <div class="tf-main">
          <strong>{showAll() ? "Taskfeed · All projects" : project() ? `Taskfeed · ${snapshot()?.config.repository ?? projectSummary()?.entry.name ?? "Project"}` : "Taskfeed · Current project"}</strong>
          <Show when={project()?.canonical}><span class="tf-muted">{project()?.canonical}</span></Show>
        </div>
        <div class="tf-actions">
          <Show when={!showAll()}>
            <ctx.ui.Button size="small" variant="ghost" onClick={() => { setShowAll(true); setProject(undefined); setSnapshot(undefined); setSelectedJobID(undefined); setSelectedLane("queued"); setNavError(undefined) }}>All projects</ctx.ui.Button>
          </Show>
          <Show when={props.autoResolveProject && !showAll()}>
            <ctx.ui.Button size="small" variant="ghost" onClick={() => setRefreshVersion((value) => value + 1)}>Refresh</ctx.ui.Button>
          </Show>
          <Show when={props.onClose}>
            <ctx.ui.Button size="small" variant="ghost" onClick={props.onClose}>Close</ctx.ui.Button>
          </Show>
        </div>
      </header>
      <div class="tf-dashboard">
        <Show when={showAll()} fallback={(
          <Show when={currentSnapshot()} fallback={<div class="tf-muted">{loadingProject() ? "Loading project Taskfeed…" : projectError() ?? "No Taskfeed project state is available."}</div>}>
            {(state) => (
              <>
                <div class="tf-summary">
                  <span>{state().config.repository ?? "Repository not configured"}</span>
                  <span>Automation {state().scheduler.enabled ? "enabled" : "disabled"}{state().scheduler.paused ? " · paused" : ""}</span>
                  <span>Scheduler {state().scheduler.leader ? "owner" : "standby"} · {state().scheduler.ready ? "ready" : "preparing"}</span>
                  <span>Project capacity {state().scheduler.running}/{state().scheduler.concurrency}</span>
                  <span>Global {state().scheduler.capacityAvailable ? `${state().scheduler.globalUsed}/${state().scheduler.globalLimit}` : "unavailable"}</span>
                  <span>Config {state().config.status}</span>
                </div>
                <Show when={state().config.error}><div class="tf-error">{state().config.error}</div></Show>
                <Show when={state().scheduler.lastError}><div class="tf-warning">{state().scheduler.lastError}</div></Show>
                <div class="tf-actions">
                  <ctx.ui.Button disabled={!canControl()} onClick={() => void actions()?.automation(state())}>{state().scheduler.enabled ? "Disable automation" : "Enable automation"}</ctx.ui.Button>
                  <ctx.ui.Button disabled={!canControl()} onClick={() => void actions()?.refresh()}>Refresh</ctx.ui.Button>
                </div>
                <div class="tf-section">
                  <div class="tf-heading">Project controls</div>
                  <div class="tf-actions">
                    <ctx.ui.Button size="small" disabled={!canControl()} onClick={() => void actions()?.pause(state())}>{state().scheduler.paused ? "Resume scheduling" : "Pause scheduling"}</ctx.ui.Button>
                    <ctx.ui.Button size="small" disabled={!canControl()} onClick={() => void actions()?.enqueue()}>Re-enqueue issue</ctx.ui.Button>
                    <ctx.ui.Button size="small" disabled={!canControl()} onClick={() => void actions()?.maintenance()}>Maintenance</ctx.ui.Button>
                    <ctx.ui.Button size="small" disabled={!canControl()} variant="danger" onClick={() => void actions()?.reset()}>Reset project</ctx.ui.Button>
                  </div>
                </div>
                <Show when={state().jobs.length === 0}><div class="tf-muted">No Taskfeed jobs yet. Label an issue ready from an authorized account.</div></Show>
                <div class="tf-lane-nav" role="tablist" aria-label="Taskfeed lanes">
                    {TASKFEED_LANES.map((lane) => (
                      <button type="button" role="tab" aria-selected={activeLane() === lane.id} data-active={activeLane() === lane.id} onClick={() => selectLane(lane.id)}>
                        {lane.label} {board()[lane.id].length}
                      </button>
                    ))}
                  </div>
                  <div class="tf-board" aria-label="Taskfeed Kanban board">
                    {TASKFEED_LANES.map((lane) => (
                      <section class="tf-lane" data-active={activeLane() === lane.id} aria-label={`${lane.label}, ${board()[lane.id].length} jobs`}>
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
                <Show when={projectError()}><div class="tf-error">{projectError()}</div></Show>
                <Show when={navError()}><div class="tf-warning">{navError()}</div></Show>
              </>
            )}
          </Show>
        )}>
          <Show when={discoveryAvailable()} fallback={(
            <div class="tf-section">
              <div class="tf-heading">All projects</div>
              <div class="tf-muted">Project discovery is unavailable on this OpenCode host. Open Taskfeed from a session to see that project's board.</div>
              <Show when={props.autoResolveProject}>
                <ctx.ui.Button variant="ghost" onClick={() => setShowAll(false)}>Current project</ctx.ui.Button>
              </Show>
            </div>
          )}>
          <div class="tf-summary">
            <Show when={!dashboard().error} fallback={<span>Project discovery unavailable</span>}>
              <span>{summary().configuredProjects} configured · {summary().availableProjects} available</span>
            </Show>
            <span>Running {summary().running ?? "?"}/{summary().capacity?.limit ?? "?"} global</span>
            <span>Queued {summary().queued ?? "?"}</span>
            <span>Awaiting review {summary().reviews ?? "?"}</span>
            <span>Intervention {summary().interventions ?? "?"}</span>
            <Show when={summary().capacity?.ambiguous}><span>Retained capacity {summary().capacity?.ambiguous}</span></Show>
          </div>
          <Show when={dashboard().error}><div class="tf-error">Project registry unavailable: {dashboard().error}</div></Show>
          <Show when={summary().capacityError}><div class="tf-warning">Global capacity unavailable: {summary().capacityError}</div></Show>
          <Show when={summary().capacityInconsistent}><div class="tf-error">Project scheduler limits disagree with shared server capacity.</div></Show>
          <Show when={dashboard().loading}><div class="tf-muted">Refreshing registered projects…</div></Show>
          <div class="tf-section">
            <div class="tf-heading">Projects</div>
            <div class="tf-list">
              <Show when={summary().projects.length > 0} fallback={<div class="tf-muted">{dashboard().loading ? "Loading registered projects…" : dashboard().error ? "Project list unavailable." : "No registered OpenCode projects found."}</div>}>
                {summary().projects.map((item) => (
                  <div class="tf-project">
                    <div class="tf-main">
                      <span class="tf-title">{item.entry.name} · {item.overview?.config.repository ?? item.entry.inspection?.repository ?? item.entry.project.canonical}</span>
                      <span class="tf-muted">{projectLabel(item.entry)} · {item.overview ? `scheduler ${item.overview.scheduler.leader ? "owner" : "standby"} · Q ${item.counts.queued ?? 0} · R ${item.counts.running ?? 0} · Review ${item.counts.review ?? 0} · Blocked ${item.counts.intervention ?? 0}` : item.error ?? "No Taskfeed configuration"}</span>
                    </div>
                    <ctx.ui.Button size="small" disabled={item.entry.archived || item.entry.availability !== "available"} onClick={() => chooseProject(item.entry)}>Open project</ctx.ui.Button>
                  </div>
                ))}
              </Show>
            </div>
          </div>
          <Show when={!dashboard().error}>
          <div class="tf-section">
            <div class="tf-heading">Attention</div>
            <div class="tf-list">
              <Show when={summary().attention.length > 0} fallback={<div class="tf-muted">No running, review, paused or blocked jobs need attention.</div>}>
                {summary().attention.map((item) => {
                  const entry = summary().projects.find((row) => row.entry.project.id === item.project.id && row.entry.project.canonical === item.project.canonical)?.entry
                  return (
                    <div class="tf-job">
                      <div class="tf-main">
                        <span class="tf-title">{item.status.toUpperCase()} · {item.task.repository}#{item.task.issueNumber} · {item.task.title}</span>
                        <span class="tf-muted">{entry?.name ?? item.project.id} · {item.workspaceDirectory ?? item.project.canonical}{item.blocker ? ` · ${item.blocker}` : ""}{item.executionOutcome ? ` · ${item.executionOutcome}` : ""}</span>
                      </div>
                      <div class="tf-actions">
                        <ctx.ui.Button size="small" variant="ghost" onClick={() => entry && openAttentionProject(entry)}>Project</ctx.ui.Button>
                        <Show when={item.sessionID}><ctx.ui.Button size="small" variant="ghost" onClick={() => void openSession(item)}>Session</ctx.ui.Button></Show>
                        <ctx.ui.Button size="small" variant="ghost" onClick={() => openGitHub(item.task.issueURL)}>Issue</ctx.ui.Button>
                        <Show when={item.pullRequestURL}><ctx.ui.Button size="small" variant="ghost" onClick={() => openGitHub(item.pullRequestURL)}>PR</ctx.ui.Button></Show>
                      </div>
                    </div>
                  )
                })}
              </Show>
            </div>
          </div>
          </Show>
          <ctx.ui.Button variant="ghost" onClick={() => setDashboardRefresh((value) => value + 1)}>Refresh dashboard</ctx.ui.Button>
          </Show>
        </Show>
      </div>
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
      <div class="tf-muted">{job().status} · revision {job().revision} · attempt {job().attempts} · feedback {job().feedbackIterations} · priority {job().priority}</div>
      <Show when={job().branch}><div class="tf-muted">Branch: {job().branch}</div></Show>
      <Show when={job().commitSHA}><div class="tf-muted">Commit: {job().commitSHA}</div></Show>
      <Show when={job().workspaceDirectory}><div class="tf-muted">Worktree: {job().workspaceDirectory}</div></Show>
      <Show when={job().blocker}><div class="tf-warning">Blocker {job().blocker?.code}: {job().blocker?.message}</div><Show when={job().blocker?.action}><div class="tf-muted">{job().blocker?.action}</div></Show></Show>
      <Show when={executionOutcomeText(job().executionOutcome)}>{(outcome) => <div class="tf-muted">{outcome()}</div>}</Show>
      <Show when={job().lastError}><div class="tf-error">{job().lastError}</div></Show>
      <div class="tf-heading">Actions</div>
      <div class="tf-actions">
        <ctx.ui.Button size="small" disabled={props.disabled} onClick={props.onOpenSession} busy={props.working}>Open native session</ctx.ui.Button>
        <ctx.ui.Button size="small" variant="ghost" onClick={() => props.onGitHub(job().task.issueURL)}>GitHub issue</ctx.ui.Button>
        <Show when={job().pullRequestURL}><ctx.ui.Button size="small" variant="ghost" onClick={() => props.onGitHub(job().pullRequestURL)}>Pull request</ctx.ui.Button></Show>
        <Show when={job().status === "queued"}><ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.dispatch(job())}>Dispatch</ctx.ui.Button></Show>
        <Show when={!(["completed", "failed", "cancelled"] as const).includes(job().status as "completed" | "failed" | "cancelled")}>
          <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.cancel(job())}>Cancel</ctx.ui.Button>
        </Show>
        <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.continueJob(job())}>Continue</ctx.ui.Button>
        <Show when={!job().commitSHA && job().status === "failed"}>
          <ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.retry(job())}>Retry execution</ctx.ui.Button>
        </Show>
        <Show when={job().status === "blocked"}><ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.recover(job())}>Recover</ctx.ui.Button></Show>
        <Show when={job().workspaceDirectory}><ctx.ui.Button size="small" disabled={props.disabled} onClick={() => void props.actions?.cleanupWorkspace(job())}>Clean worktree</ctx.ui.Button></Show>
                <ctx.ui.Button size="small" disabled={props.disabled} variant="danger" onClick={() => void props.actions?.deleteJob(job())}>Delete job</ctx.ui.Button>
      </div>
    </div>
  )
}
