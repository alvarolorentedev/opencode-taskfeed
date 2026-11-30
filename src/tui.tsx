/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { RpcClient } from "@opencode/client/promise"
import { TaskfeedRpc, type TaskfeedRpcDefinition } from "./rpc.js"
import { TUI_COMMAND } from "./commands.js"
import type { JobView, MaintenanceFinding, ResetReport, TaskfeedSnapshot } from "./core/types.js"
import { PLUGIN_VERSION } from "./version.js"

const PAGE = TUI_COMMAND
type TaskfeedClient = RpcClient<TaskfeedRpcDefinition>

const SECTIONS: Array<{ key: JobView["status"]; label: string }> = [
  { key: "queued", label: "QUEUED" },
  { key: "running", label: "RUNNING" },
  { key: "awaiting_approval", label: "AWAITING REVIEW" },
  { key: "blocked", label: "BLOCKED" },
  { key: "completed", label: "COMPLETED" },
  { key: "failed", label: "FAILED" },
  { key: "cancelled", label: "CANCELLED" },
]

function sectionFor(status: JobView["status"]): string {
  if (status === "starting" || status === "paused") return "RUNNING"
  if (status === "discovered") return "QUEUED"
  return SECTIONS.find((item) => item.key === status)?.label ?? String(status).toUpperCase()
}

function shortObjective(title: string): string {
  const value = title.replace(/\s+/gu, " ").trim()
  return value.length > 64 ? `${value.slice(0, 61)}…` : value
}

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

function resetPreview(report: ResetReport): string {
  const lines = [
    `Project: ${report.projectKey}`,
    `Automation: ${report.automationEnabled ? "ENABLED (must be disabled)" : "disabled"}`,
    `Jobs: ${report.jobs.length}`,
    ...report.jobs.slice(0, 12).map(
      (job) =>
        `- ${job.jobID} · #${job.issueNumber} · ${job.status} · session/run ${job.sessionID ?? "none"} · worktree ${job.workspaceDirectory ?? "none"}`,
    ),
    ...(report.jobs.length > 12 ? [`- … ${report.jobs.length - 12} more jobs`] : []),
    `Issue indexes: ${report.indexes.length}`,
    `Pending controls: ${report.controls.length}`,
    `Removal tombstones: ${report.tombstones.length}`,
    `Runtime settings override: ${report.settings ? "yes" : "no"}`,
    `Capacity reservations: ${report.capacity.length}`,
    ...report.capacity.slice(0, 12).map((slot) => `- ${slot.jobID} · ${slot.state} · generation ${slot.generation}`),
    ...(report.capacity.length > 12 ? [`- … ${report.capacity.length - 12} more reservations`] : []),
  ]
  if (report.blocked.length > 0) lines.push("", "Blocked:", ...report.blocked.map((reason) => `- ${reason}`))
  if (report.warnings.length > 0) lines.push("", "Warnings:", ...report.warnings.map((warning) => `- ${warning}`))
  return lines.join("\n")
}

function maintenanceLine(finding: MaintenanceFinding): string {
  const suffix = finding.active ? " · ACTIVE" : finding.requiresOverride ? " · override required" : ""
  return `${finding.title}${suffix}\n${finding.detail}`
}

