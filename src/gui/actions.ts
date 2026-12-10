import type {
  AlertOptions,
  ConfirmOptions,
  PromptOptions,
  SelectOptions,
  ToastOptions,
} from "@opencode/plugin/gui"
import type { MaintenanceFinding, ResetReport, TaskfeedOperation, TaskfeedSnapshot } from "../core/types.js"
import type { TaskfeedRpcClient } from "../client/projects.js"
import type { JobView } from "../core/types.js"

export interface TaskfeedActionUI {
  confirm(options: ConfirmOptions): Promise<boolean>
  alert(options: AlertOptions): Promise<void>
  prompt(options: PromptOptions): Promise<string | undefined>
  select<T>(options: SelectOptions<T>): Promise<T | undefined>
  toast(options: ToastOptions): void
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

export class TaskfeedDesktopActions {
  private readonly rpc: () => TaskfeedRpcClient
  private readonly directory: string
  private readonly ui: TaskfeedActionUI
  private readonly onSnapshot: (snapshot: TaskfeedSnapshot) => void
  private readonly scopeCurrent: () => boolean

  constructor(input: {
    rpc: () => TaskfeedRpcClient
    directory: string
    ui: TaskfeedActionUI
    onSnapshot: (snapshot: TaskfeedSnapshot) => void
    scopeCurrent?: () => boolean
  }) {
    this.rpc = input.rpc
    this.directory = input.directory
    this.ui = input.ui
    this.onSnapshot = input.onSnapshot
    this.scopeCurrent = input.scopeCurrent ?? (() => true)
  }

  private location = () => ({ location: { directory: this.directory } })

  private async apply(
    label: string,
    operation: () => Promise<TaskfeedSnapshot | TaskfeedOperation>,
  ): Promise<void> {
    try {
      if (!this.scopeCurrent()) return
      const result = await operation()
      if (!this.scopeCurrent()) return
      const snapshot = "snapshot" in result ? result.snapshot : result
      this.onSnapshot(snapshot)
      const outcome = "outcome" in result ? result.outcome : "succeeded"
      const message = "message" in result ? result.message : null
      this.ui.toast({
        title: label,
        description: outcome === "succeeded" ? message ?? undefined : `${outcome}${message ? ` · ${message}` : ""}`,
        variant: outcome === "succeeded" ? "success" : outcome === "pending" ? "default" : "error",
      })
    } catch (error) {
      if (!this.scopeCurrent()) return
      this.ui.toast({
        title: label,
        description: errorMessage(error),
        variant: "error",
      })
    }
  }

  automation(snapshot: TaskfeedSnapshot): Promise<void> {
    const enabled = !snapshot.scheduler.enabled
    return this.apply(enabled ? "Enable automation" : "Disable automation", () =>
      this.rpc().setAutomation({ enabled }, this.location()),
    )
  }

  pause(snapshot: TaskfeedSnapshot): Promise<void> {
    const paused = !snapshot.scheduler.paused
    return this.apply(paused ? "Pause scheduling" : "Resume scheduling", () =>
      this.rpc().setPaused({ paused }, this.location()),
    )
  }

  refresh(): Promise<void> {
    return this.apply("Refresh Taskfeed", () => this.rpc().refresh({}, this.location()))
  }

  dispatch(job: JobView): Promise<void> {
    return this.apply("Dispatch job", () => this.rpc().dispatch({ jobID: job.jobID }, this.location()))
  }

  async cancel(job: JobView): Promise<void> {
    if (!(await this.ui.confirm({
      title: "Cancel execution",
      description: `Cancel #${job.task.issueNumber}? The workspace is retained.`,
      confirm: "Cancel execution",
    }))) return
    await this.apply("Cancel job", () => this.rpc().cancel({ jobID: job.jobID }, this.location()))
  }

  async continueJob(job: JobView): Promise<void> {
    await this.apply("Continue job", () => this.rpc().continueJob({ jobID: job.jobID }, this.location()))
  }

  async retry(job: JobView): Promise<void> {
    if (!(await this.ui.confirm({
      title: "Retry job",
      description: `Retry #${job.task.issueNumber}? Attempts are not reset. If the configured limit is exhausted, this authorizes one additional attempt.`,
      confirm: "Retry",
    }))) return
    await this.apply("Retry job", () =>
      this.rpc().retry({ jobID: job.jobID, authorizeExtraAttempt: true }, this.location()),
    )
  }

