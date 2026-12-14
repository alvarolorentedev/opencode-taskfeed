import type { ControlOutcome, OrphanAssessmentView } from "../ui/contracts.js"
import type { TaskfeedRpcClient } from "./commands.js"

export interface TuiActionUi {
  confirm(options: { title: string; message: string; label?: { confirm: string; cancel: string } }): Promise<boolean>
  prompt(options: { title: string; description?: string; placeholder?: string }): Promise<string | undefined>
  alert(options: { title: string; message: string }): Promise<unknown>
}

export interface TuiJobTarget {
  readonly jobID: string
  readonly revision?: number
  readonly status: string
  readonly attempts: number
  readonly canRecoverOrphan?: boolean
  readonly canDelete?: boolean
  readonly task: { readonly repository: string; readonly issueNumber: number }
}

export interface TuiActionResult {
  readonly label: string
  readonly outcome: ControlOutcome
  readonly message: string | null
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

function location(directory: string) {
  return { location: { directory } }
}

export async function recoverOrphanAction(input: {
  rpc: TaskfeedRpcClient
  directory: string
  job: TuiJobTarget
  ui: TuiActionUi
}): Promise<TuiActionResult> {
  const label = `Recover orphan #${input.job.task.issueNumber}`
  if (input.job.canRecoverOrphan !== true) {
    return { label, outcome: "refused", message: "Only executing jobs with an ambiguous or unresolved execution reservation can use orphan recovery." }
  }
  let assessment: OrphanAssessmentView
  try {
    assessment = await input.rpc.assessOrphan({ jobID: input.job.jobID }, location(input.directory))
  } catch (error) {
    return { label, outcome: "failed", message: errorMessage(error) }
  }
  if (assessment.outcome === "inactive") {
    const confirmed = await input.ui.confirm({
      title: "Recover orphaned execution",
      message: `Retire attempt ${input.job.attempts} for #${input.job.task.issueNumber}?\n\n${assessment.message}\n\nEvidence: ${assessment.evidence ?? "none"}\n\nThe worktree, branch, commits, candidate, PR and authorized rework are preserved. No new execution starts until Retry is used.`,
      label: { confirm: "Recover orphan", cancel: "Cancel" },
    })
    if (!confirmed) return { label, outcome: "refused", message: "Recovery cancelled" }
    try {
      const operation = await input.rpc.recoverOrphan({
        jobID: input.job.jobID, expectedRevision: assessment.revision, mode: "confirm",
      }, location(input.directory))
      return { label, outcome: operation.outcome, message: operation.message }
    } catch (error) {
      return { label, outcome: "failed", message: errorMessage(error) }
    }
  }
  if (assessment.outcome === "attestation_required") {
    const warning = assessment.warning ??
      "Retiring this attempt assumes the old execution has stopped. If it is still running, a later Retry can start a duplicate execution in the same worktree and branch."
    const value = await input.ui.prompt({
      title: "Attest orphaned execution stopped",
      description: `${assessment.message}\n\nEvidence: ${assessment.evidence ?? "none"}\n\n${warning}\n\nRecord why you attest that the old execution has stopped.`,
      placeholder: "Attestation reason",
    })
    const reason = value?.trim()
    if (!reason) return { label, outcome: "refused", message: "Attestation requires a non-empty reason." }
    const confirmed = await input.ui.confirm({
      title: "Confirm duplicate-execution warning",
      message: `${warning}\n\nJob ${input.job.jobID} (${input.job.task.repository}#${input.job.task.issueNumber}), attempt ${input.job.attempts}.\nReason: ${reason}`,
      label: { confirm: "Attest and recover", cancel: "Cancel" },
    })
    if (!confirmed) return { label, outcome: "refused", message: "Recovery cancelled" }
    try {
      const operation = await input.rpc.recoverOrphan({
        jobID: input.job.jobID, expectedRevision: assessment.revision, mode: "attest", reason,
      }, location(input.directory))
      return { label, outcome: operation.outcome, message: operation.message }
    } catch (error) {
      return { label, outcome: "failed", message: errorMessage(error) }
    }
  }
  await input.ui.alert({ title: "Recover orphan refused", message: assessment.message })
  return { label, outcome: "refused", message: assessment.message }
}

export async function deleteJobAction(input: {
  rpc: TaskfeedRpcClient
  directory: string
  job: TuiJobTarget
  ui: TuiActionUi
}): Promise<TuiActionResult> {
  const label = `Delete job #${input.job.task.issueNumber}`
  if (input.job.canDelete !== true) {
    return { label, outcome: "refused", message: "Only settled jobs with no unresolved execution, publication, delivery or other in-flight operation can be deleted. Archive remains available for settled jobs." }
  }
  if (input.job.revision === undefined) {
    return { label, outcome: "refused", message: "Job revision is unavailable; refresh before deleting." }
  }
  const confirmed = await input.ui.confirm({
    title: "Delete Taskfeed job permanently",
    message: `Permanently delete local Taskfeed job ${input.job.jobID} for ${input.job.task.repository}#${input.job.task.issueNumber} (${input.job.status}, execution ${input.job.attempts})?\n\nThis removes only the local Taskfeed job and disposable operational records. GitHub issues/PRs, branches, commits and worktrees are NOT changed or removed. This cannot be undone.`,
    label: { confirm: "Delete job permanently", cancel: "Cancel" },
  })
  if (!confirmed) return { label, outcome: "refused", message: "Deletion cancelled" }
  try {
    const operation = await input.rpc.deleteJob({
      jobID: input.job.jobID, expectedRevision: input.job.revision, confirm: true,
    }, location(input.directory))
    return { label, outcome: operation.outcome, message: operation.message }
  } catch (error) {
    return { label, outcome: "failed", message: errorMessage(error) }
  }
}

export async function archiveJobAction(input: {
  rpc: TaskfeedRpcClient
  directory: string
  job: TuiJobTarget
  ui: TuiActionUi
}): Promise<TuiActionResult> {
  const label = `Archive #${input.job.task.issueNumber}`
  const confirmed = await input.ui.confirm({
    title: "Archive Taskfeed job",
    message: `Archive Taskfeed job ${input.job.jobID} for ${input.job.task.repository}#${input.job.task.issueNumber} (${input.job.status})? The local record and admission history are preserved. GitHub, branch and worktree are untouched.`,
    label: { confirm: "Archive job", cancel: "Cancel" },
  })
  if (!confirmed) return { label, outcome: "refused", message: "Archive cancelled" }
  try {
    const operation = await input.rpc.archiveJob({ jobID: input.job.jobID }, location(input.directory))
    return { label, outcome: operation.outcome, message: operation.message }
  } catch (error) {
    return { label, outcome: "failed", message: errorMessage(error) }
  }
}
