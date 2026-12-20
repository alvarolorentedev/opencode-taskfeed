import ui from "@opencode/ui"
import type { JobView, ProjectCatalogEntry } from "./types.js"
import type { TaskfeedSurface } from "./surface.js"
import { jobCardSummary, TASKFEED_LANES, type TaskfeedLaneID } from "./kanban.js"
import { projectFilterValue, type AggregateJob } from "./view-model.js"

type BadgeVariant = "neutral" | "accent" | "subtle" | "warning" | "danger" | "success"
type ProgressTone = "accent" | "success" | "warning" | "danger" | "neutral"

const MUTED = Object.freeze({ size: 12, color: "text-muted" as const })
const SMALL = Object.freeze({ size: 12, color: "text-weak" as const })
const TITLE = Object.freeze({ size: 13, weight: "semibold" as const, color: "text-strong" as const })
const ERROR = Object.freeze({ size: 12, color: "status-danger" as const, wrap: true })
const WARNING = Object.freeze({ size: 12, color: "status-warning" as const, wrap: true })

function retryBudget(job: Pick<JobView, "remainingAttempts">): string | undefined {
  return job.remainingAttempts === undefined
    ? undefined
    : `${job.remainingAttempts} automatic ${job.remainingAttempts === 1 ? "retry" : "retries"} left in this cycle`
}

function statusBadge(status: JobView["status"]): BadgeVariant {
  if (status === "completed") return "success"
  if (status === "failed" || status === "blocked") return "danger"
  if (status === "awaiting_approval") return "warning"
  if (status === "starting" || status === "running" || status === "publishing") return "accent"
  if (status === "cancelled") return "subtle"
  return "neutral"
}

function laneTone(lane: TaskfeedLaneID): ProgressTone {
  if (lane === "running") return "accent"
  if (lane === "review") return "warning"
  if (lane === "attention") return "danger"
  if (lane === "done") return "success"
  return "neutral"
}

function projectLabel(entry: ProjectCatalogEntry): string {
  if (entry.archived) return "Archived"
  if (entry.availability === "unavailable") return `Unavailable \u00b7 ${entry.issue ?? "location"}`
  if (entry.inspection?.config === "invalid") return "Invalid config"
  if (!entry.inspection || (entry.inspection.config === "missing" && !entry.inspection.automation)) return "Not configured"
  if (!entry.inspection.automation) return "Automation unavailable"
  return `${entry.inspection.automation.enabled ? "Enabled" : "Disabled in .taskfeed.yaml"}${entry.inspection.automation.paused ? " \u00b7 paused" : ""}`
}

function isLane(value: unknown): value is TaskfeedLaneID {
  return value === "queued" || value === "running" || value === "review" || value === "attention" || value === "done"
}

function jobsSummaryText(job: JobView): string {
  const budget = retryBudget(job)
  return budget ? `${jobCardSummary(job)} \u00b7 ${budget}` : jobCardSummary(job)
}

function renderHeader(
  view: View,
  surface: TaskfeedSurface,
  options: SurfaceRenderOptions,
  title: string,
  subtitle: string,
): UiNode {
  const actions: UiNode[] = []
  if (surface.mode === "project") {
    actions.push(ui.button({
      text: "All projects",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => surface.setModeAll()),
    }))
    actions.push(ui.button({
      text: "Refresh",
      size: "small",
      variant: "ghost",
      disabled: !surface.canRefresh(),
      loading: surface.projectState.loading,
      onPress: view.Handler(() => surface.refresh()),
    }))
  }
  if (options.onClose) {
    actions.push(ui.button({
      text: "Close",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => options.onClose?.()),
    }))
  }
  return ui.frame(
    {
      direction: "row",
      w: "full",
      px: 12,
      py: 8,
      gap: 10,
      align: "center",
      justify: "between",
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      borderSides: [0, 0, 1, 0],
    },
    [
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
        ui.text(title, { size: 15, weight: "semibold", color: "text-strong", truncate: true, shrink: true, minW: 0 }),
        ui.text(subtitle, { size: 12, color: "text-muted", truncate: true, shrink: true, minW: 0 }),
      ]),
      ui.row({ gap: 6, align: "center", shrink: false }, actions),
    ],
  )
}

function renderWarning(view: View, text: string): UiNode {
  return ui.frame(
    { w: "full", px: 8, py: 6, radius: 6, fill: "status-warning-bg", border: "border-weak", borderWidth: 1 },
    [ui.text(text, WARNING)],
  )
}