  async recover(job: JobView): Promise<void> {
    if (!(await this.ui.confirm({
      title: "Recover blocked job",
      description: `Verify that Taskfeed #${job.task.issueNumber} has no active prompt, background work or permission, then release its retained capacity? The worktree is kept.`,
      confirm: "Recover job",
    }))) return
    await this.apply("Recover job", () => this.rpc().recover({ jobID: job.jobID }, this.location()))
  }

  async cleanupWorkspace(job: JobView): Promise<void> {
    if (!job.workspaceDirectory) return
    if (!(await this.ui.confirm({
      title: "Remove worktree",
      description: `Remove the clean worktree for #${job.task.issueNumber}? The branch and commits are kept.`,
      confirm: "Remove worktree",
      danger: true,
    }))) return
    await this.apply("Clean up workspace", () =>
      this.rpc().cleanupWorkspace({ jobID: job.jobID }, this.location()),
    )
  }

  async deleteJob(job: JobView): Promise<void> {
    if (!(await this.ui.confirm({
      title: "Delete Taskfeed job",
      description: `Delete the Taskfeed job for #${job.task.issueNumber}? The worktree, branch and commits are kept.`,
      confirm: "Delete job",
      danger: true,
    }))) return
    if (job.capacity?.state === "ambiguous") {
      if (!(await this.ui.confirm({
        title: "Delete ambiguous execution",
        description: "The provider did not prove that this execution is inactive. Deleting the record does not stop any work that may still be running. Accept this override?",
        confirm: "Delete with override",
        danger: true,
      }))) return
      await this.apply("Delete job", () => this.rpc().deleteJob({ jobID: job.jobID, authorizeAmbiguous: true }, this.location()))
      return
    }
    await this.apply("Delete job", () => this.rpc().deleteJob({ jobID: job.jobID }, this.location()))
  }

  async enqueue(): Promise<void> {
    const value = await this.ui.prompt({
      title: "Explicitly re-enqueue a ready GitHub issue",
      description: "The issue must still carry an authorized ready label. This clears any removal tombstone for the issue.",
      placeholder: "Issue number",
      submit: "Re-enqueue",
    })
    if (!value) return
    if (!this.scopeCurrent()) return
    const issueNumber = Number(value.trim())
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      this.ui.toast({ title: "Re-enqueue issue", description: "Enter a positive GitHub issue number", variant: "error" })
      return
    }
    await this.apply(`Re-enqueue #${issueNumber}`, () =>
      this.rpc().reEnqueue({ issueNumber }, this.location()),
    )
  }

  async maintenance(): Promise<void> {
    if (!this.scopeCurrent()) return
    const report = await this.rpc().maintenance({}, this.location()).catch((error) => {
      if (this.scopeCurrent()) {
        this.ui.toast({ title: "Taskfeed maintenance", description: errorMessage(error), variant: "error" })
      }
      return undefined
    })
    if (!report || !this.scopeCurrent()) return
    if (report.findings.length === 0) {
      await this.ui.alert({ title: "Taskfeed maintenance", description: "No inconsistent Taskfeed state was found for this project." })
      return
    }
    const finding = await this.ui.select<MaintenanceFinding>({
      title: "Taskfeed maintenance",
      placeholder: "Select a finding to remove",
      options: report.findings.map((item) => ({
        title: item.title + (item.active ? " · ACTIVE" : item.requiresOverride ? " · override required" : ""),
        value: item,
        description: `${item.detail} · ${item.kind}`,
      })),
    })
    if (!finding || !this.scopeCurrent()) return
    if (finding.kind === "job") {
      if (finding.active) {
        await this.ui.alert({ title: "Taskfeed maintenance", description: `${finding.title} may still be executing. Resolve or cancel it before deleting the job record.` })
        return
      }
      if (!(await this.ui.confirm({
        title: "Delete inconsistent Taskfeed job",
        description: `${finding.title}\n${finding.detail}\n\nThis removes the job record and its Taskfeed state. Git branches, commits, worktrees, pull requests and native OpenCode sessions are preserved.`,
        confirm: "Delete job",
        danger: true,
      }))) return
      if (finding.requiresOverride && !(await this.ui.confirm({
        title: "Administrative override",
        description: "Execution inactivity is ambiguous. Taskfeed will check the exact job and attempt for a discoverable active execution and will refuse if one may still be running. If it proceeds, you accept responsibility for that uncertainty.",
        confirm: "Accept override",
        danger: true,
      }))) return
      await this.apply("Delete inconsistent job", () => this.rpc().deleteJob(
        { jobID: finding.id, ...(finding.requiresOverride ? { authorizeAmbiguous: true } : {}) },
        this.location(),
      ))
      return
    }
    if (finding.kind !== "capacity" && finding.kind !== "index" && finding.kind !== "control") return
    const kind = finding.kind
    if (!(await this.ui.confirm({
      title: kind === "capacity" ? "Remove orphaned capacity reservation" : "Remove inconsistent Taskfeed record",
      description: `${finding.title}\n${finding.detail}\n\nOnly this project's Taskfeed record is removed. No Git or OpenCode data is changed.`,
      confirm: "Remove",
      danger: true,
    }))) return
    await this.apply("Remove maintenance record", () => this.rpc().maintenanceAction(
      {
        kind,
        id: finding.id,
        ...(kind === "capacity" ? { authorizeAmbiguous: true } : {}),
      },
      this.location(),
    ))
  }

