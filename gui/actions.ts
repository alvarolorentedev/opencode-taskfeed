import type {
  JobView,
  MaintenanceReport,
  OrphanAssessmentView,
  TaskfeedOperation,
  TaskfeedSnapshot,
} from "./types.js"

export interface TaskfeedActionUI {
  confirm(options: {
    title: string
    description?: string
    confirm: string
    danger?: boolean
  }): Promise<boolean>
  alert(options: { title: string; description: string }): Promise<void>
  prompt(options: {
    title: string
    description?: string
    placeholder?: string
    submit?: string
  }): Promise<string | undefined>
  select<T>(options: unknown): Promise<T | undefined>
  toast(options: {
    title: string
    description?: string
    variant?: "default" | "success" | "error"
  }): void
}

export interface TaskfeedActionRpc {
  setPaused(input: { paused: boolean }, options?: { location: { directory: string } }): Promise<TaskfeedSnapshot>
  refresh(input: Record<string, never>, options?: { location: { directory: string } }): Promise<TaskfeedSnapshot>
  cancel(input: { jobID: string }, options?: { location: { directory: string } }): Promise<TaskfeedOperation>
  retry(input: { jobID: string }, options?: { location: { directory: string } }): Promise<TaskfeedOperation>
  cleanupWorkspace(input: { jobID: string }, options?: { location: { directory: string } }): Promise<TaskfeedOperation>
  archiveJob(input: { jobID: string }, options?: { location: { directory: string } }): Promise<TaskfeedOperation>
  deleteJob(
    input: { jobID: string; expectedRevision: number; confirm: true },
    options?: { location: { directory: string } },
  ): Promise<TaskfeedOperation>
  assessOrphan(input: { jobID: string }, options?: { location: { directory: string } }): Promise<OrphanAssessmentView>
  recoverOrphan(
    input: { jobID: string; expectedRevision: number; mode: "confirm" | "attest"; reason?: string },
    options?: { location: { directory: string } },
  ): Promise<TaskfeedOperation>
  maintenance(input: Record<string, never>, options?: { location: { directory: string } }): Promise<MaintenanceReport>
  reEnqueue(input: { issueNumber: number }, options?: { location: { directory: string } }): Promise<TaskfeedSnapshot>
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

export class TaskfeedDesktopActions {
  private readonly rpc: () => TaskfeedActionRpc
  private readonly directory: string
  private readonly ui: TaskfeedActionUI
  private readonly onSnapshot: (snapshot: TaskfeedSnapshot) => void
  private readonly scopeCurrent: () => boolean