function renderError(view: View, text: string): UiNode {
  return ui.frame(
    { w: "full", px: 8, py: 6, radius: 6, fill: "status-danger-bg", border: "border-weak", borderWidth: 1 },
    [ui.text(text, ERROR)],
  )
}

function renderProjectList(
  view: View,
  surface: TaskfeedSurface,
): UiNode {
  const summary = surface.summary()
  const repositories = summary.repositories.filter((repository) => !surface.hideIdleProjects || repository.state !== "idle")
  const children: UiNode[] = [
    ui.row({ gap: 8, align: "center", justify: "between", w: "full" }, [
      ui.text("Projects", { size: 12, weight: "semibold", color: "text-muted" }),
      ui.button({
        text: surface.hideIdleProjects ? "Show idle" : "Hide idle",
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => surface.toggleIdleProjects()),
      }),
    ]),
  ]
  if (repositories.length === 0) {
    const message = surface.dashboardState.loading
      ? "Loading supervised projects\u2026"
      : surface.dashboardState.error
        ? "Project registry unavailable."
        : surface.hideIdleProjects
          ? "No projects require attention or have active work."
          : "No supervised Taskfeed projects found."
    children.push(ui.text(message, MUTED))
  } else {
    children.push(ui.col({ gap: 6, w: "full" }, repositories.map((repository) => {
      const collapsed = surface.collapsedRepositories.has(repository.key)
      const attention = repository.attention[0]
      const capacity = repository.capacity.map((owner) =>
        `${owner.projectName}: ${owner.used}/${owner.limit}${owner.ambiguous ? ` (${owner.ambiguous} reserved)` : ""}${owner.leader ? "" : " standby"}`
      ).join(" · ")
      const counts = `Q ${repository.counts.queued ?? "?"} · R ${repository.counts.running ?? "?"} · Review ${repository.counts.review ?? "?"} · Blocked ${repository.counts.intervention ?? "?"}`
      const state = repository.state === "attention"
        ? "Needs attention"
        : repository.state === "executing"
          ? "Working"
          : repository.state === "unavailable"
            ? "Unavailable"
            : "Idle"
      const header: UiNode[] = [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 3 }, [
          ui.row({ gap: 6, align: "center", wrap: true }, [
            ui.text(repository.name, { size: 13, weight: "semibold", color: "text-strong", truncate: true }),
            ui.badge({
              text: state,
              variant: repository.state === "attention" ? "warning" : repository.state === "executing" ? "accent" : repository.state === "unavailable" ? "danger" : "subtle",
            }),
            ...(repository.attention.length > 0
              ? [ui.badge({ text: `${repository.attention.length} needing action`, variant: "warning" as const })]
              : []),
          ]),
          ui.text(`${repository.projects.length} checkout${repository.projects.length === 1 ? "" : "s"} · ${counts}${capacity ? ` · Capacity ${capacity}` : ""}`, {
            size: 12,
            color: "text-muted",
            wrap: true,
          }),
          ...(attention
            ? [ui.text(attention.issueNumber ? `#${attention.issueNumber} ${attention.taskTitle ?? ""} — ${attention.reason}` : attention.reason, WARNING)]
            : []),
        ]),
        ui.button({
          text: collapsed ? `Show (${repository.projects.length})` : "Hide",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => surface.toggleRepository(repository.key)),
        }),
      ]
      const body: UiNode[] = []
      if (!collapsed) {
        body.push(ui.col({ gap: 4, w: "full" }, repository.projects.map((item) => {
          const entry = item.entry
          const available = !entry.archived && entry.availability === "available"
          const label = projectLabel(entry)
          const projectCounts = item.overview
            ? `scheduler ${item.overview.scheduler.leader ? "owner" : "standby"} · Q ${item.counts.queued ?? 0} · R ${item.counts.running ?? 0} · Review ${item.counts.review ?? 0} · Blocked ${item.counts.intervention ?? 0}`
            : item.error ?? "Taskfeed work without local configuration"
          return ui.frame(
            {
              key: `project-${entry.project.canonical}`,
              direction: "row",
              w: "full",
              pad: 8,
              gap: 8,
              align: "center",
              justify: "between",
              fill: "surface-2",
              border: "border-weak",
              borderWidth: 1,
              radius: 6,
            },
            [
              ui.col({ grow: 1, shrink: true, minW: 0, gap: 3 }, [
                ui.text(`${entry.name}${entry.project.canonical !== repository.repository ? ` · ${entry.project.canonical}` : ""}`, {
                  size: 12,
                  weight: "semibold",
                  color: "text-strong",
                  truncate: true,
                  shrink: true,
                  minW: 0,
                }),
                ui.text(`${label} · ${projectCounts}`, { size: 12, color: "text-muted", wrap: true }),
              ]),
              ui.button({
                text: "Open project",
                size: "small",
                variant: "neutral",
                disabled: !available,
                onPress: view.Handler(() => surface.openProject(entry)),
              }),
            ],
          )
        })))
        if (repository.jobs.length > 0) {
          body.push(ui.col({ gap: 4, w: "full" }, repository.jobs.map((item) => {
            const job = item.job
            const actions: UiNode[] = [
              ui.button({
                text: "Open session",
                size: "small",
                variant: "ghost",
                disabled: !job.sessionID,
                onPress: view.Handler(() => void surface.openSession(job)),
              }),
            ]
            if (job.pullRequestURL) {
              actions.push(ui.button({
                text: job.pullRequestNumber ? `PR #${job.pullRequestNumber}` : "Pull request",
                size: "small",
                variant: "ghost",
                onPress: view.Handler(() => surface.openGitHub(job.pullRequestURL!)),
              }))
            }
            return ui.row({ key: `job-${item.key}`, gap: 6, align: "center", justify: "between", w: "full" }, [
              ui.text(`#${job.task.issueNumber} ${job.task.title} · ${item.summary}`, { size: 12, color: "text-muted", grow: 1, shrink: true, minW: 0, truncate: true }),
              ui.row({ gap: 4, align: "center", shrink: false }, actions),
            ])
          })))
        }
      }
      return ui.frame(
        {
          key: `repository-${repository.key}`,
          direction: "col",
          w: "full",
          pad: 8,
          gap: 6,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          radius: 6,
        },
        [ui.row({ gap: 8, align: "center", justify: "between", w: "full" }, header), ...body],
      )
    })))
  }
  return ui.col({ w: "full", gap: 8 }, children)
}

