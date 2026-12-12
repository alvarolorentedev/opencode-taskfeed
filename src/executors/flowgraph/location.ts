import { realpathSync } from "node:fs"
import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"
import { isRpcError } from "@opencode/client/promise"
import type { Job } from "../../core/job.js"
import { PreAdmissionError } from "../../core/ports.js"
import { redact } from "../../util/redact.js"
import { WorkerCall, type ProjectDatabase, type WorkerResult } from "../../storage/database.js"
import { contextDigests, sameExecutionContext, sameExecutionPolicy } from "../native/trust.js"
import type { OpenCodeNativeBridge } from "../native/bridge.js"
import { FlowgraphRpc } from "./rpc.js"
import { PRE_ADMISSION_START_ERRORS, type FlowgraphClient } from "./executor.js"

type Method = WorkerCall["method"]
type Local = Record<Method, (input: unknown) => Promise<unknown>>
const mutations = new Set(["startRun", "cancelRun"])

export class FlowgraphLocation {
  private timer?: ReturnType<typeof setInterval>
  private running?: Promise<void>
  private readonly scope = new AsyncLocalStorage<Job>()

  constructor(private readonly db: ProjectDatabase, private readonly directory: string,
    private readonly local: Local, private readonly bridge: OpenCodeNativeBridge) {}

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
    if (directory === this.directory) {
      if (mutations.has(method)) throw new PreAdmissionError("Flowgraph execution must use the assigned worktree")
      return await this.local[method](input)
    }
    const job = mutations.has(method) ? this.scope.getStore() : undefined
    if (mutations.has(method) && !job) throw new PreAdmissionError("Missing Flowgraph execution claim")
    await this.bridge.ensureLocation(directory)
    const call = WorkerCall.parse({
      id: randomUUID(), project: this.db.project, owner: this.db.owner, directory: realpathSync(directory),
      expires: Date.now() + 15_000, method, input, job: job?.id, revision: job?.revision,
    })
    this.db.enqueue(call)
    while (Date.now() < call.expires) {
      const result = this.db.response(call.id)
      if (result) {
        if ("output" in result) return result.output
        if (result.rejected) throw new PreAdmissionError(result.error)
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
    const call = this.db.claim(realpathSync(this.directory))
    if (!call) return
    let dispatched = false
    let result: WorkerResult
    try {
      const job = this.db.verifyWorker(call)
      const rpc = FlowgraphRpc.methods[call.method]
      const input = rpc.input.parse(call.input)
      if (mutations.has(call.method)) {
        if (!job) throw new Error("Flowgraph action has no execution claim")
        const command = input as { requestID?: string; runID?: string; workflowID?: string; objective?: string }
        if (call.method === "startRun") {
          if (!job.policy || command.requestID !== job.request?.id || command.workflowID !== job.selection.name ||
              command.objective !== job.request?.prompt) throw new Error("Flowgraph start does not match the recorded intent")
          const context = contextDigests(await this.bridge.trustedContext(this.directory))
          if (!sameExecutionPolicy(context, job.policy)) throw new Error("OpenCode policy changed before Flowgraph admission")
          const workflows = await this.local.listWorkflows(undefined) as { workflows: { id: string; hash?: string; valid: boolean }[] }
          const definition = workflows.workflows.find((workflow) => workflow.id === job.selection.name && workflow.valid)
          if (!definition || !sameExecutionContext({ ...context, workflowHash: definition.hash }, job.policy)) {
            throw new Error("Flowgraph workflow changed before admission")
          }
        } else if (command.runID !== job.handle?.runID) throw new Error("Flowgraph cancellation does not match the recorded run")
      }
      this.db.verifyWorker(call)
      dispatched = true
      result = { output: rpc.output.parse(await this.local[call.method](input)) }
    } catch (error) {
      result = {
        error: redact(error instanceof Error ? error.message : String(error)),
        rejected: call.method === "startRun" && (!dispatched || (isRpcError(error) && PRE_ADMISSION_START_ERRORS.has(error.type))),
      }
    }
    this.db.answer(call, result)
  }
}
