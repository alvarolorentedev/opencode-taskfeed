import { z } from "zod"
import type { Logger } from "../../util/logger.js"
import type { KVPort } from "../../storage/jobs.js"
import { stableHash, uuid } from "../../util/ids.js"

export const WorkerRequestSchema = z
  .object({
    version: z.literal(1),
    id: z.string().min(1),
    method: z.enum([
      "capabilities",
      "listWorkflows",
      "startRun",
      "getRun",
      "getRunStep",
      "respondRun",
      "pauseRun",
      "resumeRun",
      "cancelRun",
    ]),
    input: z.unknown().optional(),
    directory: z.string().min(1),
    createdAt: z.number().int().nonnegative(),
  })
  .strict()

export type WorkerRequest = z.infer<typeof WorkerRequestSchema>

export const WorkerResponseSchema = z
  .object({
    version: z.literal(1),
    id: z.string().min(1),
    ok: z.boolean(),
    output: z.unknown().optional(),
    error: z.string().optional(),
    completedAt: z.number().int().nonnegative(),
  })
  .strict()

type WorkerResponse = z.infer<typeof WorkerResponseSchema>
type Method = WorkerRequest["method"]

const METHODS: readonly Method[] = [
  "capabilities",
  "listWorkflows",
  "startRun",
  "getRun",
  "getRunStep",
  "respondRun",
  "pauseRun",
  "resumeRun",
  "cancelRun",
]

function workerKey(projectKey: string, directory: string): string {
  return stableHash(`${projectKey}\0${directory}`, 40)
}

export function workerReadyKey(projectKey: string, directory: string): string {
  return `flowgraph-worker/${projectKey}/ready/${workerKey(projectKey, directory)}`
}

export function workerRequestPrefix(projectKey: string, directory: string): string {
  return `flowgraph-worker/${projectKey}/requests/${workerKey(projectKey, directory)}/`
}

export function workerResponseKey(projectKey: string, directory: string, id: string): string {
  return `flowgraph-worker/${projectKey}/responses/${workerKey(projectKey, directory)}/${id}`
}

/**
 * A non-canonical Taskfeed instance proxies Flowgraph RPC for its own location.
 * Server plugins cannot pass another location to ctx.rpc, so this storage-backed
 * worker is the supported way to invoke the location-scoped Flowgraph plugin.
 */
type LocalClient = Readonly<Record<string, ((input?: unknown) => Promise<unknown>) | undefined>>

export class FlowgraphWorker {
  private readonly client: LocalClient
  private timer?: ReturnType<typeof setInterval>
  private running = false
  private lastReadyAt = 0

  constructor(
    private readonly options: {
      readonly kv: KVPort
      readonly projectKey: string
      readonly directory: string
      readonly client: LocalClient
      readonly logger: Logger
      readonly now?: () => number
    },
  ) {
    this.client = options.client
  }

  async start(): Promise<void> {
    await this.heartbeat()
    this.timer = setInterval(() => void this.tick(), 250)
    this.timer.unref?.()
    await this.tick()
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.options.kv.remove(workerReadyKey(this.options.projectKey, this.options.directory)).catch(() => undefined)
  }

  private async heartbeat(): Promise<void> {
    if (Date.now() - this.lastReadyAt < 2_000) return
    this.lastReadyAt = Date.now()
    await this.options.kv
      .set(workerReadyKey(this.options.projectKey, this.options.directory), {
        directory: this.options.directory,
        pid: process.pid,
        at: this.lastReadyAt,
      } as never)
      .catch(() => undefined)
  }

  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      await this.heartbeat()
      const prefix = workerRequestPrefix(this.options.projectKey, this.options.directory)
      let after: string | undefined
      for (;;) {
        const page = await this.options.kv.scan({ prefix, ...(after === undefined ? {} : { after }), limit: 20 })
        for (const entry of page.entries) {
          const parsed = WorkerRequestSchema.safeParse(entry.value)
          await this.options.kv.remove(entry.key).catch(() => undefined)
          if (!parsed.success) continue
          const request = parsed.data
          if (request.directory !== this.options.directory) continue
          if (!METHODS.includes(request.method)) continue
          const response = await this.execute(request)
          await this.options.kv.set(
            workerResponseKey(this.options.projectKey, this.options.directory, request.id),
            response as never,
          )
        }
        if (page.next === undefined) break
        after = page.next
      }
    } catch (error) {
      this.options.logger.warn("Flowgraph location worker failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.running = false
    }
  }

  private async execute(request: WorkerRequest): Promise<WorkerResponse> {
    try {
      const method = this.client[request.method]
      if (typeof method !== "function") throw new Error(`Flowgraph RPC method unavailable: ${request.method}`)
      const output = await method(request.input)
      return {
        version: 1,
        id: request.id,
        ok: true,
        output,
        completedAt: Date.now(),
      }
    } catch (error) {
      return {
        version: 1,
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        completedAt: Date.now(),
      }
    }
  }
}