function renderAggregateDetails(view: View, surface: TaskfeedSurface, item: AggregateJob): UiNode {
  const job = item.job
  const online = surface.serverState().online
  const asJob = job as unknown as JobView
  const buttons: UiNode[] = [
    ui.button({
      text: "Open project job",
      size: "small",
      variant: "neutral",
      onPress: view.Handler(() => surface.openAggregateProject(item)),
    }),
  ]
  if (job.sessionID) {
    buttons.push(ui.button({
      key: "aggregate-session",
      text: "Open native session",
      size: "small",
      variant: "neutral",
      disabled: !online || surface.working,
      loading: surface.working,
      onPress: view.Handler(() => {
        task.spawn(() => surface.openSession({
          project: job.project,
          sessionID: job.sessionID,
          workspaceDirectory: job.workspaceDirectory,
          task: { issueNumber: job.task.issueNumber },
        }))
      }),
    }))
  }
  buttons.push(ui.button({
    text: "GitHub issue",
    size: "small",
    variant: "ghost",
    onPress: view.Handler(() => surface.openGitHub(job.task.issueURL)),
  }))
  if (job.pullRequestURL) {
    buttons.push(ui.button({
      text: "Pull request",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => surface.openGitHub(job.pullRequestURL)),
    }))
  }
  const controls: UiNode[] = []
  if (job.canRecoverOrphan === true) {
    controls.push(ui.button({
      text: "Recover orphan",
      size: "small",
      variant: "neutral",
      disabled: !online,
      onPress: view.Handler(() => {
        const action = surface.aggregateActions(item)
        if (action) task.spawn(() => action.recoverOrphan(asJob))
      }),
    }))
  }
  if (job.canDelete === true) {
    controls.push(ui.button({
      text: "Delete job",
      size: "small",
      variant: "danger",
      disabled: !online,
      onPress: view.Handler(() => {
        const action = surface.aggregateActions(item)
        if (action) task.spawn(() => action.deleteJob(asJob))
      }),
    }))
  }
  const children: UiNode[] = [
    ui.text(`#${job.task.issueNumber} ${job.task.title}`, { size: 13, weight: "semibold", color: "text-strong", wrap: true }),
    ui.row({ gap: 6, align: "center", wrap: true }, [
      ui.badge({ text: job.status, variant: statusBadge(job.status) }),
      ui.badge({ text: `priority ${job.priority}`, variant: "neutral" }),
      ui.badge({ text: `execution ${job.attempts}`, variant: "subtle" }),
      ui.badge({ text: `${job.execution.type} ${job.execution.name}`, variant: "subtle" }),
    ]),
    ui.text(`${item.projectName} \u00b7 ${job.task.repository} \u00b7 ${job.project.canonical}`, MUTED),
  ]
  if (job.queueReason) children.push(ui.text(job.queueReason, MUTED))
  if (job.workspaceDirectory) children.push(ui.text(`Worktree: ${job.workspaceDirectory}`, MUTED))
  if (job.blocker) children.push(ui.text(job.blocker, WARNING))
  if (job.lastError && !job.blocker) children.push(ui.text(job.lastError, ERROR))
  if (job.pullRequestNumber) children.push(ui.text(`Pull request #${job.pullRequestNumber}`, MUTED))
  children.push(ui.text("Navigation", { size: 12, weight: "semibold", color: "text-muted" }))
  children.push(ui.row({ gap: 6, wrap: true }, buttons))
  if (controls.length > 0) {
    children.push(ui.text("Job controls", { size: 12, weight: "semibold", color: "text-muted" }))
    children.push(ui.row({ gap: 6, wrap: true }, controls))
  }
  if (surface.navError) children.push(ui.text(surface.navError, WARNING))
  return ui.frame(
    { w: "full", direction: "col", gap: 6, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 6 },
    children,
  )
}

