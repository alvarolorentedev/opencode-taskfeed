import type {
  AlertOptions,
  ConfirmOptions,
  PromptOptions,
  SelectOptions,
  ToastOptions,
} from "@opencode/plugin/gui"
import type { TaskfeedOperation, TaskfeedSnapshot } from "../ui/contracts.js"
import type { TaskfeedRpcClient } from "../client/projects.js"
import type { JobView } from "../ui/contracts.js"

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
      description: `Retry #${job.task.issueNumber}? This resumes the saved step or starts a new attempt once inactivity is confirmed.`,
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
      title: "Archive Taskfeed job",
      description: `Archive the settled Taskfeed job for #${job.task.issueNumber}? The worktree, branch and commits are kept.`,
      confirm: "Archive job",
      danger: true,
    }))) return
    await this.apply("Archive job", () => this.rpc().deleteJob({ jobID: job.jobID }, this.location()))
  }

  async enqueue(): Promise<void> {
    const value = await this.ui.prompt({
      title: "Explicitly re-enqueue a ready GitHub issue",
      description: "The issue must still carry an authorized ready label. Existing jobs keep their original authorization and history.",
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
    const report = await this.rpc().maintenance({}, this.location())
    await this.ui.alert({
      title: "Taskfeed maintenance",
      description: report.findings.map((item) => `${item.title}
${item.detail}`).join("\n\n") ||
        "All execution reservations have a known state.",
    })
  }
}
