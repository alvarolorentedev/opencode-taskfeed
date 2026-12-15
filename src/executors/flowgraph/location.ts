import { realpathSync } from "node:fs"
import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"
import { isRpcError } from "@opencode/client/promise"
import type { Job } from "../../core/job.js"
import { PreAdmissionError } from "../../core/ports.js"
import { redact } from "../../util/redact.js"
import { WorkerCall, type ProjectDatabase, type WorkerResult } from "../../storage/database.js"
import type { OpenCodeNativeBridge } from "../native/bridge.js"
import { FlowgraphRpc } from "./rpc.js"
import { PRE_ADMISSION_START_ERRORS, type FlowgraphClient } from "./executor.js"

type Method = WorkerCall["method"]
type Local = Record<Method, (input: unknown) => Promise<unknown>>
const mutations = new Set(["startRun", "cancelRun"])
function normalize(directory: string) {
  try { return realpathSync(directory) } catch { return directory }
}
function ownsWorkflowExecution(job: Job | undefined): boolean {
  return Boolean(job?.ownership && job.ownership.adapter === "workflow" &&
    job.ownership.requestID === job.request?.id && job.ownership.attempt === job.attempt)
}

export class FlowgraphLocation {
  private timer?: ReturnType<typeof setInterval>
  private running?: Promise<void>
  private readonly scope = new AsyncLocalStorage<Job>()
  private readonly directory: string

  constructor(private readonly db: ProjectDatabase, directory: string,
    private readonly local: Local, private readonly bridge: OpenCodeNativeBridge) {
    this.directory = normalize(directory)
  }

  run<T>(job: Job, action: () => Promise<T>): Promise<T> {
    return this.scope.run(job, action)
  }

  get client(): FlowgraphClient {
    return Object.fromEntries(WorkerCall.shape.method.options.map((method) => [
      method, (input: unknown, options?: { location?: { directory?: string } }) =>
        this.call(method, input, options?.location?.directory ?? this.directory),
    ])) as unknown as FlowgraphClient
  }

  private async call(method: Method, input: unknown, directory: string) {
    const target = normalize(directory)
    if (target === this.directory) {
      if (mutations.has(method)) throw new PreAdmissionError("Flowgraph execution must use the assigned worktree")
      return await this.local[method](input)
    }
    const scopedJob = mutations.has(method) ? this.scope.getStore() : undefined
    if (mutations.has(method) && !scopedJob) throw new PreAdmissionError("Missing Flowgraph execution claim")
    await this.bridge.ensureLocation(target)
    const job = scopedJob && this.db.get(scopedJob.id)
    if (mutations.has(method) && (!job?.reserved || normalize(job.workspace?.directory ?? "") !== target || !ownsWorkflowExecution(job))) {
      throw new PreAdmissionError("The Flowgraph execution claim is no longer current")
    }
    const call = WorkerCall.parse({
      id: randomUUID(), project: this.db.project, owner: this.db.owner, directory: target,
      expires: Date.now() + 15_000, method, input, job: job?.id, revision: job?.revision,
    })
    this.db.enqueue(call)
    while (Date.now() < call.expires) {
      const result = this.db.response(call.id)
      if (result) {
        if ("output" in result) return result.output
        if (result.rejected) throw new PreAdmissionError(result.error, { transient: result.transient === true })
        throw new Error(result.error)
      }
      await wait(100)
    }
    this.db.removeCall(call.id)
    throw new Error("The location-scoped Flowgraph RPC response was not confirmed")
  }

  start() {
    this.timer = setInterval(() => {
      if (!this.running) this.running = this.tick().catch(() => undefined).finally(() => { this.running = undefined })
    }, 150)
    this.timer.unref?.()
  }

  async stop() {
    clearInterval(this.timer)
    await this.running
  }

  private async tick() {
    const call = this.db.claim(this.directory)
    if (!call) return
    let dispatched = false
    let result: WorkerResult
    try {
      const rpc = FlowgraphRpc.methods[call.method]
      const input = rpc.input.parse(call.input)
      const job = this.db.verifyWorker(call)
      if (mutations.has(call.method)) {
        if (!job) throw new Error("Flowgraph action has no execution claim")
        const command = input as { requestID?: string; runID?: string; workflowID?: string; objective?: string }
        if (!ownsWorkflowExecution(job)) throw new Error("Flowgraph action does not match the recorded execution owner")
        if (call.method === "startRun") {
          if (command.requestID !== job.request?.id || command.workflowID !== job.selection.name ||
              command.objective !== job.request?.prompt) throw new Error("Flowgraph start does not match the recorded intent")
        } else if (command.runID !== job.handle?.runID) throw new Error("Flowgraph cancellation does not match the recorded run")
      }
      dispatched = true
      result = { output: rpc.output.parse(await this.local[call.method](input)) }
    } catch (error) {
      const rejected = call.method === "startRun" && (!dispatched || (isRpcError(error) && PRE_ADMISSION_START_ERRORS.has(error.type)))
      result = {
        error: redact(error instanceof Error ? error.message : String(error)),
        rejected,
        ...(rejected && isRpcError(error) && error.type === "project_busy" ? { transient: true } : {}),
      }
    }
    this.db.answer(call, result)
  }
}