function renderProjectDetails(view: View, surface: TaskfeedSurface, job: JobView): UiNode {
  const disabled = !surface.canControl()
  const children: UiNode[] = [
    ui.text(`#${job.task.issueNumber} ${job.task.title}`, { size: 13, weight: "semibold", color: "text-strong", wrap: true }),
    ui.row({ gap: 6, align: "center", wrap: true }, [
      ui.badge({ text: job.status, variant: statusBadge(job.status) }),
      ui.badge({ text: `priority ${job.priority}`, variant: "neutral" }),
      ui.badge({ text: `revision ${job.revision}`, variant: "subtle" }),
      ui.badge({ text: `execution ${job.attempts}`, variant: "subtle" }),
      ui.badge({ text: `${job.execution.type} ${job.execution.name}`, variant: "subtle" }),
    ]),
  ]
  if (job.status === "starting" || job.status === "running" || job.status === "publishing") {
    children.push(ui.progressBar({ w: "full", indeterminate: true, height: 4, tone: "accent", label: "Execution in progress" }))
  }
  if (job.branch) children.push(ui.text(`Branch: ${job.branch}`, MUTED))
  if (job.commitSHA) children.push(ui.text(`Commit: ${job.commitSHA}`, { size: 12, color: "text-muted", mono: true, wrap: true }))
  if (job.workspaceDirectory) children.push(ui.text(`Worktree: ${job.workspaceDirectory}`, MUTED))
  if (job.blocker) {
    children.push(ui.text(`Blocker ${job.blocker.code}: ${job.blocker.message}`, WARNING))
    if (job.blocker.action) children.push(ui.text(job.blocker.action, SMALL))
  }
  if (job.waiting) children.push(ui.text(job.waiting.message, MUTED))
  if (job.summary) children.push(ui.text(job.summary, MUTED))
  if (job.lastError && !job.blocker) children.push(ui.text(job.lastError, ERROR))
  const budget = retryBudget(job)
  if (budget) children.push(ui.text(budget, SMALL))
  children.push(ui.text("Actions", { size: 12, weight: "semibold", color: "text-muted" }))
  const buttons: UiNode[] = [
    ui.button({
      text: "Open native session",
      size: "small",
      variant: "neutral",
      disabled,
      loading: surface.working,
      onPress: view.Handler(() => {
        task.spawn(() => surface.openSession({
          project: surface.displayProject() ?? surface.projectState.project ?? { id: "", canonical: "" },
          sessionID: job.sessionID,
          workspaceDirectory: job.workspaceDirectory,
          task: { issueNumber: job.task.issueNumber },
        }))
      }),
    }),
    ui.button({
      text: "GitHub issue",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => surface.openGitHub(job.task.issueURL)),
    }),
  ]
  if (job.pullRequestURL) {
    buttons.push(ui.button({
      text: "Pull request",
      size: "small",
      variant: "ghost",
      onPress: view.Handler(() => surface.openGitHub(job.pullRequestURL)),
    }))
  }
  if (!["completed", "failed", "cancelled"].includes(job.status)) {
    buttons.push(ui.button({
      text: "Cancel",
      size: "small",
      variant: "neutral",
      disabled,
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.cancel(job))
      }),
    }))
  }
  if (job.status === "blocked" || job.status === "failed") {
    buttons.push(ui.button({
      text: "Retry",
      size: "small",
      variant: "neutral",
      disabled,
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.retry(job))
      }),
    }))
  }
  if (job.workspaceDirectory) {
    buttons.push(ui.button({
      text: "Clean worktree",
      size: "small",
      variant: "neutral",
      disabled,
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.cleanupWorkspace(job))
      }),
    }))
  }
  if (job.canRecoverOrphan === true) {
    buttons.push(ui.button({
      text: "Recover orphan",
      size: "small",
      variant: "neutral",
      disabled,
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.recoverOrphan(job))
      }),
    }))
  }
  if (job.phase === "done" || (!job.phase && ["completed", "failed", "cancelled"].includes(job.status))) {
    buttons.push(ui.button({
      text: "Archive job",
      size: "small",
      variant: "neutral",
      disabled,
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.archiveJob(job))
      }),
    }))
  }
  if (job.canDelete === true) {
    buttons.push(ui.button({
      text: "Delete job",
      size: "small",
      variant: "danger",
      disabled,
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.deleteJob(job))
      }),
    }))
  }
  children.push(ui.row({ gap: 6, wrap: true }, buttons))
  if (surface.navError) children.push(ui.text(surface.navError, WARNING))
  return ui.frame(
    { w: "full", direction: "col", gap: 6, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 6 },
    children,
  )
}

