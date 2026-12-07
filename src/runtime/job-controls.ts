import type { ControlRequest } from "../core/types.js"
import type { ProjectStore } from "../storage/jobs.js"
import { errorMessage } from "./provider-utils.js"

/** A control request Taskfeed declined by policy rather than a provider failure. */
export class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = "Refusal"
  }
}

export interface ControlActions {
  dispatch(jobID: string): Promise<void>
  cancel(jobID: string): Promise<void>
  retry(jobID: string, authorizeExtraAttempt: boolean, refreshExecutionPolicy?: boolean): Promise<void>
  recover(jobID: string): Promise<void>
  recoverOrphan(jobID: string): Promise<void>
  cleanupWorkspace(jobID: string): Promise<void>
  pauseWorkflow(jobID: string): Promise<void>
  resumeWorkflow(jobID: string): Promise<void>
  resumeJob(jobID: string): Promise<void>
}

export function executeControl(control: ControlRequest, actions: ControlActions): Promise<void> {
  const requireJobID = (action: string): string => {
    if (!control.jobID) throw new Refusal(`${action} request is missing a job ID`)
    return control.jobID
  }
  switch (control.action) {
    case "dispatch":
      return actions.dispatch(requireJobID("dispatch"))
    case "cancel":
      return actions.cancel(requireJobID("cancel"))
    case "retry":
      return actions.retry(requireJobID("retry"), control.authorizeExtraAttempt === true, !control.remote && control.refreshExecutionPolicy === true)
    case "recover":
      return actions.recover(requireJobID("recover"))
    case "recover_orphan":
      return actions.recoverOrphan(requireJobID("orphan recovery"))
    case "cleanup_workspace":
      return actions.cleanupWorkspace(requireJobID("cleanup"))
    case "pause_workflow":
      return actions.pauseWorkflow(requireJobID("pause"))
    case "resume_workflow":
      return actions.resumeWorkflow(requireJobID("resume"))
    case "resume_job":
      return actions.resumeJob(requireJobID("resume"))
    default:
      throw new Refusal("Unsupported local control")
  }
}

export async function processJobControls(input: {
  store: Pick<ProjectStore, "controls">
  isLeader: () => Promise<boolean>
  canAttempt: (control: ControlRequest) => boolean
  actions: ControlActions
  verify: (control: ControlRequest) => Promise<string>
  onFailure: (control: ControlRequest, outcome: "failed" | "refused", message: string) => void
  recordOutcome: (control: ControlRequest, outcome: "succeeded" | "failed" | "refused", message: string) => Promise<void>
}): Promise<void> {
  const controls = await input.store.controls()
  for (const control of controls) {
    if (control.status !== "pending" || control.remote || !input.canAttempt(control)) continue
    if (!(await input.isLeader())) return
    let outcome: "succeeded" | "failed" | "refused" = "succeeded"
    let message: string
    try {
      await executeControl(control, input.actions)
      message = await input.verify(control)
    } catch (error) {
      message = errorMessage(error)
      outcome = error instanceof Refusal ? "refused" : "failed"
      input.onFailure(control, outcome, message)
    }
    await input.recordOutcome(control, outcome, message)
  }
}
