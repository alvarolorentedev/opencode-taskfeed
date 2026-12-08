/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { RpcClient } from "@opencode/client/promise"
import { TaskfeedRpc, type TaskfeedRpcDefinition } from "./rpc.js"
import { createTaskfeedCommandHandler } from "./tui/commands.js"
import { TUI_COMMAND, TUI_DASHBOARD_PAGE } from "./commands.js"
import type {
  ControlOutcome,
  JobView,
  TaskfeedOperation,
  TaskfeedSnapshot,
} from "./core/types.js"
import { PLUGIN_VERSION } from "./version.js"
import { TaskfeedActivationController } from "./client/activation.js"
import { resolveSessionTarget } from "./client/session-target.js"
import { withRequestTimeout } from "./client/request.js"
import { ProjectRefSchema, type ProjectRef } from "./project-contract.js"
import { TaskfeedDashboardPage } from "./tui/dashboard.js"
import { safeGitHubUrl } from "./ui/links.js"
import { TASKFEED_LANES, groupJobsByLane, jobCardSummary, laneForJob, progressSummary, resolveKanbanSelection, terminalText, type TaskfeedLaneID } from "./ui/kanban.js"

const PAGE = TUI_COMMAND
type TaskfeedClient = RpcClient<TaskfeedRpcDefinition>

function stateColor(theme: ReturnType<typeof usePlugin>["theme"], job: JobView) {
  if (job.status === "completed") return theme.text.feedback.success.base
  if (job.status === "failed" || job.status === "cancelled") return theme.text.feedback.error.base
  if (job.status === "blocked") return theme.text.feedback.warning.base
  if (job.status === "awaiting_approval") return theme.text.feedback.info.base
  return theme.text.base
}

function gateCommand(job: JobView): string | undefined {
  if (!job.gate || job.gate.status !== "open") return undefined
  if (!job.gate.pullRequestURL) return "Remote review artifact unavailable"
  if (job.gate.kind === "native_review") return `/taskfeed approve ${job.gate.id} ${job.gate.revision}`
  if (job.gate.outcomes?.includes("approved")) return `/taskfeed approve ${job.gate.id} ${job.gate.revision}`
  return `/taskfeed outcome ${job.gate.id} ${job.gate.revision} <declared-outcome>`
}

function jobRemovalDetails(job: JobView): string {
  return [
    `State: ${job.status} · attempt ${job.attempts}`,
    `GitHub issue: ${job.task.repository}#${job.task.issueNumber}`,
    `Session/run: ${job.sessionID ?? job.runID ?? "none"}`,
    `Worktree: ${job.workspaceDirectory ?? "none"}`,
    `Branch: ${job.branch ?? "none"}`,
    `Retained capacity: ${job.capacity ? `${job.capacity.state} (generation ${job.capacity.generation})` : "none"}`,
  ].join("\n")
}

interface OperationState {
  readonly label: string
  readonly outcome: ControlOutcome
  readonly message: string | null
}

function outcomeColor(theme: ReturnType<typeof usePlugin>["theme"], outcome: ControlOutcome) {
  if (outcome === "succeeded") return theme.text.feedback.success.base
  if (outcome === "pending") return theme.text.feedback.warning.base
  return theme.text.feedback.error.base
}