function renderProjectBody(view: View, surface: TaskfeedSurface, version: string): UiNode {
  const snapshot = surface.currentSnapshot()
  if (!snapshot) {
    return ui.col({ w: "full", gap: 8 }, [
      ui.text(surface.projectState.loading ? "Loading project Taskfeed\u2026" : surface.projectState.error ?? "No Taskfeed project state is available.", MUTED),
      ...(surface.navError ? [ui.text(surface.navError, WARNING)] : []),
    ])
  }
  const lanes = surface.board()
  const activeLane = surface.activeLane()
  const activeJobs = lanes[activeLane]
  const selected = surface.job()
  const children: UiNode[] = []
  if (surface.projectState.stale) children.push(renderWarning(view, "Showing last known state \u2014 refresh to validate."))
  const configVariant: BadgeVariant = snapshot.config.status === "valid" ? "success" : snapshot.config.status === "invalid" ? "danger" : "warning"
  children.push(ui.col({ w: "full", gap: 6 }, [
    ui.row({ gap: 6, wrap: true, align: "center" }, [
      ui.text(snapshot.config.repository ?? "Repository not configured", { size: 13, weight: "semibold", color: "text-strong" }),
      ui.badge({ text: snapshot.config.status, variant: configVariant }),
      ui.badge({
        text: snapshot.scheduler.enabled ? "automation enabled" : "automation disabled in .taskfeed.yaml",
        variant: snapshot.scheduler.enabled ? "success" : "neutral",
      }),
      ...(snapshot.scheduler.paused ? [ui.badge({ text: "paused", variant: "warning" })] : []),
      ui.badge({ text: `scheduler ${snapshot.scheduler.leader ? "owner" : "standby"} \u00b7 ${snapshot.scheduler.ready ? "ready" : "preparing"}`, variant: "subtle" }),
      ui.badge({ text: `project capacity ${snapshot.scheduler.running}/${snapshot.scheduler.concurrency}`, variant: "subtle" }),
      ui.badge({
        text: snapshot.scheduler.capacityAvailable
          ? `global ${snapshot.scheduler.globalUsed}/${snapshot.scheduler.globalLimit}${snapshot.scheduler.globalAmbiguous > 0 ? ` \u00b7 retained ${snapshot.scheduler.globalAmbiguous}` : ""}`
          : "global capacity unavailable",
        variant: snapshot.scheduler.capacityAvailable ? "subtle" : "warning",
      }),
    ]),
    ui.progressBar({
      w: "full",
      value: snapshot.scheduler.running,
      max: Math.max(1, snapshot.scheduler.concurrency),
      tone: snapshot.scheduler.running >= snapshot.scheduler.concurrency ? "warning" : "accent",
      height: 4,
      label: "Project capacity",
    }),
  ]))
  if (snapshot.config.error) children.push(renderError(view, snapshot.config.error))
  if (snapshot.scheduler.lastError) children.push(renderWarning(view, snapshot.scheduler.lastError))
  children.push(ui.text("Project controls", { size: 12, weight: "semibold", color: "text-muted" }))
  children.push(ui.row({ gap: 6, wrap: true, align: "center" }, [
    ui.button({
      text: "Refresh",
      size: "small",
      variant: "neutral",
      disabled: !surface.canControl(),
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.refresh())
      }),
    }),
    ui.button({
      text: snapshot.scheduler.paused ? "Resume scheduling" : "Pause scheduling",
      size: "small",
      variant: "neutral",
      disabled: !surface.canControl(),
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.pause(snapshot))
      }),
    }),
    ui.button({
      text: "Re-enqueue issue",
      size: "small",
      variant: "neutral",
      disabled: !surface.canControl(),
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.enqueue())
      }),
    }),
    ui.button({
      text: "Maintenance",
      size: "small",
      variant: "neutral",
      disabled: !surface.canControl(),
      onPress: view.Handler(() => {
        const action = surface.projectActions()
        if (action) task.spawn(() => action.maintenance())
      }),
    }),
  ]))
  if (snapshot.jobs.length === 0) {
    children.push(ui.text("No Taskfeed jobs yet. Label an issue ready from an authorized account.", MUTED))
  }
  children.push(ui.tabs({
    value: activeLane,
    variant: "underline",
    size: "small",
    items: TASKFEED_LANES.map((lane) => ({
      id: lane.id,
      label: lane.label,
      badge: String(lanes[lane.id].length),
    })),
    onChange: view.Handler((event) => {
      if (isLane(event.value)) surface.selectProjectLane(event.value)
    }),
  }))
  if (activeJobs.length === 0) {
    children.push(ui.text(`No jobs in ${TASKFEED_LANES.find((lane) => lane.id === activeLane)?.label ?? activeLane}.`, MUTED))
  } else {
    children.push(ui.virtualList({
      key: `project-lane-${activeLane}`,
      w: "full",
      h: Math.min(Math.max(activeJobs.length * 60, 60), 300),
      count: activeJobs.length,
      estimatedRowHeight: 56,
      version: `${version}:${activeLane}:${activeJobs.length}`,
      rowKey: (index) => activeJobs[index]?.jobID ?? String(index),
      gap: 6,
      scrollY: true,
      renderRow: (index) => {
        const item = activeJobs[index]
        if (!item) return ui.box({ key: `empty-${index}`, h: 56 })
        const isSelected = item.jobID === selected?.jobID
        return ui.col(
          {
            key: `job-${item.jobID}`,
            role: "button",
            label: `#${item.task.issueNumber} ${item.task.title}`,
            w: "full",
            gap: 3,
            pad: 8,
            radius: 6,
            border: isSelected ? "border-strong" : "border-weak",
            borderWidth: 1,
            fill: isSelected ? "surface-selected" : "surface-1",
            hover: "surface-hover",
            press: "surface-press",
            onPress: view.Handler(() => surface.selectProjectJob(item)),
          },
          [
            ui.row({ w: "full", gap: 6, align: "center" }, [
              ui.badge({ text: item.status, variant: statusBadge(item.status) }),
              ui.badge({ text: `P${item.priority}`, variant: "subtle" }),
              ui.text(`#${item.task.issueNumber} ${item.task.title}`, {
                size: 13,
                weight: "semibold",
                color: "text-strong",
                truncate: true,
                shrink: true,
                minW: 0,
                grow: 1,
              }),
            ]),
            ui.text(jobsSummaryText(item), { size: 12, color: "text-muted", truncate: true, shrink: true, minW: 0 }),
          ],
        )
      },
    }))
  }
  if (selected) children.push(renderProjectDetails(view, surface, selected))
  if (surface.projectState.error) children.push(renderError(view, surface.projectState.error))
  if (surface.navError && !selected) children.push(ui.text(surface.navError, WARNING))
  return ui.col({ w: "full", gap: 10 }, children)
}