/**
 * Routes canonical validation calls to the canonical Flowgraph instance and
 * execution calls to a worker loaded at the requested worktree location.
 */
export class WorkerFlowgraphClient {
  private readonly kv: KVPort
  private readonly projectKey: string
  private readonly canonicalDirectory: string
  private readonly localClient: LocalClient
  private readonly logger: Logger
  private readonly timeoutMs: number
  private readonly readyTimeoutMs: number

  constructor(options: {
    kv: KVPort
    projectKey: string
    canonicalDirectory: string
    localClient: LocalClient
    logger: Logger
    timeoutMs?: number
    readyTimeoutMs?: number
  }) {
    this.kv = options.kv
    this.projectKey = options.projectKey
    this.canonicalDirectory = options.canonicalDirectory
    this.localClient = options.localClient
    this.logger = options.logger
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.readyTimeoutMs = options.readyTimeoutMs ?? 20_000
  }

  private async call(method: Method, input: unknown, directory?: string): Promise<unknown> {
    if (!directory || directory === this.canonicalDirectory) {
      const local = this.localClient[method]
      if (typeof local !== "function") throw new Error(`Flowgraph RPC method unavailable: ${method}`)
      return await local(input)
    }
    const readyKey = workerReadyKey(this.projectKey, directory)
    const deadline = Date.now() + this.readyTimeoutMs
    for (;;) {
      const ready = await this.kv.get(readyKey)
      if (ready !== undefined) {
        const at =
          ready !== null && typeof ready === "object" && "at" in ready && typeof ready.at === "number" ? ready.at : 0
        if (Date.now() - at < 30_000) break
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `No Taskfeed Flowgraph worker is active at ${directory}. Configure Taskfeed and Flowgraph globally or commit their plugin config so the worktree location can load them.`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const id = `fgrpc_${uuid()}`
    const request: WorkerRequest = {
      version: 1,
      id,
      method,
      ...(input === undefined ? {} : { input }),
      directory,
      createdAt: Date.now(),
    }
    await this.kv.set(`${workerRequestPrefix(this.projectKey, directory)}${id}`, request as never)
    const responseKey = workerResponseKey(this.projectKey, directory, id)
    const responseDeadline = Date.now() + this.timeoutMs
    try {
      for (;;) {
        const value = await this.kv.get(responseKey)
        if (value !== undefined) {
          const response = WorkerResponseSchema.safeParse(value)
          if (!response.success) throw new Error("Flowgraph worker returned an invalid response")
          if (!response.data.ok) throw new Error(response.data.error ?? `Flowgraph ${method} failed`)
          return response.data.output
        }
        if (Date.now() >= responseDeadline) throw new Error(`Flowgraph ${method} timed out in the worktree worker`)
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    } finally {
      await this.kv.remove(responseKey).catch(() => undefined)
    }
  }

  async capabilities(input?: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("capabilities", input, options?.location?.directory)
  }
  async listWorkflows(input?: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("listWorkflows", input, options?.location?.directory)
  }
  async startRun(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("startRun", input, options?.location?.directory)
  }
  async getRun(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("getRun", input, options?.location?.directory)
  }
  async getRunStep(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("getRunStep", input, options?.location?.directory)
  }
  async respondRun(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("respondRun", input, options?.location?.directory)
  }
  async pauseRun(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("pauseRun", input, options?.location?.directory)
  }
  async resumeRun(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("resumeRun", input, options?.location?.directory)
  }
  async cancelRun(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("cancelRun", input, options?.location?.directory)
  }
}
