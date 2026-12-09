/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import { TaskfeedDashboardController, type DashboardState } from "../client/dashboard.js"
import { resolveSessionTarget } from "../client/session-target.js"
import { TUI_DASHBOARD_PAGE, TUI_COMMAND } from "../commands.js"
import type { AttentionJob, ProjectCatalogEntry } from "../project-contract.js"
import { ProjectRefSchema } from "../project-contract.js"
import { safeGitHubUrl } from "../ui/links.js"
import { terminalText } from "../ui/kanban.js"

type DashboardItem =
  | { readonly kind: "project"; readonly key: string; readonly entry: ProjectCatalogEntry }
  | { readonly kind: "attention"; readonly key: string; readonly job: AttentionJob }

function itemKey(item: DashboardItem): string {
  return item.key
}

function projectKey(entry: ProjectCatalogEntry): string {
  return `${entry.project.id}\u0000${entry.project.canonical}`
}

function projectState(entry: ProjectCatalogEntry): string {
  if (entry.archived) return "Archived"
  if (entry.availability === "unavailable") return `Unavailable · ${entry.issue ?? "location"}`
  if (entry.inspection?.config === "invalid") return "Invalid config"
  if (!entry.inspection || (entry.inspection.config === "missing" && !entry.inspection.automation)) return "Not configured"
  if (!entry.inspection.automation) return "Automation unavailable"
  return `${entry.inspection.automation.enabled ? "Enabled" : "Disabled"}${entry.inspection.automation.paused ? " · paused" : ""}`
}

function attentionProjectName(job: AttentionJob): string {
  return `${job.project.id} · ${job.project.canonical}`
}

function githubSummary(summary: import("../ui/view-model.js").ProjectSummary): string {
  const remote = summary.overview?.scheduler.remote
  const repository = summary.overview?.config.repository
  if (!remote || !repository) return ""
  const operations = Object.values(remote.diagnostics.repositories[repository] ?? {})
  const known = operations.reduce((total, item) => total + item.knownRequests, 0)
  const estimated = operations.reduce((total, item) => total + item.estimatedRequests, 0)
  const unmeasured = operations.reduce((total, item) => total + item.unmeasuredApiInvocations, 0)
  const core = remote.diagnostics.resources.core
  const graphql = remote.diagnostics.resources.graphql
  const allowance = [
    core?.remaining === undefined ? undefined : `core ${core.remaining} remaining`,
    graphql?.remaining === undefined ? undefined : `GraphQL ${graphql.remaining} remaining`,
  ].filter(Boolean).join(" · ") || "allowance unknown"
  return remote.available
    ? ` · GitHub ${known} known${estimated > 0 ? `, ${estimated} estimated` : ""}${unmeasured > 0 ? `, ${unmeasured} unmeasured` : ""} API requests · ${allowance}`
    : ` · GitHub deferred until ${new Date(remote.retryAt!).toISOString()} · ${allowance}`
}