function TaskfeedPage() {
  const context = usePlugin()
  const location = () => context.location ?? context.data.location.default()
  const rpc = (): TaskfeedClient => context.client.rpc(TaskfeedRpc)
  const [snapshot, setSnapshot] = createSignal<TaskfeedSnapshot | undefined>(undefined)
  const [selectedID, setSelectedID] = createSignal<string | undefined>(undefined)
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [loading, setLoading] = createSignal(true)
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const jobs = createMemo(() => snapshot()?.jobs ?? [])
  const selected = createMemo(() => {
    const current = selectedID()
    return jobs().find((job) => job.jobID === current) ?? jobs()[0]
  })

  const reload = async () => {
    try {
      const next = await rpc().getSnapshot({}, { location: { directory: location().directory } })
      setSnapshot(next)
      setError(undefined)
      if (!next.jobs.some((job) => job.jobID === selectedID())) {
        setSelectedID(next.jobs[0]?.jobID)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
    context.ui.toast.show({ message, variant })

  const action = async (
    label: string,
    fn: () => Promise<TaskfeedSnapshot>,
    confirm?: { title: string; message: string },
  ) => {
    try {
      if (confirm && !(await context.ui.dialog.confirm({ ...confirm, label: { confirm: label, cancel: "Cancel" } }))) {
        return
      }
      const next = await fn()
      setSnapshot(next)
      toast(label)
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : String(cause), "error")
    }
  }

  const choose = (delta: number) => {
    const list = jobs()
    if (list.length === 0) return
    const index = Math.max(0, list.findIndex((job) => job.jobID === selected()?.jobID))
    setSelectedID(list[(index + delta + list.length) % list.length]?.jobID)
  }

  const toggleAutomation = () => {
    const current = snapshot()
    if (!current) return
    void action(current.scheduler.enabled ? "Disable automation" : "Enable automation", () =>
      rpc().setAutomation({ enabled: !current.scheduler.enabled }, { location: { directory: location().directory } }),
    )
  }

  const togglePaused = () => {
    const current = snapshot()
    if (!current) return
    void action(current.scheduler.paused ? "Resume scheduling" : "Pause scheduling", () =>
      rpc().setPaused({ paused: !current.scheduler.paused }, { location: { directory: location().directory } }),
    )
  }

  const dispatch = () => {
    const job = selected()
    if (!job) return
    void action("Dispatch job", () =>
      rpc().dispatch({ jobID: job.jobID }, { location: { directory: location().directory } }),
    )
  }

  const cancel = () => {
    const job = selected()
    if (!job) return
    void action(
      "Cancel job",
      () => rpc().cancel({ jobID: job.jobID }, { location: { directory: location().directory } }),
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
          { location: { directory: location().directory } },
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
    void action(
      "Recover job",
      () => rpc().recover({ jobID: job.jobID }, { location: { directory: location().directory } }),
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
      () => rpc().recoverOrphan({ jobID: job.jobID }, { location: { directory: location().directory } }),
      {
        title: "Accept orphan recovery",
        message: `Taskfeed must confirm that the native session for #${job.task.issueNumber} no longer exists and that no other execution for this job and attempt is discoverable and active. Taskfeed cannot prove that nothing else is running. Continuing means you accept responsibility for that remaining uncertainty. Only this job's capacity reservation is released; the worktree, branch, commits, admission evidence and attempt history are kept, and the job is marked failed so the normal retry action can start the same issue again.`,
      },
    )
  }

  const deleteJob = () => {
    const job = selected()
    if (!job) return
    void (async () => {
      try {
        const confirmed = await context.ui.dialog.confirm({
          title: "Delete Taskfeed job",
          message: `${jobRemovalDetails(job)}\n\nThe job record, issue index, pending decisions and controls, review gate and Taskfeed-owned status labels are removed. Git branches, commits, worktrees, pull requests and native OpenCode sessions are preserved.`,
          label: { confirm: "Delete job", cancel: "Cancel" },
        })
        if (!confirmed) return
        const ambiguous = job.status === "blocked" || job.capacity !== null
        if (ambiguous) {
          const override = await context.ui.dialog.confirm({
            title: "Administrative override",
            message: `Execution inactivity for #${job.task.issueNumber} is ambiguous. Taskfeed will first check the exact job and attempt for a discoverable active execution and will refuse if one may still be running. If it proceeds, you accept responsibility for any execution it cannot discover.`,
            label: { confirm: "Accept override", cancel: "Cancel" },
          })
          if (!override) return
        }
        const next = await rpc().deleteJob(
          { jobID: job.jobID, ...(ambiguous ? { authorizeAmbiguous: true } : {}) },
          { location: { directory: location().directory } },
        )
        setSnapshot(next)
        toast("Taskfeed job deleted", "success")
      } catch (cause) {
        toast(cause instanceof Error ? cause.message : String(cause), "error")
      }
    })()
  }

  const enqueue = () => {
    void (async () => {
      const value = await context.ui.dialog.prompt({
        title: "Explicitly re-enqueue a ready GitHub issue",
        description: "The issue must still carry an authorized ready label. This clears any removal tombstone for the issue.",
        placeholder: "Issue number",
      })
      if (!value) return
      const issueNumber = Number(value.trim())
      if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
        toast("Enter a positive GitHub issue number", "warning")
        return
      }
      await action("Issue re-enqueued", () =>
        rpc().reEnqueue({ issueNumber }, { location: { directory: location().directory } }),
      )
    })()
  }

  const cleanup = () => {
    const job = selected()
    if (!job) return
    void action(
      "Clean up workspace",
      () => rpc().cleanupWorkspace({ jobID: job.jobID }, { location: { directory: location().directory } }),
      {
        title: "Remove worktree",
        message: `Remove the clean worktree for #${job.task.issueNumber}? The branch and commits are kept.`,
      },
    )
  }

  const toggleWorkflow = () => {
    const job = selected()
    if (!job) return
    if (job.status === "paused") {
      void action("Resume workflow", () =>
        rpc().resumeWorkflow({ jobID: job.jobID }, { location: { directory: location().directory } }),
      )
    } else {
      void action("Pause workflow", () =>
        rpc().pauseWorkflow({ jobID: job.jobID }, { location: { directory: location().directory } }),
      )
    }
  }

  const openSession = () => {
    const job = selected()
    if (!job?.sessionID) {
      toast("No native session is associated with this job", "warning")
      return
    }
    if (context.ui.tabs.enabled()) context.ui.tabs.focus(job.sessionID)
    context.ui.router.navigate({ type: "session", sessionID: job.sessionID })
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 20,
    commands: [
      { id: "taskfeed.select.next", title: "Next Taskfeed job", bind: "down", run: () => choose(1) },
      { id: "taskfeed.select.previous", title: "Previous Taskfeed job", bind: "up", run: () => choose(-1) },
      { id: "taskfeed.open", title: "Open Taskfeed session", bind: "return", run: openSession },
      { id: "taskfeed.automation", title: "Toggle Taskfeed automation", bind: "a", run: toggleAutomation },
      { id: "taskfeed.pause", title: "Pause Taskfeed scheduling", bind: "p", run: togglePaused },
      { id: "taskfeed.dispatch", title: "Dispatch Taskfeed job", bind: "d", run: dispatch },
      { id: "taskfeed.cancel", title: "Cancel Taskfeed job", bind: "x", run: cancel },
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
      if (event.location.directory !== location().directory) return
      void reload()
    })
    timer = setInterval(() => void reload(), 3_000)
  })
  onCleanup(() => {
    unsubscribe?.()
    if (timer) clearInterval(timer)
  })

  const current = () => snapshot()
  const job = () => selected()

  return (
    <box flexDirection="column" padding={1}>
      <text fg={context.theme.text.base}>
        TASKFEED — Current project
        <span style={{ fg: context.theme.text.faint }}> · {PLUGIN_VERSION}</span>
      </text>
      <Show when={current()} fallback={<text fg={context.theme.text.muted}>{loading() ? "Loading Taskfeed…" : error()}</text>}>
        {(state) => (
          <box flexDirection="column">
            <text fg={context.theme.text.muted}>
              Watching: GitHub
              {state().config.repository ? ` · ${state().config.repository}` : " · not configured"}
            </text>
            <text fg={context.theme.text.muted}>
              Automation: {state().scheduler.enabled ? "Enabled" : "Disabled"} · Scheduler:{" "}
              {state().scheduler.leader ? "Owner" : "Standby"}
              {state().scheduler.paused ? " · Paused" : ""}
            </text>
            <text fg={context.theme.text.muted}>
              Capacity: project {state().scheduler.running}/{state().scheduler.concurrency} · global{" "}
              {state().scheduler.globalUsed}/{state().scheduler.globalLimit}
              {state().scheduler.globalAmbiguous > 0 ? ` · ambiguous ${state().scheduler.globalAmbiguous}` : ""}
            </text>
            <text fg={context.theme.text.muted}>
              Execution: {state().config.execution ? `${state().config.execution?.type} ${state().config.execution?.name}` : "not configured"} ·
              config {state().config.status}
            </text>
            <Show when={state().config.error}>
              <text fg={context.theme.text.feedback.error.base}>{state().config.error}</text>
            </Show>
            <Show when={state().scheduler.lastError}>
              <text fg={context.theme.text.feedback.warning.base}>{state().scheduler.lastError}</text>
            </Show>
            <Show when={error()}>
              <text fg={context.theme.text.feedback.error.base}>{error()}</text>
            </Show>
            <text> </text>
            <Show
              when={jobs().length > 0}
              fallback={
                <text fg={context.theme.text.muted}>
                  {state().config.status === "missing"
                    ? "Add .taskfeed/config.yaml to start watching GitHub."
                    : "No Taskfeed jobs yet. Label an issue agent-ready from an authorized account."}
                </text>
              }
            >
              {SECTIONS.map((section) => {
                const items = jobs().filter((item) => sectionFor(item.status) === section.label)
                return (
                  <Show when={items.length > 0}>
                    <text fg={context.theme.text.faint}>
                      {section.label} · {items.length}
                    </text>
                    {items.map((item) => {
                      const active = item.jobID === job()?.jobID
                      return (
                        <text fg={active ? context.theme.text.feedback.success.base : stateColor(context.theme, item)}>
                          {active ? "›" : " "} #{item.task.issueNumber} {shortObjective(item.task.title)} · {item.status}
                          {item.execution.type === "workflow" ? ` · ${item.execution.name}` : ""}
                          {item.pendingDecision ? " · decision waiting for capacity" : ""}
                        </text>
                      )
                    })}
                  </Show>
                )
              })}
            </Show>
            <Show when={job()}>
              {(item) => (
                <box flexDirection="column">
                  <text> </text>
                  <text fg={context.theme.text.base}>
                    #{item().task.issueNumber} {item().task.title}
                  </text>
                  <text fg={context.theme.text.muted}>
                    {item().status} · revision {item().revision} · attempt {item().attempts} · feedback{" "}
                    {item().feedbackIterations}
                  </text>
                  <Show when={item().branch}>
                    <text fg={context.theme.text.muted}>Branch: {item().branch}</text>
                  </Show>
                  <Show when={item().commitSHA}>
                    <text fg={context.theme.text.muted}>Commit: {item().commitSHA}</text>
                  </Show>
                  <Show when={item().pullRequestURL}>
                    <text fg={context.theme.text.muted}>Draft PR: {item().pullRequestURL}</text>
                  </Show>
                  <Show when={item().publication?.status === "local_only" || item().publication?.status === "disabled"}>
                    <text fg={context.theme.text.feedback.warning.base}>
                      Local-only: external review artifact unavailable
                    </text>
                  </Show>
                  <Show when={item().blocker}>
                    <text fg={context.theme.text.feedback.warning.base}>
                      Blocker {item().blocker?.code}: {item().blocker?.message}
                    </text>
                    <Show when={item().blocker?.action}>
                      <text fg={context.theme.text.faint}>{item().blocker?.action}</text>
                    </Show>
                  </Show>
                  <Show when={gateCommand(item())}>
                    <text fg={context.theme.text.feedback.info.base}>{gateCommand(item())}</text>
                  </Show>
                  <Show when={item().lastError}>
                    <text fg={context.theme.text.feedback.error.base}>{item().lastError}</text>
                  </Show>
                </box>
              )}
            </Show>
            <text> </text>
            <text fg={context.theme.text.faint}>
              up/down select · enter open session · a automation · p scheduler pause · r refresh · d dispatch · x cancel · t retry · g recover · o orphan recover · z delete · e enqueue · c cleanup · w workflow pause/resume
            </text>
          </box>
        )}
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "taskfeed.tui",
  setup(context) {
    const location = () => context.location ?? context.data.location.default()
    const rpc = () => context.client.rpc(TaskfeedRpc)
    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ message, variant })

    const runCommand = async (input?: string) => {
      const raw = input?.trim() ?? ""
      const command = raw.toLowerCase()
      try {
        if (command === "on" || command === "off") {
          await rpc().setAutomation({ enabled: command === "on" }, { location: { directory: location().directory } })
          toast(`Taskfeed automation ${command === "on" ? "enabled" : "disabled"}`, "success")
          return
        }
        if (command === "pause" || command === "resume") {
          await rpc().setPaused({ paused: command === "pause" }, { location: { directory: location().directory } })
          toast(`Taskfeed scheduling ${command === "pause" ? "paused" : "resumed"}`, "success")
          return
        }
        if (command === "refresh") {
          await rpc().refresh({}, { location: { directory: location().directory } })
          toast("Taskfeed refresh requested", "success")
          return
        }
        if (command === "maintenance") {
          const report = await rpc().maintenance({}, { location: { directory: location().directory } })
          if (report.findings.length === 0) {
            await context.ui.dialog.alert({
              title: "Taskfeed maintenance",
              message: "No inconsistent Taskfeed state was found for this project.",
            })
            return
          }
          const finding = await context.ui.dialog.select<MaintenanceFinding>({
            title: "Taskfeed maintenance",
            placeholder: "Select a finding to remove",
            options: report.findings.map((item) => ({
              title: item.title,
              value: item,
              description: maintenanceLine(item),
              footer: item.kind,
            })),
          })
          if (!finding) return
          if (finding.kind === "job") {
            if (finding.active) {
              await context.ui.dialog.alert({
                title: "Taskfeed maintenance",
                message: `${finding.title} may still be executing. Resolve or cancel it before deleting the job record.`,
              })
              return
            }
            const confirmed = await context.ui.dialog.confirm({
              title: "Delete inconsistent Taskfeed job",
              message: `${finding.title}\n${finding.detail}\n\nThis removes the job record and its Taskfeed state. Git branches, commits, worktrees, pull requests and native OpenCode sessions are preserved.`,
              label: { confirm: "Delete job", cancel: "Cancel" },
            })
            if (!confirmed) return
            if (finding.requiresOverride) {
              const override = await context.ui.dialog.confirm({
                title: "Administrative override",
                message: "Execution inactivity is ambiguous. Taskfeed will check the exact job and attempt for a discoverable active execution and will refuse if one may still be running. If it proceeds, you accept responsibility for any execution it cannot discover.",
                label: { confirm: "Accept override", cancel: "Cancel" },
              })
              if (!override) return
            }
            await rpc().deleteJob(
              { jobID: finding.id, ...(finding.requiresOverride ? { authorizeAmbiguous: true } : {}) },
              { location: { directory: location().directory } },
            )
            toast("Taskfeed job deleted", "success")
            return
          }
          const confirmed = await context.ui.dialog.confirm({
            title: finding.kind === "capacity" ? "Remove orphaned capacity reservation" : "Remove inconsistent Taskfeed record",
            message: `${finding.title}\n${finding.detail}\n\nOnly this project's Taskfeed record is removed. No Git or OpenCode data is changed.`,
            label: { confirm: "Remove", cancel: "Cancel" },
          })
          if (!confirmed) return
          await rpc().maintenanceAction(
            {
              kind: finding.kind,
              id: finding.id,
              ...(finding.kind === "capacity" ? { authorizeAmbiguous: true } : {}),
            },
            { location: { directory: location().directory } },
          )
          toast("Taskfeed maintenance record removed", "success")
          return
        }
        if (command === "reset" || command === "reset --dry-run" || command === "reset preview") {
          const preview = await rpc().reset({ dryRun: true }, { location: { directory: location().directory } })
          if (command !== "reset") {
            await context.ui.dialog.alert({ title: "Taskfeed reset preview", message: resetPreview(preview) })
            return
          }
          if (preview.blocked.length > 0) {
            await context.ui.dialog.alert({
              title: "Taskfeed reset is blocked",
              message: resetPreview(preview),
            })
            return
          }
          const confirmed = await context.ui.dialog.confirm({
            title: "Reset Taskfeed project state",
            message: `${resetPreview(preview)}\n\nThis removes only this project's Taskfeed job records, indexes, controls, removal tombstones and runtime settings, and releases only verified inactive capacity reservations. Git branches, commits, worktrees, configuration, pull requests, native OpenCode sessions and other Taskfeed projects are preserved.`,
            label: { confirm: "Reset Taskfeed", cancel: "Cancel" },
          })
          if (!confirmed) return
          const result = await rpc().reset({ dryRun: false }, { location: { directory: location().directory } })
          await context.ui.dialog.alert({
            title: result.executed ? "Taskfeed reset complete" : "Taskfeed reset blocked",
            message: resetPreview(result),
          })
          toast(result.executed ? "Taskfeed project state reset" : "Taskfeed reset was blocked", result.executed ? "success" : "warning")
          return
        }
        if (command.startsWith("enqueue ")) {
          const issueNumber = Number(raw.slice("enqueue ".length).trim())
          if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
            toast("Enter a positive GitHub issue number", "warning")
            return
          }
          await rpc().reEnqueue({ issueNumber }, { location: { directory: location().directory } })
          toast(`Issue #${issueNumber} explicitly re-enqueued`, "success")
          return
        }
      } catch (cause) {
        toast(cause instanceof Error ? cause.message : String(cause), "error")
        return
      }
      context.ui.router.navigate({ type: "plugin", name: PAGE })
    }

    const unregister = context.ui.router.register({
      name: PAGE,
      render: () => <TaskfeedPage />,
    })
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
      unregister()
    }
  },
})
