import { AdmissionRejected, type ExecutionProvider, type ExecutionStatus } from "../core/scheduler.js"
import { executionSelection, type Job } from "../core/job.js"
import { executionOwnerOf } from "../core/ownership.js"
import { ExecutionAdmissionError, PreAdmissionError, type Executor, type OrphanAssessment } from "../core/ports.js"
import { stableHash } from "../util/ids.js"
import type { NativeAgentExecutor } from "./native/harness.js"

export interface ExecutionHost {
  readonly harness: string
  readonly instance?: string
  readonly connection?: string
}

export interface WorkflowLocation {
  run<T>(job: Job, action: () => Promise<T>): Promise<T>
}

export class Provider implements ExecutionProvider {
  constructor(private readonly executor: Executor, private readonly native?: NativeAgentExecutor,
    private readonly location?: WorkflowLocation, private readonly deadlineMs = 0,
    private readonly host?: ExecutionHost, private readonly projectDirectory?: string) {}

  requestID(job: Job, attempt = job.attempt) {
    return this.native ? `msg_tf-${stableHash(`${job.id}:${attempt}`, 32)}` : `tf:${job.id}:${attempt}:run`
  }

  accepts(job: Job): { ok: true } | { ok: false; message: string; kind: "unknown" | "blocked" } {
    const owner = executionOwnerOf(job)
    const active = job.phase === "executing"
    if (!owner) {
      if (job.phase === "queued" && !job.request && !job.handle && !job.previous) return { ok: true }
      return {
        ok: false, kind: active ? "unknown" : "blocked",
        message: "The recorded execution has no harness ownership evidence. Taskfeed will not reinterpret it with the current host.",
      }
    }
    if (this.host && owner.harness !== this.host.harness) {
      return {
        ok: false, kind: active ? "unknown" : "blocked",
        message: `This execution belongs to harness "${owner.harness}", not "${this.host.harness}". Taskfeed will not fall back to another harness or reinterpret the job.`,
      }
    }
    if (active && owner.adapter && owner.adapter !== this.executor.mode) {
      return {
        ok: false, kind: active ? "unknown" : "blocked",
        message: `This execution belongs to the "${owner.adapter}" adapter, not "${this.executor.mode}". Taskfeed will not reinterpret the job with another adapter.`,
      }
    }
    return { ok: true }
  }

  async preflight(job: Job): Promise<{ ok: true } | { ok: false; message: string }> {
    const directory = job.workspace?.directory ?? this.projectDirectory
    const name = executionSelection(job).name
    try {
      if (this.native) return await this.native.preflight(name, directory)
      // Workflow definitions are inherited from the fetched base when the worktree is prepared.
      if (!job.workspace) return { ok: true }
      const preflight = (this.executor as { preflight?: (name: string, directory?: string) => Promise<{ ok: true } | { ok: false; message: string }> }).preflight
      if (preflight) return await preflight.call(this.executor, name, directory)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  async admit(job: Job, verify: () => Promise<void>, saveHandle: (handle: NonNullable<Job["handle"]>) => void) {
    const compatibility = this.accepts(job)
    if (!compatibility.ok) throw new AdmissionRejected(compatibility.message)
    const { issue } = job
    const task = { number: issue.number, title: issue.title }
    const input = {
      jobID: job.id, task, workspace: job.workspace!, execution: { type: this.executor.mode, name: executionSelection(job).name },
      prompt: job.request!.prompt, attempt: job.attempt, requestID: job.request!.id, verifyAdmission: verify,
      ...(job.ownership?.executionID ? { executionID: job.ownership.executionID } : {}),
    }
    try {
      if (this.native && !job.conflict && job.feedback && job.previous?.operation !== "conflict" && job.previous?.sessionID) {
        const sessionID = job.previous.sessionID
        saveHandle({ sessionID, nativeID: sessionID, promptMessageID: input.requestID })
        return await this.native.continue({ ...input, sessionID })
      }
      if (this.native) return await this.native.start({ ...input, kind: job.conflict ? "conflict" : "primary", saveHandle })
      return await this.location!.run(job, () => this.executor.start({ ...input, saveHandle }))
    } catch (error) {
      if (error instanceof PreAdmissionError) throw new AdmissionRejected(error.message, error.transient)
      if (error instanceof ExecutionAdmissionError && error.handle && !this.native) saveHandle(error.handle)
      throw error
    }
  }

  private inspection(job: Job, current: Job["handle"] = job.handle) {
    const { operation: _operation, ...handle } = current ?? {}
    return { jobID: job.id, workspaceDirectory: job.workspace?.directory,
      attempt: job.attempt, ...(job.ownership?.executionID ? { executionID: job.ownership.executionID } : {}), ...handle }
  }

  async observe(job: Job): Promise<ExecutionStatus> {
    const compatibility = this.accepts(job)
    if (!compatibility.ok) return { kind: "unknown", message: compatibility.message, handle: job.handle }
    let handle = job.handle
    const recover = async (): Promise<ExecutionStatus | undefined> => {
      const persisted = handle ? (() => { const { operation: _operation, ...rest } = handle; return rest })() : undefined
      const recovered = await this.executor.recover({
        jobID: job.id, requestID: job.request!.id, attempt: job.attempt, workspace: job.workspace!,
        objective: job.conflict ? "conflict" : undefined,
        ...(job.selection.type === "workflow" ? { workflowID: job.selection.name } : {}),
        ...(job.ownership?.executionID ? { executionID: job.ownership.executionID } : {}),
        hadHandle: Boolean(handle?.sessionID || handle?.runID || handle?.nativeID),
        ...(persisted ? { handle: persisted } : {}),
      })
      if (recovered.kind === "not_admitted") return { kind: "not_admitted", message: recovered.message }
      if (recovered.kind === "unknown") return { kind: "unknown", message: recovered.message }
      handle = recovered.handle
      return undefined
    }
    if (!handle?.sessionID && !handle?.runID && !handle?.nativeID) {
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
    if (!this.accepts(job).ok || (!job.handle?.sessionID && !job.handle?.runID && !job.handle?.nativeID)) return
    await verify()
    const input = this.inspection(job)
    if (this.native) await this.native.cancel({ ...input, attempt: undefined })
    else await this.location!.run(job, () => this.executor.cancel(input))
  }

  async assessOrphan(job: Job): Promise<OrphanAssessment> {
    const compatibility = this.accepts(job)
    if (!compatibility.ok) {
      return { kind: "refused_unavailable", message: compatibility.message }
    }
    if (!job.request?.id || !job.workspace) {
      return { kind: "refused_unavailable", message: "The recorded execution request or worktree is missing, so provider inspection cannot prove inactivity." }
    }
    if (!this.executor.assessOrphan) {
      return { kind: "refused_unavailable", message: "The configured execution provider cannot inspect orphaned executions." }
    }
    const { operation: _operation, ...handle } = job.handle ?? {}
    const input = {
      jobID: job.id, workspaceDirectory: job.workspace.directory, attempt: job.attempt,
      ...(job.ownership?.executionID ? { executionID: job.ownership.executionID } : {}),
      requestID: job.request.id, promptMessageID: handle.promptMessageID, ...handle,
    }
    try {
      return await this.executor.assessOrphan(input)
    } catch (error) {
      return { kind: "refused_unavailable", message: `Provider orphan inspection failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
}
