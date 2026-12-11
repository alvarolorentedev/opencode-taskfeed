import { AdmissionRejected, type ExecutionProvider, type ExecutionStatus } from "../core/scheduler.js"
import type { Job } from "../core/job.js"
import { ExecutionAdmissionError, PreAdmissionError, type Executor } from "../core/ports.js"
import type { IssueTask } from "../core/types.js"
import { stableHash } from "../util/ids.js"
import type { NativeExecutor } from "./native/executor.js"
import type { FlowgraphLocation } from "./flowgraph/location.js"

export class Provider implements ExecutionProvider {
  constructor(private readonly executor: Executor, private readonly native?: NativeExecutor,
    private readonly location?: FlowgraphLocation, private readonly deadlineMs = 0) {}

  requestID(job: Job) {
    return this.native ? `msg_tf-${stableHash(`${job.id}:${job.attempt}`, 32)}` : `tf:${job.id}:${job.attempt}:run`
  }

  validate(job: Job) {
    return this.executor.validate({ name: job.selection.name, directory: job.workspace!.directory, expected: job.policy })
  }

  async admit(job: Job, verify: () => Promise<void>, saveHandle: (handle: NonNullable<Job["handle"]>) => void) {
    const { issue } = job
    const task: IssueTask = { ...issue, body: "", bodyHash: "", updatedAt: "", labels: [], comments: [],
      linkedPullRequests: [], enqueuedBy: job.authorization.actor, enqueuedAt: job.authorization.at }
    const input = {
      jobID: job.id, task, workspace: job.workspace!, execution: { type: this.executor.mode, name: job.selection.name },
      prompt: job.request!.prompt, attempt: job.attempt, requestID: job.request!.id, context: job.policy, verifyAdmission: verify,
    }
    try {
      if (this.native && job.feedback && job.previous?.sessionID) {
        const sessionID = job.previous.sessionID
        saveHandle({ sessionID, promptMessageID: input.requestID })
        return await this.native.continue({ ...input, sessionID })
      }
      if (this.native) return await this.native.start({ ...input, saveHandle })
      return await this.location!.run(job, () => this.executor.start(input))
    } catch (error) {
      if (error instanceof PreAdmissionError) throw new AdmissionRejected(error.message, error.transient)
      if (error instanceof ExecutionAdmissionError && error.handle && !this.native) saveHandle(error.handle)
      throw error
    }
  }

  private inspection(job: Job) {
    return { jobID: job.id, workspaceDirectory: job.workspace?.directory,
      attempt: job.attempt, ...job.handle }
  }

  async observe(job: Job): Promise<ExecutionStatus> {
    let handle = job.handle
    if (!handle?.sessionID && !handle?.runID) {
      const recovered = await this.executor.recover({
        jobID: job.id, requestID: job.request!.id, attempt: job.attempt, workspace: job.workspace!,
      })
      if (recovered.kind === "not_admitted") return recovered
      if (recovered.kind === "unknown") return { kind: "unknown", message: recovered.message }
      handle = recovered.handle
    }
    const input = this.inspection({ ...job, handle })
    const observed = await this.executor.inspect(input)
    const { state, error } = observed
    if (observed.admitted === false) return { kind: "unknown", handle, message: "The deterministic prompt has not been confirmed" }
    if (observed.rootSessionID) handle = { ...handle, rootSessionID: observed.rootSessionID }
    if (state === "completed" && observed.inactive !== false) return { kind: "success", summary: observed.summary, noChange: observed.noChanges, handle }
    if (state === "blocked" && observed.inactive === true) return { kind: "failure", message: error?.message, retryable: false }
    if (state === "failed" && observed.inactive !== false) return { kind: "failure", message: error?.message, retryable: true }
    if (state === "cancelled" && observed.inactive === true) return { kind: "cancelled" }
    if (state === "waiting" || observed.pendingPermission) return { kind: "waiting", message: error?.message, handle }
    if (state === "running") return {
      kind: "active", handle,
      ...(this.deadlineMs && job.started && job.started + this.deadlineMs <= Date.now() ? { message: "Execution deadline exceeded", deadlinePassed: true } : {}),
    }
    return { kind: "unknown", message: error?.message, handle }
  }

  async cancel(job: Job, verify: () => Promise<void>) {
    if (!job.handle?.sessionID && !job.handle?.runID) return
    await verify()
    const input = this.inspection(job)
    if (this.native) await this.native.cancel({ ...input, attempt: undefined })
    else await this.location!.run(job, () => this.executor.cancel(input))
  }
}
