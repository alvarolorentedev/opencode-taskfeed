/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import { TaskfeedDashboardController, type DashboardState } from "../client/dashboard.js"
import { readSyncedProjectList } from "../client/projects.js"
import { resolveSessionTarget } from "../client/session-target.js"
import { TUI_DASHBOARD_PAGE, TUI_COMMAND } from "../commands.js"
import type { ProjectCatalogEntry, ProjectJob } from "../project-contract.js"
import { ProjectRefSchema } from "../project-contract.js"
import { safeGitHubUrl } from "../ui/links.js"
import { TASKFEED_LANES, groupJobsByLane, laneColor, laneForStatus, terminalText, type TaskfeedLaneID } from "../ui/kanban.js"
import { filterAggregateJobs, projectFilterValue, projectKey, type AggregateJob, type ProjectSummary } from "../ui/view-model.js"
import { deleteJobAction, recoverOrphanAction, type TuiActionUi, type TuiActionResult } from "./actions.js"
import { TaskfeedRpc } from "../rpc.js"
import type { TaskfeedRpcClient } from "./commands.js"

type DashboardItem =
  | { readonly kind: "project"; readonly key: string; readonly entry: ProjectCatalogEntry }
  | { readonly kind: "job"; readonly key: string; readonly item: AggregateJob }

function itemKey(item: DashboardItem): string {
  return item.key
}

function projectState(entry: ProjectCatalogEntry): string {
  if (entry.archived) return "Archived"
  if (entry.availability === "unavailable") return `Unavailable · ${entry.issue ?? "location"}`
  if (entry.inspection?.config === "invalid") return "Invalid config"
  if (!entry.inspection || (entry.inspection.config === "missing" && !entry.inspection.automation)) return "Not configured"
  if (!entry.inspection.automation) return "Automation unavailable"
  return `${entry.inspection.automation.enabled ? "Enabled" : "Disabled in .taskfeed.yaml"}${entry.inspection.automation.paused ? " · paused" : ""}`
}

function githubSummary(summary: ProjectSummary): string {
  const remote = summary.overview?.scheduler.remote
  const repository = summary.overview?.config.repository
  if (!remote || !repository) return ""
  const operations = Object.values(remote.diagnostics.repositories[repository] ?? {})
  const known = operations.reduce((total, item) => total + item.knownRequests, 0)
  const core = remote.diagnostics.resources.core
  const graphql = remote.diagnostics.resources.graphql
  const allowance = [
    core?.remaining === undefined ? undefined : `core ${core.remaining} remaining`,
    graphql?.remaining === undefined ? undefined : `GraphQL ${graphql.remaining} remaining`,
  ].filter(Boolean).join(" · ") || "allowance unknown"
  return remote.available
    ? ` · GitHub ${known} known API requests · ${allowance}`
    : ` · GitHub deferred until ${new Date(remote.retryAt!).toISOString()} · ${allowance}`
}

const AGGREGATE_LANES = TASKFEED_LANES.filter((lane) => lane.id !== "done")