function renderAllBody(view: View, surface: TaskfeedSurface, version: string): UiNode {
  const dashboard = surface.dashboardState
  const summary = surface.summary()
  const children: UiNode[] = []
  const capacity = summary.capacity
  const capacityLabel = capacity ? `${capacity.used}/${capacity.limit}` : "unknown"
  if (summary.scope === "current") {
    children.push(renderWarning(view, "Project discovery is unavailable on this OpenCode host. Showing the current session's project only; other projects and their totals are unknown, not zero. Global capacity is server-wide."))
    const only = summary.projects[0]?.entry
    if (only) {
      children.push(ui.button({
        text: "Current project",
        size: "small",
        variant: "neutral",
        onPress: view.Handler(() => surface.openProject(only)),
      }))
    }
  }
  children.push(ui.row({ gap: 6, wrap: true, align: "center" }, [
    ui.text(
      summary.scope === "current"
        ? "Current project"
        : `${summary.configuredProjects} configured \u00b7 ${summary.availableProjects} available`,
      { size: 13, weight: "semibold", color: "text-strong" },
    ),
    ui.badge({ text: `global capacity ${capacityLabel}`, variant: "subtle" }),
    ui.badge({ text: `running ${summary.running ?? "?"}`, variant: summary.running ? "accent" : "neutral" }),
    ui.badge({ text: `queued ${summary.queued ?? "?"}`, variant: "neutral" }),
    ui.badge({ text: `awaiting review ${summary.reviews ?? "?"}`, variant: summary.reviews ? "warning" : "neutral" }),
    ui.badge({ text: `publishing ${summary.publishing ?? "?"}`, variant: summary.publishing ? "accent" : "neutral" }),
    ui.badge({ text: `intervention ${summary.interventions ?? "?"}`, variant: summary.interventions ? "danger" : "neutral" }),
    ...(summary.capacity?.ambiguous ? [ui.badge({ text: `retained capacity ${summary.capacity.ambiguous}`, variant: "warning" })] : []),
  ]))
  if (capacity) {
    children.push(ui.progressBar({
      w: "full",
      value: capacity.used,
      max: Math.max(1, capacity.limit),
      tone: capacity.used >= capacity.limit ? "warning" : "accent",
      height: 4,
      label: "Global capacity",
    }))
  }
  children.push(ui.text(
    dashboard.error
      ? `${summary.scope === "current" ? "Current project state unavailable" : "Project registry unavailable"}: ${dashboard.error}`
      : summary.capacityError
        ? `Global capacity unavailable: ${summary.capacityError}`
        : summary.capacityInconsistent
          ? "Project scheduler limits disagree with shared server capacity."
          : dashboard.loading
            ? "Refreshing registered projects\u2026"
            : "",
    dashboard.error || summary.capacityError || summary.capacityInconsistent ? ERROR : MUTED,
  ))
  if (summary.capacityInconsistent) {
    children.push(renderError(view, "Project scheduler limits disagree with shared server capacity."))
  }
  const unreadable = surface.unreadableProjects()
  if (unreadable.length > 0) {
    children.push(renderWarning(view, `Partial data: ${unreadable.map((item) => item.entry.name).join(", ")} could not be read. Their jobs and totals are unknown, not zero.`))
  }
  const filterOptions = [
    { value: "all", label: "All projects" },
    ...summary.projects.map((item) => ({
      value: projectFilterValue(item.entry.project),
      label: item.entry.name,
    })),
  ]
  const aggregateLanes = surface.aggregateLanes()
  const aggregateJobs = surface.aggregateJobs()
  const aggregateBoard = surface.aggregateBoard()
  const activeAggregateLane = surface.activeAggregateLane()
  const selectedAggregate = surface.selectedAggregate()
  const aggregateChildren: UiNode[] = [
    ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
      ui.text("Filter by project", SMALL),
      ui.select({
        value: surface.aggregateProject,
        options: filterOptions,
        onChange: view.Handler((event) => {
          if (event.value !== undefined) surface.filterAggregateProject(event.value)
        }),
      }),
      ui.text(`${aggregateJobs.length} ongoing jobs`, MUTED),
    ]),
    ui.tabs({
      value: activeAggregateLane,
      variant: "underline",
      size: "small",
      items: aggregateLanes.map((lane) => ({
        id: lane.id,
        label: lane.label,
        badge: String(aggregateBoard[lane.id].length),
      })),
      onChange: view.Handler((event) => {
        if (isLane(event.value) && event.value !== "done") surface.selectAggregateLane(event.value)
      }),
    }),
  ]
  const laneJobs = aggregateBoard[activeAggregateLane]
  if (aggregateJobs.length === 0) {
    aggregateChildren.push(ui.text(
      unreadable.length > 0 ? "No ongoing jobs in the projects that could be read." : "No ongoing jobs across registered projects.",
      MUTED,
    ))
  } else if (laneJobs.length === 0) {
    aggregateChildren.push(ui.text(`No jobs in ${aggregateLanes.find((lane) => lane.id === activeAggregateLane)?.label ?? activeAggregateLane}.`, MUTED))
  } else {
    aggregateChildren.push(ui.virtualList({
      key: `aggregate-lane-${activeAggregateLane}`,
      w: "full",
      h: Math.min(Math.max(laneJobs.length * 68, 68), 280),
      count: laneJobs.length,
      estimatedRowHeight: 64,
      version: `${version}:${activeAggregateLane}:${surface.aggregateProject}:${laneJobs.length}`,
      rowKey: (index) => laneJobs[index]?.key ?? String(index),
      gap: 6,
      scrollY: true,
      renderRow: (index) => {
        const item = laneJobs[index]
        if (!item) return ui.box({ key: `empty-${index}`, h: 64 })
        const isSelected = item.key === surface.selectedAggregateKey
        return ui.col(
          {
            key: `aggregate-job-${item.key}`,
            role: "button",
            label: `#${item.job.task.issueNumber} ${item.job.task.title}`,
            w: "full",
            gap: 3,
            pad: 8,
            radius: 6,
            border: isSelected ? "border-strong" : "border-weak",
            borderWidth: 1,
            fill: isSelected ? "surface-selected" : "surface-1",
            hover: "surface-hover",
            press: "surface-press",
            onPress: view.Handler(() => surface.selectAggregateJob(item)),
          },
          [
            ui.row({ w: "full", gap: 6, align: "center" }, [
              ui.badge({ text: item.status, variant: statusBadge(item.status) }),
              ui.text(`${item.projectName} \u00b7 ${item.job.task.repository}`, { size: 12, color: "text-muted", truncate: true, shrink: true, minW: 0, grow: 1 }),
            ]),
            ui.text(`#${item.job.task.issueNumber} ${item.job.task.title}`, { size: 13, weight: "semibold", color: "text-strong", truncate: true, shrink: true, minW: 0 }),
            ui.text(`${item.job.priority} \u00b7 ${item.summary}`, { size: 12, color: "text-muted", truncate: true, shrink: true, minW: 0 }),
          ],
        )
      },
    }))
  }
  if (selectedAggregate) aggregateChildren.push(renderAggregateDetails(view, surface, selectedAggregate))
  children.push(ui.frame(
    { w: "full", direction: "col", gap: 8, pad: 10, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 6 },
    aggregateChildren,
  ))
  if (surface.navError && !selectedAggregate) children.push(ui.text(surface.navError, WARNING))
  children.push(renderProjectList(view, surface))
  children.push(ui.button({
    text: "Refresh dashboard",
    variant: "ghost",
    size: "small",
    loading: dashboard.loading,
    onPress: view.Handler(() => surface.refresh()),
  }))
  return ui.col({ w: "full", gap: 10 }, children)
}