export function TaskfeedDashboardPage() {
  const context = usePlugin()
  const anchorDirectory = () => (context.location ?? context.data.location.default()).directory
  const [state, setState] = createSignal<DashboardState>({
    model: {
      projects: [], capacity: null, capacityError: null, capacityInconsistent: false,
      configuredProjects: 0, availableProjects: 0, queued: 0, running: 0, reviews: 0,
      interventions: 0, attention: [],
    },
    loading: true,
    error: null,
  })
  const [selectedKey, setSelectedKey] = createSignal<string | undefined>()
  const [working, setWorking] = createSignal(false)
  const [detailError, setDetailError] = createSignal<string | undefined>()
  const client = context.client
  const controller = new TaskfeedDashboardController({
    client,
    anchorDirectory,
    onState: setState,
  })
  let navigationController: AbortController | undefined
  const model = () => state().model
  const items = createMemo<DashboardItem[]>(() => [
    ...model().projects.map((summary) => ({
      kind: "project" as const,
      key: `project:${projectKey(summary.entry)}`,
      entry: summary.entry,
    })),
    ...model().attention.map((job) => ({
      kind: "attention" as const,
      key: `job:${job.project.id}:${job.jobID}`,
      job,
    })),
  ])
  const selected = createMemo(() => {
    const list = items()
    return list.find((item) => itemKey(item) === selectedKey()) ?? list[0]
  })
  const onPage = () => {
    const route = context.ui.router.current()
    return route.type === "plugin" && route.name === TUI_DASHBOARD_PAGE
  }

  const move = (delta: number) => {
    const list = items()
    if (list.length === 0) return
    const current = list.findIndex((item) => itemKey(item) === selected()?.key)
    const next = (Math.max(0, current) + delta + list.length) % list.length
    setSelectedKey(itemKey(list[next]!))
    setDetailError(undefined)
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
    if (!item.job.sessionID) {
      setDetailError(`No native session is associated with #${item.job.task.issueNumber}`)
      return
    }
    setWorking(true)
    navigationController?.abort()
    const navigation = new AbortController()
    navigationController = navigation
    try {
      const result = await resolveSessionTarget({
        client,
        project: item.job.project,
        sessionID: item.job.sessionID,
        workspaceDirectory: item.job.workspaceDirectory,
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

  context.keymap.layer(() => ({
    mode: "global",
    enabled: () => onPage() && !working(),
    priority: 20,
    commands: [
      { id: "taskfeed.dashboard.next", title: "Next Taskfeed dashboard item", bind: "down", run: () => move(1) },
      { id: "taskfeed.dashboard.previous", title: "Previous Taskfeed dashboard item", bind: "up", run: () => move(-1) },
      { id: "taskfeed.dashboard.open", title: "Open Taskfeed dashboard item", bind: "enter", run: () => void openSelected() },
      { id: "taskfeed.dashboard.refresh", title: "Refresh Taskfeed dashboard", bind: "r", run: () => void controller.refresh() },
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

  return (
    <box flexDirection="column" padding={1}>
      <text fg={context.theme.text.base}>TASKFEED — All projects</text>
      <text fg={context.theme.text.muted}>
        Projects: {model().configuredProjects} configured · {model().availableProjects} available · Running {model().running ?? "?"}/
        {model().capacity?.limit ?? "?"} global · Queued {model().queued ?? "?"} · Review {model().reviews ?? "?"} · Attention {model().interventions ?? "?"}
      </text>
      <Show when={model().capacity?.ambiguous}>{(count) => <text fg={context.theme.text.feedback.warning.base}>Retained global capacity: {count()}</text>}</Show>
      <Show when={model().capacityInconsistent}>
        <text fg={context.theme.text.feedback.error.base}>Project scheduler limits disagree with the shared server capacity.</text>
      </Show>
      <Show when={state().error}>
        <text fg={context.theme.text.feedback.error.base}>Project registry unavailable: {terminalText(state().error ?? "")}</text>
      </Show>
      <Show when={model().capacityError}>
        <text fg={context.theme.text.feedback.warning.base}>Global capacity unavailable: {model().capacityError}</text>
      </Show>
      <Show when={state().loading}>
        <text fg={context.theme.text.muted}>Refreshing Taskfeed projects…</text>
      </Show>
      <text> </text>
      <text fg={context.theme.text.faint}>PROJECTS</text>
      <Show when={model().projects.length > 0} fallback={<text fg={context.theme.text.muted}>No registered OpenCode projects found.</text>}>
        {model().projects.map((summary) => {
          const entry = summary.entry
          const key = `project:${projectKey(entry)}`
          const active = selected()?.key === key
          return (
            <text fg={active ? context.theme.text.feedback.success.base : context.theme.text.base}>
              {active ? "›" : " "} {terminalText(entry.name)} · {terminalText(summary.overview?.config.repository ?? entry.inspection?.repository ?? entry.project.canonical)} · {projectState(entry)}
              {summary.overview ? ` · Q ${summary.counts.queued ?? 0} · R ${summary.counts.running ?? 0} · Review ${summary.counts.review ?? 0} · Blocked ${summary.counts.intervention ?? 0}` : ""}
              {summary.overview ? ` · Scheduler ${summary.overview.scheduler.leader ? "owner" : "standby"}` : ""}
              {githubSummary(summary)}
              {summary.error ? ` · ${terminalText(summary.error)}` : ""}
            </text>
          )
        })}
      </Show>
      <text> </text>
      <text fg={context.theme.text.faint}>ATTENTION</text>
      <Show when={model().attention.length > 0} fallback={<text fg={context.theme.text.muted}>No running, review, paused or blocked jobs need attention.</text>}>
        {model().attention.map((job) => {
          const key = `job:${job.project.id}:${job.jobID}`
          const active = selected()?.key === key
          const issueHref = safeGitHubUrl(job.task.issueURL)
          const pullRequestHref = safeGitHubUrl(job.pullRequestURL)
          return (
            <box flexDirection="column">
              <text fg={active ? context.theme.text.feedback.success.base : context.theme.text.base}>
                {active ? "›" : " "} {terminalText(job.status.toUpperCase())} · {terminalText(job.task.repository)}#{job.task.issueNumber} · {terminalText(job.task.title)}
              </text>
              <text fg={context.theme.text.muted}>
                {terminalText(attentionProjectName(job))} · session {terminalText(job.sessionID ?? "none")} · {terminalText(job.workspaceDirectory ?? job.project.canonical)}
              </text>
              <text fg={context.theme.text.faint}>
                Issue {issueHref ? <a href={issueHref}>#{job.task.issueNumber}</a> : terminalText(job.task.issueURL)}
                {job.pullRequestURL ? <> · PR {pullRequestHref
                  ? <a href={pullRequestHref}>{job.pullRequestURL}</a>
                  : job.pullRequestURL}</> : ""}
                {job.blocker ? ` · ${terminalText(job.blocker)}` : ""}
                {job.executionOutcome ? ` · ${terminalText(job.executionOutcome)}` : ""}
              </text>
            </box>
          )
        })}
      </Show>
      <Show when={detailError()}>
        <text fg={context.theme.text.feedback.warning.base}>{detailError()}</text>
      </Show>
      <Show when={working()}>
        <text fg={context.theme.text.feedback.info.base}>Verifying native session…</text>
      </Show>
      <text fg={context.theme.text.faint}>up/down select · enter open project/session · r refresh · b current project</text>
    </box>
  )
}
