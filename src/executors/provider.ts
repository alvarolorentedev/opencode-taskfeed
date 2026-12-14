import { AdmissionRejected, type ExecutionProvider, type ExecutionStatus } from "../core/scheduler.js"
import { executionSelection, type Job } from "../core/job.js"
import { ExecutionAdmissionError, PreAdmissionError, type Executor, type OrphanAssessment } from "../core/ports.js"
import { stableHash } from "../util/ids.js"
import type { NativeExecutor } from "./native/executor.js"
import type { FlowgraphLocation } from "./flowgraph/location.js"

export class Provider implements ExecutionProvider {
  constructor(private readonly executor: Executor, private readonly native?: NativeExecutor,
    private readonly location?: FlowgraphLocation, private readonly deadlineMs = 0) {}

  requestID(job: Job, attempt = job.attempt) {
    return this.native ? `msg_tf-${stableHash(`${job.id}:${attempt}`, 32)}` : `tf:${job.id}:${attempt}:run`
  }

  async admit(job: Job, verify: () => Promise<void>, saveHandle: (handle: NonNullable<Job["handle"]>) => void) {
    const { issue } = job
    const task = { number: issue.number, title: issue.title }
    const input = {
      jobID: job.id, task, workspace: job.workspace!, execution: { type: this.executor.mode, name: executionSelection(job).name },
      prompt: job.request!.prompt, attempt: job.attempt, requestID: job.request!.id, verifyAdmission: verify,
    }
    try {
      if (this.native && !job.conflict && job.feedback && job.previous?.operation !== "conflict" && job.previous?.sessionID) {
        const sessionID = job.previous.sessionID
        saveHandle({ sessionID, promptMessageID: input.requestID })
        return await this.native.continue({ ...input, sessionID })
      }
      if (this.native) return await this.native.start({ ...input, kind: job.conflict ? "conflict" : "primary", saveHandle })
      return await this.location!.run(job, () => this.executor.start(input))
    } catch (error) {
      if (error instanceof PreAdmissionError) throw new AdmissionRejected(error.message, error.transient)
      if (error instanceof ExecutionAdmissionError && error.handle && !this.native) saveHandle(error.handle)
      throw error
    }
  }

  private inspection(job: Job, current: Job["handle"] = job.handle) {
    const { operation: _operation, ...handle } = current ?? {}
    return { jobID: job.id, workspaceDirectory: job.workspace?.directory,
      attempt: job.attempt, ...handle }
  }

  async observe(job: Job): Promise<ExecutionStatus> {
    let handle = job.handle
    const recover = async (): Promise<ExecutionStatus | undefined> => {
      const recovered = await this.executor.recover({
        jobID: job.id, requestID: job.request!.id, attempt: job.attempt, workspace: job.workspace!,
        objective: job.conflict ? "conflict" : undefined,
      })
      if (recovered.kind === "not_admitted") return { kind: "not_admitted", message: recovered.message }
      if (recovered.kind === "unknown") return { kind: "unknown", message: recovered.message }
      handle = recovered.handle
      return undefined
    }
    if (!handle?.sessionID && !handle?.runID) {
      const status = await recover()
      if (status) return status
    }
    let observed = await this.executor.inspect(this.inspection(job, handle))
    // A persisted run that Flowgraph no longer has is re-established from the
    // exact request ID instead of being reported as permanently unverifiable.
    if (observed.state === "blocked" && observed.error?.code === "run_missing") {
      const status = await recover()
      if (status) return status
      observed = await this.executor.inspect(this.inspection(job, handle))
    }
    const { state, error } = observed
    if (observed.admitted === false) return { kind: "unknown", handle, message: "The deterministic prompt has not been confirmed" }
    if (observed.rootSessionID) handle = { ...handle, rootSessionID: observed.rootSessionID }
    if (state === "completed" && observed.inactive !== false) return { kind: "success", summary: observed.summary, handle }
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

  async assessOrphan(job: Job): Promise<OrphanAssessment> {
    if (!job.request?.id || !job.workspace) {
      return { kind: "refused_unavailable", message: "The recorded execution request or worktree is missing, so provider inspection cannot prove inactivity." }
    }
    if (!this.executor.assessOrphan) {
      return { kind: "refused_unavailable", message: "The configured execution provider cannot inspect orphaned executions." }
    }
    const { operation: _operation, ...handle } = job.handle ?? {}
    const input = {
      jobID: job.id, workspaceDirectory: job.workspace.directory, attempt: job.attempt,
      requestID: job.request.id, promptMessageID: handle.promptMessageID, ...handle,
    }
    try {
      return await this.executor.assessOrphan(input)
    } catch (error) {
      return { kind: "refused_unavailable", message: `Provider orphan inspection failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
}