export interface SurfaceRenderOptions {
  readonly onClose?: () => void
}

export function renderSurface(
  view: View,
  surface: TaskfeedSurface,
  options: SurfaceRenderOptions = {},
  version = "",
): UiNode {
  const project = surface.displayProject()
  const summary = surface.summary()
  const title = surface.mode === "all"
    ? summary.scope === "current"
      ? "Taskfeed \u00b7 Current project"
      : "Taskfeed \u00b7 All projects"
    : project
      ? `Taskfeed \u00b7 ${surface.currentSnapshot()?.config.repository ?? surface.projectSummary()?.entry.name ?? "Project"}`
      : "Taskfeed \u00b7 Current project"
  const subtitle = `Server: ${surface.serverName()}${project?.canonical ? ` \u00b7 ${project.canonical}` : ""}`
  return ui.col(
    { key: "taskfeed-surface", w: "full", h: "full", minH: 0, fill: "bg-base" },
    [
      renderHeader(view, surface, options, title, subtitle),
      ui.col(
        { key: "taskfeed-body", w: "full", grow: 1, minH: 0, scrollY: true, pad: 12, gap: 10 },
        [surface.mode === "all" ? renderAllBody(view, surface, version) : renderProjectBody(view, surface, version)],
      ),
    ],
  )
}