  async reset(): Promise<void> {
    if (!this.scopeCurrent()) return
    const preview = await this.rpc().reset({ dryRun: true }, this.location()).catch((error) => {
      if (this.scopeCurrent()) {
        this.ui.toast({ title: "Taskfeed reset", description: errorMessage(error), variant: "error" })
      }
      return undefined
    })
    if (!preview || !this.scopeCurrent()) return
    const message = resetPreview(preview)
    if (preview.blocked.length > 0) {
      await this.ui.alert({ title: "Taskfeed reset is blocked", description: message })
      return
    }
    if (!(await this.ui.confirm({
      title: "Reset Taskfeed project state",
      description: `${message}\n\nThis removes only this project's Taskfeed job records, indexes, controls, removal tombstones and runtime settings, and releases only verified inactive capacity reservations. Git branches, commits, worktrees, configuration, pull requests, native OpenCode sessions and other Taskfeed projects are preserved.`,
      confirm: "Reset Taskfeed",
      danger: true,
    }))) return
    if (!this.scopeCurrent()) return
    const result = await this.rpc().reset({ dryRun: false }, this.location()).catch((error) => {
      if (this.scopeCurrent()) {
        this.ui.toast({ title: "Taskfeed reset", description: errorMessage(error), variant: "error" })
      }
      return undefined
    })
    if (!result || !this.scopeCurrent()) return
    await this.ui.alert({
      title: result.executed ? "Taskfeed reset complete" : "Taskfeed reset blocked",
      description: resetPreview(result),
    })
    if (result.executed && this.scopeCurrent()) {
      try {
        const next = await this.rpc().getSnapshot({}, this.location())
        if (this.scopeCurrent()) this.onSnapshot(next)
      } catch (error) {
        if (!this.scopeCurrent()) return
        this.ui.toast({
          title: "Taskfeed reset succeeded",
          description: `The state was reset, but the refreshed snapshot could not be loaded: ${errorMessage(error)}`,
          variant: "default",
        })
      }
    }
  }
}

function resetPreview(report: ResetReport): string {
  return [
    `Project: ${report.projectKey}`,
    `Automation: ${report.automationEnabled ? "ENABLED (must be disabled)" : "disabled"}`,
    `Jobs: ${report.jobs.length}`,
    ...report.jobs.slice(0, 12).map((job) => `- ${job.jobID} · #${job.issueNumber} · ${job.status} · session/run ${job.sessionID ?? "none"} · worktree ${job.workspaceDirectory ?? "none"}`),
    ...(report.jobs.length > 12 ? [`- … ${report.jobs.length - 12} more jobs`] : []),
    `Issue indexes: ${report.indexes.length}`,
    `Pending controls: ${report.controls.length}`,
    `Removal tombstones: ${report.tombstones.length}`,
    `Runtime settings override: ${report.settings ? "yes" : "no"}`,
    `Capacity reservations: ${report.capacity.length}`,
    ...(report.blocked.length > 0 ? ["", "Blocked:", ...report.blocked.map((reason) => `- ${reason}`)] : []),
    ...(report.warnings.length > 0 ? ["", "Warnings:", ...report.warnings.map((warning) => `- ${warning}`)] : []),
  ].join("\n")
}