  constructor(input: {
    rpc: () => TaskfeedActionRpc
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
        description: outcome === "succeeded" ? message ?? undefined : `${outcome}${message ? ` \u00b7 ${message}` : ""}`,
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

  pause(snapshot: TaskfeedSnapshot): Promise<void> {
    const paused = !snapshot.scheduler.paused
    return this.apply(paused ? "Pause scheduling" : "Resume scheduling", () =>
      this.rpc().setPaused({ paused }, this.location()),
    )
  }

  refresh(): Promise<void> {
    return this.apply("Refresh Taskfeed", () => this.rpc().refresh({}, this.location()))
  }

  async cancel(job: JobView): Promise<void> {
    if (!(await this.ui.confirm({
      title: "Cancel execution",
      description: `Cancel #${job.task.issueNumber}? The workspace is retained.`,
      confirm: "Cancel execution",
    }))) return
    await this.apply("Cancel job", () => this.rpc().cancel({ jobID: job.jobID }, this.location()))
  }

  async retry(job: JobView): Promise<void> {
    if (!(await this.ui.confirm({
      title: "Retry job",
      description: `Retry #${job.task.issueNumber}? This resumes the saved step or starts a new attempt once inactivity is confirmed.`,
      confirm: "Retry",
    }))) return
    await this.apply("Retry job", () =>
      this.rpc().retry({ jobID: job.jobID }, this.location()),
    )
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

  async archiveJob(job: JobView): Promise<void> {
    if (!(await this.ui.confirm({
      title: "Archive Taskfeed job",
      description: `Archive the settled Taskfeed job for #${job.task.issueNumber}? The local record and admission history are preserved. The worktree, branch and commits are kept.`,
      confirm: "Archive job",
    }))) return
    await this.apply("Archive job", () => this.rpc().archiveJob({ jobID: job.jobID }, this.location()))
  }

  async deleteJob(job: JobView): Promise<void> {
    if (job.canDelete !== true) {
      this.ui.toast({
        title: "Delete job refused",
        description: "Only settled jobs with no unresolved execution, publication, delivery or other in-flight operation can be deleted.",
        variant: "error",
      })
      return
    }
    if (!(await this.ui.confirm({
      title: "Delete Taskfeed job permanently",
      description: `Permanently delete local Taskfeed job ${job.jobID} for ${job.task.repository}#${job.task.issueNumber} (${job.status})?\n\nThis removes only the local Taskfeed job and disposable operational records. GitHub issues/PRs, branches, commits and worktrees are NOT changed or removed. This cannot be undone.`,
      confirm: "Delete job permanently",
      danger: true,
    }))) return
    await this.apply("Delete job", () => this.rpc().deleteJob({
      jobID: job.jobID, expectedRevision: job.revision, confirm: true,
    }, this.location()))
  }

  private async refreshAfterRefusal(): Promise<void> {
    try {
      const snapshot = await this.rpc().refresh({}, this.location())
      if (this.scopeCurrent()) this.onSnapshot(snapshot)
    } catch {
      // The refusal message is already shown; a failed refresh must not hide it.
    }
  }

  async recoverOrphan(job: JobView): Promise<void> {
    if (job.canRecoverOrphan !== true) {
      this.ui.toast({
        title: "Recover orphan refused",
        description: "Only executing jobs with an ambiguous or unresolved execution reservation can use orphan recovery.",
        variant: "error",
      })
      return
    }
    let assessment: OrphanAssessmentView
    try {
      if (!this.scopeCurrent()) return
      assessment = await this.rpc().assessOrphan({ jobID: job.jobID }, this.location())
      if (!this.scopeCurrent()) return
    } catch (error) {
      if (!this.scopeCurrent()) return
      this.ui.toast({ title: "Recover orphan refused", description: errorMessage(error), variant: "error" })
      await this.refreshAfterRefusal()
      return
    }
    if (assessment.outcome === "inactive") {
      if (!(await this.ui.confirm({
        title: "Recover orphaned execution",
        description: `Retire attempt ${job.attempts} for #${job.task.issueNumber}?\n\n${assessment.message}\n\nEvidence: ${assessment.evidence ?? "none"}\n\nThe worktree, branch, commits, candidate, PR and authorized rework are preserved. No new execution starts until Retry is used.`,
        confirm: "Recover orphan",
        danger: true,
      }))) return
      await this.apply("Recover orphan", () => this.rpc().recoverOrphan({
        jobID: job.jobID, expectedRevision: assessment.revision, mode: "confirm",
      }, this.location()))
      return
    }
    if (assessment.outcome === "attestation_required") {
      const warning = assessment.warning ?? "Retiring this attempt assumes the old execution has stopped and risks duplicate execution if it is still running."
      const value = await this.ui.prompt({
        title: "Attest orphaned execution stopped",
        description: `${assessment.message}\n\nEvidence: ${assessment.evidence ?? "none"}\n\n${warning}\n\nRecord why you attest that the old execution has stopped.`,
        placeholder: "Attestation reason",
        submit: "Continue",
      })
      const reason = value?.trim()
      if (!reason) {
        this.ui.toast({ title: "Recover orphan", description: "Attestation requires a non-empty reason.", variant: "error" })
        await this.refreshAfterRefusal()
        return
      }
      if (!(await this.ui.confirm({
        title: "Confirm duplicate-execution warning",
        description: `${warning}\n\nJob ${job.jobID} (${job.task.repository}#${job.task.issueNumber}), attempt ${job.attempts}.\nReason: ${reason}`,
        confirm: "Attest and recover",
        danger: true,
      }))) return
      await this.apply("Recover orphan", () => this.rpc().recoverOrphan({
        jobID: job.jobID, expectedRevision: assessment.revision, mode: "attest", reason,
      }, this.location()))
      return
    }
    this.ui.toast({ title: "Recover orphan refused", description: assessment.message, variant: "error" })
    await this.refreshAfterRefusal()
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
      description: report.findings.map((item) => `${item.title}\n${item.detail}`).join("\n\n") ||
        "All execution reservations have a known state.",
    })
  }
}