export function renderDockPlaceholder(
  view: View,
  options: {
    readonly serverName: string
    readonly loading: boolean
    readonly error?: string
    readonly onRetry: () => void
    readonly onClose: () => void
  },
): UiNode {
  return ui.frame(
    { key: "taskfeed-dock-placeholder", w: "full", h: "full", minH: 0, direction: "col", fill: "bg-base" },
    [
      ui.frame(
        { direction: "row", w: "full", px: 12, py: 8, gap: 10, align: "center", justify: "between", fill: "surface-1", border: "border-weak", borderWidth: 1, borderSides: [0, 0, 1, 0] },
        [
          ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
            ui.text("Taskfeed \u00b7 All projects", { size: 15, weight: "semibold", color: "text-strong", truncate: true, shrink: true, minW: 0 }),
            ui.text(`Server: ${options.serverName}`, { size: 12, color: "text-muted", truncate: true, shrink: true, minW: 0 }),
          ]),
          ui.row({ gap: 6, shrink: false }, [
            ui.button({ text: "Retry", size: "small", variant: "ghost", onPress: view.Handler(() => options.onRetry()) }),
            ui.button({ text: "Close", size: "small", variant: "ghost", onPress: view.Handler(() => options.onClose()) }),
          ]),
        ],
      ),
      ui.col({ w: "full", grow: 1, minH: 0, pad: 12, gap: 8 }, [
        options.error
          ? ui.text(options.error, ERROR)
          : ui.text(options.loading ? `Connecting to ${options.serverName}\u2026` : "No dashboard data available.", MUTED),
      ]),
    ],
  )
}