function TaskfeedPage(props: { data?: Record<string, unknown> }) {
  const context = usePlugin()
  const currentLocation = () => context.location ?? context.data.location.default()
  const rpc = (): TaskfeedClient => context.client.rpc(TaskfeedRpc)
  const [snapshot, setSnapshot] = createSignal<TaskfeedSnapshot | undefined>(undefined)
  const [scopeDirectory, setScopeDirectory] = createSignal(currentLocation().directory)
  const [selectedID, setSelectedID] = createSignal<string | undefined>(undefined)
  const [selectedLane, setSelectedLane] = createSignal<TaskfeedLaneID>("queued")
  const [detailsOpen, setDetailsOpen] = createSignal(false)
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [loading, setLoading] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [modal, setModal] = createSignal(false)
  const [operation, setOperation] = createSignal<OperationState | undefined>(undefined)
  let unsubscribe: (() => void) | undefined
  let unsubscribeConnected: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let requestController: AbortController | undefined
  let navigationController: AbortController | undefined
  let requestGeneration = 0
  let laneChosen = false

  const jobs = createMemo(() => snapshot()?.jobs ?? [])
  const lanes = createMemo(() => groupJobsByLane(jobs()))
  const selected = createMemo(() => {
    const current = selectedID()
    return current ? jobs().find((job) => job.jobID === current) : undefined
  })
  const dimensions = useTerminalDimensions()
  const compactBoard = createMemo(() => dimensions().width < 128)
  const activeLane = createMemo(() => {
    const current = selected()
    return current ? laneForJob(lanes(), current.jobID) ?? selectedLane() : selectedLane()
  })
  const laneJobs = createMemo(() => lanes()[activeLane()])
  const applySnapshot = (next: TaskfeedSnapshot) => {
    setSnapshot(next)
    setError(undefined)
    const selection = resolveKanbanSelection(next.jobs, selectedID(), selectedLane(), laneChosen)
    setSelectedLane(selection.lane)
    if (selection.jobID !== selectedID()) setDetailsOpen(false)
    setSelectedID(selection.jobID)
  }
  const onPage = () => {
    const route = context.ui.router.current()
    return route.type === "plugin" && route.name === PAGE
  }

  const requestedProject = (): ProjectRef | undefined => {
    const value = props.data?.project
    if (value === undefined) return undefined
    const parsed = ProjectRefSchema.safeParse(value)
    return parsed.success ? parsed.data : undefined
  }

  const reload = async () => {
    const generation = ++requestGeneration
    requestController?.abort()
    const controller = new AbortController()
    requestController = controller
    setLoading(true)
    try {
      const requestedValue = props.data?.project
      const requested = requestedProject()
      if (requestedValue !== undefined && !requested) throw new Error("Selected project reference is invalid")
      let directory = currentLocation().directory
      if (requested) {
        const nativeLocation = await withRequestTimeout(controller.signal, 12_000, (signal) =>
          context.client.location.get({ location: { directory: requested.canonical } }, { signal }),
        )
        if (
          nativeLocation.directory !== requested.canonical ||
          nativeLocation.project.id !== requested.id ||
          nativeLocation.project.canonical !== requested.canonical
        ) {
          throw new Error("OpenCode project identity changed; refusing to open this Taskfeed project")
        }
        directory = nativeLocation.directory
      }
      const next = await withRequestTimeout(controller.signal, 12_000, (signal) =>
        rpc().getSnapshot({}, { location: { directory }, signal }),
      )
      if (requested && (next.project.id !== requested.id || next.project.canonical !== requested.canonical)) {
        throw new Error("Taskfeed returned a different project than the selected registry entry")
      }
      if (generation !== requestGeneration || controller.signal.aborted) return
      setScopeDirectory(directory)
      applySnapshot(next)
    } catch (cause) {
      if (generation !== requestGeneration || controller.signal.aborted) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (generation === requestGeneration) setLoading(false)
    }
  }

  const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
    context.ui.toast.show({ message, variant })

  /** Runs one operation at a time and keeps its persisted outcome on screen. */
  const action = async (
    label: string,
    fn: () => Promise<TaskfeedSnapshot | TaskfeedOperation>,
    confirm?: { title: string; message: string },
  ) => {
    if (busy()) return
    setBusy(true)
    if (confirm) setModal(true)
    try {
      if (confirm) {
        const confirmed = await context.ui.dialog.confirm({ ...confirm, label: { confirm: label, cancel: "Cancel" } })
        if (!confirmed) {
          setOperation(undefined)
          return
        }
      }
      const result = await fn()
      const next = "snapshot" in result ? result.snapshot : result
      const outcome: ControlOutcome = "outcome" in result ? result.outcome : "succeeded"
      const message = "message" in result ? result.message : null
      applySnapshot(next)
      setOperation({ label, outcome, message })
      if (outcome === "succeeded") toast(label, "success")
      else toast(`${label}: ${outcome}${message ? ` — ${message}` : ""}`, outcome === "pending" ? "warning" : "error")
      await reload()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      setOperation({ label, outcome: "failed", message })
      toast(message, "error")
      await reload()
    } finally {
      setModal(false)
      setBusy(false)
    }
  }

  const chooseCard = (delta: number) => {
    const list = laneJobs()
    if (list.length === 0) return
    const index = Math.max(0, list.findIndex((job) => job.jobID === selectedID()))
    setSelectedID(list[(index + delta + list.length) % list.length]?.jobID)
    laneChosen = true
    setDetailsOpen(false)
  }

  const chooseLane = (delta: number) => {
    const current = TASKFEED_LANES.findIndex((lane) => lane.id === activeLane())
    const next = TASKFEED_LANES[(current + delta + TASKFEED_LANES.length) % TASKFEED_LANES.length]!
    setSelectedLane(next.id)
    setSelectedID(lanes()[next.id][0]?.jobID)
    laneChosen = true
    setDetailsOpen(false)
  }

  const toggleDetails = () => {
    if (selected()) setDetailsOpen((value) => !value)
  }

  const back = () => {
    if (detailsOpen()) {
      setDetailsOpen(false)
      return
    }
    if (requestedProject()) context.ui.router.navigate({ type: "plugin", name: TUI_DASHBOARD_PAGE })
  }

  const toggleAutomation = () => {
    const current = snapshot()
    if (!current) return
    void action(current.scheduler.enabled ? "Disable automation" : "Enable automation", () =>
      rpc().setAutomation({ enabled: !current.scheduler.enabled }, { location: { directory: scopeDirectory() } }),
    )
  }

  const togglePaused = () => {
    const current = snapshot()
    if (!current) return
    void action(current.scheduler.paused ? "Resume scheduling" : "Pause scheduling", () =>
      rpc().setPaused({ paused: !current.scheduler.paused }, { location: { directory: scopeDirectory() } }),
    )
  }

  const dispatch = () => {
    const job = selected()
    if (!job) return
    void action("Dispatch job", () =>
      rpc().dispatch({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }),
    )
  }

  const cancel = () => {
    const job = selected()
    if (!job) return
    void action(
      "Cancel job",
      () => rpc().cancel({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }),
      { title: "Cancel execution", message: `Cancel #${job.task.issueNumber}? The workspace is retained.` },
    )
  }

  const retry = () => {
    const job = selected()
    if (!job) return
    void action(
      "Retry job",
      () =>
        rpc().retry(
          { jobID: job.jobID, authorizeExtraAttempt: true },
          { location: { directory: scopeDirectory() } },
        ),
      {
        title: "Retry job",
        message: `Retry #${job.task.issueNumber}? Attempts are not reset. If the configured limit is exhausted, this authorizes one additional attempt.`,
      },
    )
  }

  const recover = () => {
    const job = selected()
    if (!job) return
    if (job.blocker?.code === "workflow_route") {
      setOperation({ label: "Recover job", outcome: "refused", message: job.blocker.action ?? "This workflow route has no continuation" })
      return
    }
    void action(
      "Recover job",
      () => rpc().recover({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }),
      {
        title: "Recover blocked job",
        message: `Verify that Taskfeed #${job.task.issueNumber} has no active prompt, background work or permission, then release its retained capacity? The worktree is kept.`,
      },
    )
  }

  const recoverOrphan = () => {
    const job = selected()
    if (!job) return
    if (job.status !== "blocked") {
      toast("Manual orphan recovery is only available for blocked jobs", "warning")
      return
    }
    void action(
      "Accept orphan recovery",
      () => rpc().recoverOrphan({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }),
      {
        title: "Accept orphan recovery",
        message: `Taskfeed must confirm that the native session for #${job.task.issueNumber} no longer exists and that no other execution for this job and attempt is discoverable and active. Taskfeed cannot prove that nothing else is running. Continuing means you accept responsibility for that remaining uncertainty. Only this job's capacity reservation is released; the worktree, branch, commits, admission evidence and attempt history are kept, and the job is marked failed so the normal retry action can start the same issue again.`,
      },
    )
  }

  const deleteJob = () => {
    const job = selected()
    if (!job || busy()) return
    const label = `Delete #${job.task.issueNumber}`
    void (async () => {
      setBusy(true)
      setModal(true)
      try {
        const confirmed = await context.ui.dialog.confirm({
          title: "Delete Taskfeed job",
          message: `${jobRemovalDetails(job)}\n\nThe job record, issue index, pending decisions and controls, review gate and Taskfeed-owned status labels are removed. Git branches, commits, worktrees, pull requests and native OpenCode sessions are preserved.`,
          label: { confirm: "Delete job", cancel: "Cancel" },
        })
        if (!confirmed) {
          setOperation(undefined)
          return
        }
        const ambiguous = job.status === "blocked" || job.capacity !== null
        if (ambiguous) {
          const override = await context.ui.dialog.confirm({
            title: "Administrative override",
            message: `Execution inactivity for #${job.task.issueNumber} is ambiguous. Taskfeed will first check the exact job and attempt for a discoverable active execution and will refuse if one may still be running. If it proceeds, you accept responsibility for any execution it cannot discover.`,
            label: { confirm: "Accept override", cancel: "Cancel" },
          })
          if (!override) {
            setOperation(undefined)
            return
          }
        }
        const next = await rpc().deleteJob(
          { jobID: job.jobID, ...(ambiguous ? { authorizeAmbiguous: true } : {}) },
          { location: { directory: scopeDirectory() } },
        )
        applySnapshot(next)
        setOperation({ label, outcome: "succeeded", message: `Job ${job.jobID} removed; its capacity reservation was released.` })
        toast("Taskfeed job deleted", "success")
        await reload()
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        setOperation({ label, outcome: "failed", message })
        toast(message, "error")
        await reload()
      } finally {
        setModal(false)
        setBusy(false)
      }
    })()
  }

  const enqueue = () => {
    if (busy()) return
    void (async () => {
      setModal(true)
      let value: string | undefined
      try {
        value = await context.ui.dialog.prompt({
          title: "Explicitly re-enqueue a ready GitHub issue",
          description: "The issue must still carry an authorized ready label. This clears any removal tombstone for the issue.",
          placeholder: "Issue number",
        })
      } finally {
        setModal(false)
      }
      if (!value) return
      const issueNumber = Number(value.trim())
      if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
        setOperation({ label: "Re-enqueue issue", outcome: "refused", message: "Enter a positive GitHub issue number" })
        return
      }
      await action(`Re-enqueue #${issueNumber}`, () =>
        rpc().reEnqueue({ issueNumber }, { location: { directory: scopeDirectory() } }),
      )
    })()
  }

  const cleanup = () => {
    const job = selected()
    if (!job) return
    void action(
      "Clean up workspace",
      () => rpc().cleanupWorkspace({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }),
      {
        title: "Remove worktree",
        message: `Remove the clean worktree for #${job.task.issueNumber}? The branch and commits are kept.`,
      },
    )
  }

  const toggleWorkflow = () => {
    const job = selected()
    if (!job || job.execution.type !== "workflow") return
    if (job.status === "paused") {
      void action("Resume workflow", () =>
        rpc().resumeWorkflow({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }),
      )
    } else if (job.status === "running") {
      void action("Pause workflow", () =>
        rpc().pauseWorkflow({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }),
      )
    }
  }

  const openSession = () => {
    const job = selected()
    if (!job?.sessionID) {
      setOperation({ label: "Open native session", outcome: "refused", message: "No native session is associated with this job" })
      return
    }
    const state = snapshot()
    if (!state || busy()) return
    setBusy(true)
    navigationController?.abort()
    const navigation = new AbortController()
    navigationController = navigation
    void resolveSessionTarget({
      client: context.client,
      project: { id: state.project.id, canonical: state.project.canonical },
      sessionID: job.sessionID,
      workspaceDirectory: job.workspaceDirectory,
      signal: navigation.signal,
    }).then((target) => {
      if (navigation.signal.aborted) return
      if (!target.ok) {
        const message = `Session navigation refused: ${target.reason}`
        setOperation({ label: "Open native session", outcome: "refused", message })
        toast(message, "warning")
        return
      }
      if (context.ui.tabs.enabled()) context.ui.tabs.focus(target.sessionID)
      context.ui.router.navigate({ type: "session", sessionID: target.sessionID })
    }).catch((cause) => {
      if (navigation.signal.aborted) return
      const message = cause instanceof Error ? cause.message : String(cause)
      setOperation({ label: "Open native session", outcome: "failed", message })
      toast(message, "error")
    }).finally(() => {
      if (navigationController === navigation) {
        navigationController = undefined
        setBusy(false)
      }
    })
  }

  context.keymap.layer(() => ({
    mode: "global",
    // Taskfeed shortcuts only apply on its own page, and never while a dialog
    // or a pending operation owns the keyboard.
    enabled: () => onPage() && !modal() && !busy(),
    priority: 20,
    commands: [
      { id: "taskfeed.select.next", title: "Next Taskfeed card", bind: "down", run: () => chooseCard(1) },
      { id: "taskfeed.select.previous", title: "Previous Taskfeed card", bind: "up", run: () => chooseCard(-1) },
      { id: "taskfeed.lane.next", title: "Next Taskfeed lane", bind: "right", run: () => chooseLane(1) },
      { id: "taskfeed.lane.previous", title: "Previous Taskfeed lane", bind: "left", run: () => chooseLane(-1) },
      { id: "taskfeed.details", title: "Toggle Taskfeed card details", bind: "enter", run: toggleDetails },
      { id: "taskfeed.back", title: "Close details or return to Taskfeed dashboard", bind: "escape", run: back },
      { id: "taskfeed.open", title: "Open Taskfeed session", bind: "s", run: openSession },
      { id: "taskfeed.automation", title: "Toggle Taskfeed automation", bind: "a", run: toggleAutomation },
      { id: "taskfeed.pause", title: "Pause Taskfeed scheduling", bind: "p", run: togglePaused },
      { id: "taskfeed.dispatch", title: "Dispatch Taskfeed job", bind: "d", run: dispatch },
      { id: "taskfeed.cancel", title: "Cancel Taskfeed job", bind: "x", run: cancel },
      { id: "taskfeed.continue", title: "Continue Taskfeed job", run: async () => {
        const job = selected()
        if (job) await action("Continue job", () => rpc().continueJob({ jobID: job.jobID }, { location: { directory: scopeDirectory() } }))
      } },
      { id: "taskfeed.retry", title: "Retry Taskfeed job", bind: "t", run: retry },
      { id: "taskfeed.recover", title: "Recover blocked Taskfeed job", bind: "g", run: recover },
      { id: "taskfeed.recoverOrphan", title: "Force orphan recovery for a blocked Taskfeed job", bind: "o", run: recoverOrphan },
      { id: "taskfeed.delete", title: "Delete Taskfeed job record", bind: "z", run: deleteJob },
      { id: "taskfeed.enqueue", title: "Explicitly re-enqueue a ready GitHub issue", bind: "e", run: enqueue },
      { id: "taskfeed.cleanup", title: "Clean Taskfeed worktree", bind: "c", run: cleanup },
      { id: "taskfeed.workflow", title: "Pause or resume Taskfeed workflow", bind: "w", run: toggleWorkflow },
      { id: "taskfeed.refresh", title: "Refresh Taskfeed", bind: "r", run: () => void reload() },
    ],
  }))

  onMount(() => {
    void reload()
    unsubscribe = rpc().events.on("changed", (event) => {
      if (event.location.directory !== scopeDirectory()) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void reload(), 250)
    })
    unsubscribeConnected = context.data.on("server.connected", () => void reload())
  })
  onCleanup(() => {
    unsubscribe?.()
    unsubscribeConnected?.()
    requestController?.abort()
    const pendingNavigation = navigationController
    navigationController = undefined
    pendingNavigation?.abort()
    requestGeneration++
    if (timer) clearTimeout(timer)
  })

  const current = () => snapshot()
  const job = () => selected()

  return (
    <box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} padding={1}>
      <text fg={context.theme.text.base}>
        TASKFEED — {requestedProject() ? snapshot()?.project.canonical ?? "Selected project" : "Current project"}
        <span style={{ fg: context.theme.text.faint }}> · {PLUGIN_VERSION}</span>
      </text>
      <Show when={current()} fallback={<text fg={context.theme.text.muted}>{loading() ? "Loading Taskfeed…" : error()}</text>}>
        {(state) => (
          <box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0}>
            <text fg={context.theme.text.muted}>
              Watching: GitHub
              {state().config.repository ? ` · ${state().config.repository}` : " · not configured"}
            </text>
            <text fg={context.theme.text.muted}>
              Automation: {state().scheduler.enabled ? "Enabled" : "Disabled"} · Scheduler:{" "}
              {state().scheduler.leader ? "Owner" : "Standby"} · {state().scheduler.ready ? "Ready" : "Preparing"}
              {state().scheduler.paused ? " · Paused" : ""}
            </text>
            <text fg={context.theme.text.muted}>
              Capacity: project {state().scheduler.running}/{state().scheduler.concurrency} ·{" "}
              {state().scheduler.capacityAvailable
                ? `global ${state().scheduler.globalUsed}/${state().scheduler.globalLimit}${
                    state().scheduler.globalAmbiguous > 0
                      ? ` · retained ${state().scheduler.globalAmbiguous}`
                      : ""
                  }`
                : "global state unavailable"}
            </text>
            <text fg={context.theme.text.muted}>
              Execution: {state().config.execution ? `${state().config.execution?.type} ${state().config.execution?.name}` : "not configured"} ·
              config {state().config.status}
            </text>
            <Show when={state().config.error}>
              <text fg={context.theme.text.feedback.error.base}>{terminalText(state().config.error ?? "")}</text>
            </Show>
            <Show when={state().scheduler.lastError}>
              <text fg={context.theme.text.feedback.warning.base}>{terminalText(state().scheduler.lastError ?? "")}</text>
            </Show>
            <Show when={error()}>
              <text fg={context.theme.text.feedback.error.base}>{error()}</text>
            </Show>
            <Show when={operation()}>
              {(item) => (
                <text fg={outcomeColor(context.theme, item().outcome)}>
                  {item().label}: {item().outcome}
                  {item().message ? ` — ${item().message}` : ""}
                </text>
              )}
            </Show>
            <Show when={jobs().length === 0}>
              <text fg={context.theme.text.muted}>
                {state().config.status === "missing"
                  ? "Add .taskfeed.yaml to start watching GitHub."
                  : "No Taskfeed jobs yet. Label an issue agent-ready from an authorized account."}
              </text>
            </Show>
            <Show when={compactBoard()} fallback={(
                <box flexDirection="row" flexGrow={1} flexBasis={0} minHeight={0} gap={1}>
                  {TASKFEED_LANES.map((lane) => (
                    <box flexDirection="column" flexGrow={1} flexBasis={0} minWidth={18} minHeight={0} border borderColor={activeLane() === lane.id ? context.theme.text.feedback.info.base : context.theme.border.base} title={`${activeLane() === lane.id ? "› " : ""}${lane.label} · ${lanes()[lane.id].length}`}>
                      <scrollbox flexGrow={1} flexBasis={0} minHeight={0} scrollY>
                        {lanes()[lane.id].map((item) => {
                          const focused = item.jobID === job()?.jobID
                          const title = terminalText(item.task.title)
                          const summary = terminalText(jobCardSummary(item))
                          return (
                            <box flexDirection="column" border borderColor={focused ? context.theme.text.feedback.info.base : context.theme.border.base}>
                              <text fg={focused ? context.theme.text.feedback.info.base : stateColor(context.theme, item)}>{focused ? "› " : "  "}#{item.task.issueNumber} {title.length > 54 ? `${title.slice(0, 51)}…` : title}</text>
                              <text fg={context.theme.text.muted}>  {summary.length > 54 ? `${summary.slice(0, 51)}…` : summary}</text>
                            </box>
                          )
                        })}
                      </scrollbox>
                    </box>
                  ))}
                </box>
              )}>
                <box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} gap={1}>
                  <box flexDirection="row" flexWrap="wrap" gap={1}>
                    {TASKFEED_LANES.map((lane) => (
                      <text fg={activeLane() === lane.id ? context.theme.text.feedback.info.base : context.theme.text.muted}>
                        {activeLane() === lane.id ? "› " : "  "}{lane.label} · {lanes()[lane.id].length}
                      </text>
                    ))}
                  </box>
                  <box flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} border borderColor={context.theme.text.feedback.info.base} title={`${TASKFEED_LANES.find((lane) => lane.id === activeLane())?.label} · ${laneJobs().length}`}>
                    <scrollbox flexGrow={1} flexBasis={0} minHeight={0} scrollY>
                      <Show when={laneJobs().length > 0} fallback={<text fg={context.theme.text.muted}>No cards in this lane.</text>}>
                        {laneJobs().map((item) => {
                          const focused = item.jobID === job()?.jobID
                          const title = terminalText(item.task.title)
                          const summary = terminalText(jobCardSummary(item))
                          return (
                            <box flexDirection="column" border borderColor={focused ? context.theme.text.feedback.info.base : context.theme.border.base}>
                              <text fg={focused ? context.theme.text.feedback.info.base : stateColor(context.theme, item)}>{focused ? "› " : "  "}#{item.task.issueNumber} {title.length > 72 ? `${title.slice(0, 69)}…` : title}</text>
                              <text fg={context.theme.text.muted}>  {summary.length > 72 ? `${summary.slice(0, 69)}…` : summary}</text>
                            </box>
                          )
                        })}
                      </Show>
                    </scrollbox>
                  </box>
                </box>
            </Show>
            <Show when={detailsOpen() ? job() : undefined}>
              {(item) => (
                <box flexDirection="column">
                  <text> </text>
                  <text fg={context.theme.text.base}>
                    #{item().task.issueNumber} {terminalText(item().task.title)}
                  </text>
                  <text fg={context.theme.text.muted}>
                    {item().status} · revision {item().revision} · attempt {item().attempts} · feedback{" "}
                    {item().feedbackIterations} · priority {item().priority}
                  </text>
                  <Show when={progressSummary(item())}>
                    <text fg={item().progress?.stalledAt ? context.theme.text.feedback.warning.base : context.theme.text.muted}>
                      {progressSummary(item())}
                    </text>
                  </Show>
                  <Show when={item().branch}>
                    <text fg={context.theme.text.muted}>Branch: {terminalText(item().branch ?? "")}</text>
                  </Show>
                  <Show when={item().commitSHA}>
                    <text fg={context.theme.text.muted}>Commit: {terminalText(item().commitSHA ?? "")}</text>
                  </Show>
                  <Show when={item().pullRequestURL}>
                    {(url) => {
                      const href = safeGitHubUrl(url())
                      return <text fg={context.theme.text.muted}>Pull request: {href ? <a href={href}>{href}</a> : terminalText(url())}</text>
                    }}
                  </Show>
                  <text fg={context.theme.text.muted}>
                    GitHub issue: {safeGitHubUrl(item().task.issueURL)
                      ? <a href={safeGitHubUrl(item().task.issueURL)!}>#{item().task.issueNumber}</a>
                      : terminalText(item().task.issueURL)}
                  </text>
                  <Show when={item().publication?.status === "local_only" || item().publication?.status === "disabled"}>
                    <text fg={context.theme.text.feedback.warning.base}>
                      Local-only: external review artifact unavailable
                    </text>
                  </Show>
                  <Show when={item().blocker}>
                    <text fg={context.theme.text.feedback.warning.base}>
                      Blocker {terminalText(item().blocker?.code ?? "")}: {terminalText(item().blocker?.message ?? "")}
                    </text>
                    <Show when={item().blocker?.action}>
                      <text fg={context.theme.text.faint}>{terminalText(item().blocker?.action ?? "")}</text>
                    </Show>
                  </Show>
                  <Show when={item().cancellation}>
                    {(cancellation) => (
                      <text fg={context.theme.text.feedback.warning.base}>
                        Cancellation: {cancellation().state} (attempt {cancellation().attempt}, {cancellation().cancelAttempts}{" "}
                        request{cancellation().cancelAttempts === 1 ? "" : "s"})
                      </text>
                    )}
                  </Show>
                  <Show when={item().queueReason}>
                    <text fg={context.theme.text.feedback.warning.base}>{terminalText(item().queueReason ?? "")}</text>
                  </Show>
                  <Show when={gateCommand(item())}>
                    <text fg={context.theme.text.feedback.info.base}>{terminalText(gateCommand(item()) ?? "")}</text>
                  </Show>
                  <Show when={item().lastError}>
                    <text fg={context.theme.text.feedback.error.base}>{terminalText(item().lastError ?? "")}</text>
                  </Show>
                </box>
              )}
            </Show>
            <text> </text>
            <text fg={context.theme.text.faint}>
              ←/→ lane · ↑/↓ card · Enter details · Esc back · s session · a automation · p pause · r refresh · d dispatch · x cancel · t retry · g recover · o orphan · z delete · e enqueue · c cleanup · w workflow
            </text>
            <Show when={job() && !detailsOpen()}><text fg={context.theme.text.faint}>Selected #{job()?.task.issueNumber}. Press Enter to show card details.</text></Show>
            <Show when={busy()}>
              <text fg={context.theme.text.feedback.info.base}>Operation in progress…</text>
            </Show>
          </box>
        )}
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "taskfeed.tui",
  setup(context) {
    const location = () => {
      const route = context.ui.router.current()
      if (route.type === "plugin" && route.name === PAGE && route.data?.project !== undefined) {
        const project = ProjectRefSchema.safeParse(route.data.project)
        if (project.success) return { directory: project.data.canonical }
      }
      return context.location ?? context.data.location.default()
    }
    const rpc = () => context.client.rpc(TaskfeedRpc)
    const activation = new TaskfeedActivationController({
      client: () => context.client,
      currentDirectory: () => location().directory,
      onResult: (rows) => {
        const failures = rows.filter((row) => row.inspection?.shouldActivate && !row.active).length
        if (failures > 0) {
          context.ui.toast.show({
            message: "Taskfeed could not confirm activation for " + failures + " project(s). Open /taskfeed dashboard to inspect them.",
            variant: "warning",
          })
        }
      },
      onError: () => {
        context.ui.toast.show({
          message: "Taskfeed could not read the OpenCode project registry. Reconnect or open /taskfeed dashboard to retry.",
          variant: "warning",
        })
      },
    })
    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ message, variant })

    const runCommand = createTaskfeedCommandHandler(context, rpc, location, toast)

    const unregister = context.ui.router.register({
      name: PAGE,
      render: (props) => <TaskfeedPage data={props.data} />,
    })
    const unregisterDashboard = context.ui.router.register({
      name: TUI_DASHBOARD_PAGE,
      render: () => <TaskfeedDashboardPage />,
    })
    void activation.restore()
    const unsubscribeConnected = context.data.on("server.connected", () => void activation.restore())
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "taskfeed.open",
          title: "Taskfeed",
          description: "Open the Taskfeed automation panel",
          group: "Taskfeed",
          palette: true,
          slash: { name: TUI_COMMAND, arguments: true },
          run: (input) => void runCommand(input),
        },
      ],
      bindings: ["taskfeed.open"],
    }))
    return () => {
      unsubscribeConnected()
      activation.dispose()
      unregister()
      unregisterDashboard()
    }
  },
})