export function TaskfeedDashboardPage() {
  const context = usePlugin()
  const anchorDirectory = () => (context.location ?? context.data.location.default()).directory
  const [state, setState] = createSignal<DashboardState>({
    model: {
      repositories: [], projects: [], jobs: [], scope: "all", capacity: null, capacityError: null, capacityInconsistent: false,
      configuredProjects: 0, availableProjects: 0, queued: null, running: null, reviews: null,
      publishing: null, interventions: null, conditions: [],
    },
    loading: true,
    error: null,
  })
  const [projectFilter, setProjectFilter] = createSignal("all")
  const [activeLane, setActiveLane] = createSignal<TaskfeedLaneID>("queued")
  const [laneChosen, setLaneChosen] = createSignal(false)
  const [selectedKey, setSelectedKey] = createSignal<string | undefined>()
  const [working, setWorking] = createSignal(false)
  const [detailError, setDetailError] = createSignal<string | undefined>()
  const [operation, setOperation] = createSignal<TuiActionResult | undefined>()
  const client = context.client
  const controller = new TaskfeedDashboardController({
    client,
    anchorDirectory,
    listProjects: () => readSyncedProjectList(context.data.project),
    onState: setState,
  })
  let navigationController: AbortController | undefined
  const model = () => state().model
  const capacityLabel = () => {
    const capacity = model().capacity
    return capacity ? `${capacity.used}/${capacity.limit}` : "unknown"
  }
  const projectFilters = createMemo(() => [
    { value: "all", label: "All projects" },
    ...model().projects.map((summary) => ({ value: projectFilterValue(summary.entry.project), label: summary.entry.name })),
  ])
  const filterLabel = () =>
    projectFilters().find((option) => option.value === projectFilter())?.label ?? "All projects"
  const jobs = createMemo(() => {
    const project = projectFilter()
    return filterAggregateJobs(model().jobs, { project: project === "all" ? null : project })
  })
  const lanes = createMemo(() => groupJobsByLane(jobs()))
  const laneJobs = createMemo(() => lanes()[activeLane()])
  createEffect(() => {
    if (laneChosen()) return
    const first = AGGREGATE_LANES.find((lane) => lanes()[lane.id].length > 0)
    if (first && first.id !== activeLane()) setActiveLane(first.id)
  })
  createEffect(() => {
    const key = selectedKey()
    const item = key ? jobs().find((candidate) => `job:${candidate.key}` === key) : undefined
    if (!item) return
    const lane = laneForStatus(item.status)
    if (lane !== "done" && lane !== activeLane()) setActiveLane(lane)
  })
  const items = createMemo<DashboardItem[]>(() => [
    ...model().projects.map((summary) => ({
      kind: "project" as const,
      key: `project:${projectKey(summary.entry.project)}`,
      entry: summary.entry,
    })),
    ...laneJobs().map((item) => ({
      kind: "job" as const,
      key: `job:${item.key}`,
      item,
    })),
  ])
  const selected = createMemo(() => {
    const list = items()
    return list.find((item) => itemKey(item) === selectedKey()) ?? list[0]
  })
  const selectedJob = createMemo(() => {
    const item = selected()
    return item?.kind === "job" ? item.item.job : undefined
  })
  const onPage = () => {
    const route = context.ui.router.current()
    return route.type === "plugin" && route.name === TUI_DASHBOARD_PAGE
  }

  const move = (delta: number) => {
    const list = items()
    if (list.length === 0) return
    const current = list.findIndex((item) => itemKey(item) === itemKey(selected()!))
    const next = (Math.max(0, current) + delta + list.length) % list.length
    setSelectedKey(itemKey(list[next]!))
    setDetailError(undefined)
  }

  const chooseLane = (delta: number) => {
    setLaneChosen(true)
    const current = AGGREGATE_LANES.findIndex((lane) => lane.id === activeLane())
    const next = AGGREGATE_LANES[(current + delta + AGGREGATE_LANES.length) % AGGREGATE_LANES.length]!
    setActiveLane(next.id)
    const first = lanes()[next.id][0]
    setSelectedKey(first ? `job:${first.key}` : undefined)
    setDetailError(undefined)
  }

  const cycleProjectFilter = () => {
    const list = projectFilters()
    const current = list.findIndex((option) => option.value === projectFilter())
    const next = list[(current + 1) % list.length] ?? list[0]!
    setProjectFilter(next.value)
    setLaneChosen(false)
    setSelectedKey(undefined)
    setDetailError(undefined)
  }

  const openSession = async (job: ProjectJob) => {
    if (working()) return
    if (!job.sessionID) {
      setDetailError(`No native session is associated with #${job.task.issueNumber}`)
      return
    }
    setWorking(true)
    navigationController?.abort()
    const navigation = new AbortController()
    navigationController = navigation
    try {
      const result = await resolveSessionTarget({
        client,
        project: job.project,
        sessionID: job.sessionID,
        workspaceDirectory: job.workspaceDirectory,
        signal: navigation.signal,
      })
      if (navigation.signal.aborted) return
      if (!result.ok) {
        setDetailError(`Session navigation refused: ${result.reason}`)
        return
      }
      if (context.ui.tabs.enabled()) context.ui.tabs.focus(result.sessionID)
      context.ui.router.navigate({ type: "session", sessionID: result.sessionID })
    } finally {
      if (navigationController === navigation) {
        navigationController = undefined
        setWorking(false)
      }
    }
  }

  const openSelected = async () => {
    if (working()) return
    const item = selected()
    if (!item) return
    setDetailError(undefined)
    if (item.kind === "project") {
      const project = ProjectRefSchema.safeParse(item.entry.project)
      if (!project.success || item.entry.archived || item.entry.availability !== "available") {
        setDetailError("This project is unavailable for navigation")
        return
      }
      context.ui.router.navigate({
        type: "plugin",
        name: TUI_COMMAND,
        data: { project: project.data },
      })
      return
    }
    await openSession(item.item.job)
  }

  const actionUi = (): TuiActionUi => ({
    confirm: async (options) => Boolean(await context.ui.dialog.confirm(options as never)),
    prompt: (options) => context.ui.dialog.prompt(options as never),
    alert: (options) => context.ui.dialog.alert(options as never),
  })

  const runSelectedJobAction = (perform: (job: ProjectJob, ui: TuiActionUi, directory: string, rpc: TaskfeedRpcClient) => Promise<TuiActionResult>) => {
    const job = selectedJob()
    if (!job || working()) return
    setWorking(true)
    setDetailError(undefined)
    setOperation(undefined)
    void (async () => {
      try {
        const result = await perform(job, actionUi(), job.project.canonical, context.client.rpc(TaskfeedRpc))
        setOperation(result)
      } catch (cause) {
        setDetailError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setWorking(false)
        await controller.refresh()
      }
    })()
  }

  const recoverSelectedOrphan = () => runSelectedJobAction((job, ui, directory, rpc) =>
    recoverOrphanAction({ rpc, directory, job, ui }))
  const deleteSelectedJob = () => runSelectedJobAction((job, ui, directory, rpc) =>
    deleteJobAction({ rpc, directory, job, ui }))

  context.keymap.layer(() => ({
    mode: "global",
    enabled: () => onPage() && !working(),
    priority: 20,
    commands: [
      { id: "taskfeed.dashboard.next", title: "Next Taskfeed dashboard item", bind: "down", run: () => move(1) },
      { id: "taskfeed.dashboard.previous", title: "Previous Taskfeed dashboard item", bind: "up", run: () => move(-1) },
      { id: "taskfeed.dashboard.lane.next", title: "Next aggregate lane", bind: "right", run: () => chooseLane(1) },
      { id: "taskfeed.dashboard.lane.previous", title: "Previous aggregate lane", bind: "left", run: () => chooseLane(-1) },
      { id: "taskfeed.dashboard.filter", title: "Cycle aggregate project filter", bind: "f", run: cycleProjectFilter },
      { id: "taskfeed.dashboard.open", title: "Open Taskfeed dashboard item", bind: "enter", run: () => void openSelected() },
      { id: "taskfeed.dashboard.refresh", title: "Refresh Taskfeed dashboard", bind: "r", run: () => void controller.refresh() },
      { id: "taskfeed.dashboard.recover", title: "Recover ambiguous orphaned execution", bind: "o", run: recoverSelectedOrphan },
      { id: "taskfeed.dashboard.delete", title: "Permanently delete settled job", bind: "d", run: deleteSelectedJob },
      { id: "taskfeed.dashboard.back", title: "Open current Taskfeed project", bind: "b", run: () => context.ui.router.navigate({ type: "plugin", name: TUI_COMMAND }) },
    ],
  }))

  onMount(() => {
    controller.start()
  })
  const unsubscribeConnected = context.data.on("server.connected", () => void controller.refresh())
  onCleanup(() => {
    unsubscribeConnected()
    const pendingNavigation = navigationController
    navigationController = undefined
    pendingNavigation?.abort()
    controller.dispose()
  })

  const job = () => selectedJob()
  const laneLabel = () => AGGREGATE_LANES.find((lane) => lane.id === activeLane())?.label ?? "Lane"
  const activeJobKey = (entry: AggregateJob) => `job:${entry.key}`

  return (
    <box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} padding={1}>
      <text fg={context.theme.text.base}>TASKFEED — {model().scope === "current" ? "Current project" : "All projects"}</text>
      <text fg={context.theme.text.muted} wrapMode="none" truncate>
        {model().scope === "current"
          ? "Current project"
          : `Projects: ${model().configuredProjects} configured · ${model().availableProjects} available`} · Global {capacityLabel()} · Running {model().running ?? "?"} · Queued {model().queued ?? "?"} · Review {model().reviews ?? "?"} · Publishing {model().publishing ?? "?"} · Attention {model().interventions ?? "?"}
      </text>
      <Show when={model().scope === "current"}>
        <text fg={context.theme.text.feedback.warning.base}>
          Project discovery is unavailable on this host: other projects are unknown, not zero. Global capacity is server-wide.
        </text>
      </Show>
      <Show when={model().capacity?.ambiguous}>{(count) => <text fg={context.theme.text.feedback.warning.base}>Retained global capacity: {count()}</text>}</Show>
      <Show when={model().capacityInconsistent}>
        <text fg={context.theme.text.feedback.error.base}>Project scheduler limits disagree with the shared server capacity.</text>
      </Show>
      <Show when={state().error}>
        <text fg={context.theme.text.feedback.error.base}>{model().scope === "current" ? "Current project state unavailable" : "Project registry unavailable"}: {terminalText(state().error ?? "")}</text>
      </Show>
      <Show when={model().capacityError}>
        <text fg={context.theme.text.feedback.warning.base}>Global capacity unavailable: {model().capacityError}</text>
      </Show>
      <Show when={state().loading}>
        <text fg={context.theme.text.muted}>Refreshing Taskfeed projects…</text>
      </Show>
      <text> </text>
      <text fg={context.theme.text.faint}>PROJECTS</text>
      <Show when={model().repositories.length > 0} fallback={<text fg={context.theme.text.muted}>No supervised Taskfeed projects found.</text>}>
        {model().repositories.map((repository) => (
          <box flexDirection="column" marginBottom={1}>
            <text fg={context.theme.text.base} wrapMode="none" truncate>
              {terminalText(repository.name)} · {repository.state === "attention" ? "needs attention" : repository.state} · {terminalText(repository.repository)} · {repository.projects.length} checkout{repository.projects.length === 1 ? "" : "s"} · Q {repository.counts.queued ?? "?"} · R {repository.counts.running ?? "?"} · Review {repository.counts.review ?? "?"} · Blocked {repository.counts.intervention ?? "?"}
              {repository.attention.length > 0 ? ` · ${repository.attention.length} needing action` : ""}
            </text>
            {repository.projects.map((summary) => {
              const entry = summary.entry
              const key = `project:${projectKey(entry.project)}`
              const active = selected()?.key === key
              return (
                <text fg={active ? context.theme.text.feedback.success.base : context.theme.text.base} wrapMode="none" truncate>
                  {active ? "›" : " "} {terminalText(entry.name)} · {terminalText(summary.overview?.config.repository ?? entry.inspection?.repository ?? entry.project.canonical)} · {projectState(entry)}
                  {summary.overview ? ` · Q ${summary.counts.queued ?? 0} · R ${summary.counts.running ?? 0} · Review ${summary.counts.review ?? 0} · Attention ${summary.counts.intervention ?? 0}` : ""}
                  {summary.overview ? ` · Scheduler ${summary.overview.scheduler.leader ? "owner" : "standby"}` : ""}
                  {githubSummary(summary)}
                  {summary.error ? ` · ${terminalText(summary.error)}` : ""}
                </text>
              )
            })}
            {repository.attention[0] ? (
              <text fg={context.theme.text.feedback.warning.base} wrapMode="none" truncate>
                {"  "}Needs action: {terminalText(repository.attention[0].reason)}
              </text>
            ) : null}
          </box>
        ))}
      </Show>
      <Show when={model().projects.some((summary) => !summary.overview && summary.error !== null)}>
        <text fg={context.theme.text.feedback.warning.base}>Partial data: unreadable projects are unknown, not zero.</text>
      </Show>
      <text> </text>
      <text fg={context.theme.text.faint}>Filter: {terminalText(filterLabel())} (f) · {jobs().length} ongoing jobs</text>
      <box flexDirection="row" flexWrap="wrap" gap={1}>
        {AGGREGATE_LANES.map((lane) => (
          <text fg={activeLane() === lane.id ? laneColor(lane.id, context.themeMode === "dark") : context.theme.text.muted}>
            {activeLane() === lane.id ? "› " : "  "}{lane.label} · {lanes()[lane.id].length}
          </text>
        ))}
      </box>
      <box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} border borderColor={laneColor(activeLane(), context.themeMode === "dark")} title={`${laneLabel()} · ${laneJobs().length}`}>
        <scrollbox flexGrow={1} flexBasis={0} minHeight={0} scrollY>
          <Show when={laneJobs().length > 0} fallback={<text fg={context.theme.text.muted}>No ongoing jobs in this lane.</text>}>
            {laneJobs().map((entry) => {
              const key = activeJobKey(entry)
              const active = selected()?.key === key
              return (
                <box flexDirection="column" border borderColor={active ? context.theme.text.feedback.info.base : context.theme.border.base}>
                  <text fg={active ? context.theme.text.feedback.info.base : context.theme.text.base}>
                    {active ? "› " : "  "}{terminalText(entry.projectName)} · {terminalText(entry.job.task.repository)}#{entry.job.task.issueNumber}
                  </text>
                  <text fg={context.theme.text.muted}>
                    {"  "}{terminalText(entry.job.task.title)} · {entry.status} · {entry.job.priority} · {terminalText(entry.summary)}
                  </text>
                </box>
              )
            })}
          </Show>
        </scrollbox>
      </box>
      <Show when={job()}>
        {(item) => (
          <box flexDirection="column">
            <text fg={context.theme.text.base}>#{item().task.issueNumber} {terminalText(item().task.title)}</text>
            <text fg={context.theme.text.muted}>
              {terminalText(item().project.canonical)} · {item().status} · priority {item().priority} · execution {item().attempts} ·{" "}
              {item().execution.type} {terminalText(item().execution.name)} · session {terminalText(item().sessionID ?? "none")}
            </text>

            <Show when={item().queueReason}>
              <text fg={context.theme.text.muted}>{terminalText(item().queueReason ?? "")}</text>
            </Show>
            <Show when={item().workspaceDirectory}>
              <text fg={context.theme.text.muted}>Worktree: {terminalText(item().workspaceDirectory ?? "")}</text>
            </Show>
            <Show when={item().blocker}>
              <text fg={context.theme.text.feedback.warning.base}>{terminalText(item().blocker ?? "")}</text>
            </Show>
            <Show when={item().lastError}>
              <text fg={context.theme.text.feedback.error.base}>{terminalText(item().lastError ?? "")}</text>
            </Show>
            <text fg={context.theme.text.faint}>
              Issue {safeGitHubUrl(item().task.issueURL)
                ? <a href={safeGitHubUrl(item().task.issueURL)!}>#{item().task.issueNumber}</a>
                : terminalText(item().task.issueURL)}
              {item().pullRequestURL ? <> · PR {safeGitHubUrl(item().pullRequestURL)
                ? <a href={safeGitHubUrl(item().pullRequestURL)!}>{terminalText(item().pullRequestURL ?? "")}</a>
                : terminalText(item().pullRequestURL ?? "")}</> : ""}
            </text>
          </box>
        )}
      </Show>
      <Show when={detailError()}>
        <text fg={context.theme.text.feedback.warning.base}>{detailError()}</text>
      </Show>
      <Show when={operation()}>
        {(result) => (
          <text fg={result().outcome === "succeeded" ? context.theme.text.feedback.success.base : context.theme.text.feedback.warning.base}>
            {result().label}: {result().outcome}{result().message ? ` — ${terminalText(result().message ?? "")}` : ""}
          </text>
        )}
      </Show>
      <Show when={working()}>
        <text fg={context.theme.text.feedback.info.base}>Taskfeed operation in progress…</text>
      </Show>
      <text fg={context.theme.text.faint} wrapMode="none" truncate>←/→ lane · ↑/↓ item · enter open project/session · o recover orphan · d delete · f filter · r refresh · b current project</text>
    </box>
  )
}
