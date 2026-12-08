import { isRpcError } from "@opencode/client/promise"
import path from "node:path"
import { z } from "zod"
import type { Logger } from "../../util/logger.js"
import { schedulerGenerationKey, type KVPort } from "../../storage/jobs.js"
import { FileMutex, isLockOwnerCurrent, projectLockPath, taskfeedRoot } from "../../storage/locks.js"
import { stableHash, uuid } from "../../util/ids.js"
import type { TrustedContextSnapshot } from "../native/bridge.js"
import { PreAdmissionError, type CapacityPort } from "../../core/ports.js"
import { contextDigests, policyDifferences, trustedAgentsReadyKey } from "../native/trust.js"
import { PRE_ADMISSION_START_ERRORS } from "./executor.js"
import { StoredJobReader } from "../../storage/job-record.js"

const TrustSnapshot = z
  .object({
    agents: z.record(z.string(), z.string()),
    plugins: z.record(z.string(), z.string()),
    configHash: z.string(),
  })
  .strict()

export const WorkerRequestSchema = z
  .object({
    version: z.literal(1),
    id: z.string().min(1),
    method: z.enum([
      "capabilities",
      "listWorkflows",
      "listRuns",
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
    expiresAt: z.number().int().nonnegative(),
    generation: z.string().min(1),
    trust: TrustSnapshot.optional(),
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
    errorCode: z
      .enum(["expired", "cancelled", "obsolete_generation", "untrusted_context", "claim_lost", "job_mismatch", "capacity_missing", "failed"])
      .optional(),
    admission: z.enum(["rejected", "uncertain", "admitted"]).optional(),
    providerNotFound: z.literal(true).optional(),
    completedAt: z.number().int().nonnegative(),
  })
  .strict()

type WorkerResponse = z.infer<typeof WorkerResponseSchema>
type Method = WorkerRequest["method"]

const METHODS: readonly Method[] = [
  "capabilities",
  "listWorkflows",
  "listRuns",
  "startRun",
  "getRun",
  "getRunStep",
  "respondRun",
  "pauseRun",
  "resumeRun",
  "cancelRun",
]

const SIDE_EFFECTS = new Set<Method>(["startRun", "respondRun", "pauseRun", "resumeRun", "cancelRun"])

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

export function workerCancelKey(projectKey: string, directory: string, id: string): string {
  return `flowgraph-worker/${projectKey}/cancelled/${workerKey(projectKey, directory)}/${id}`
}

export function workerAdmissionKey(projectKey: string, directory: string, id: string): string {
  return `flowgraph-worker/${projectKey}/admitted/${workerKey(projectKey, directory)}/${id}`
}

function requestFingerprint(request: WorkerRequest): string {
  return stableHash(JSON.stringify({ method: request.method, input: request.input, directory: request.directory }), 64)
}

function requestIdentity(input: unknown): RegExpExecArray | null {
  const requestID = input && typeof input === "object" && "requestID" in input ? input.requestID : undefined
  return typeof requestID === "string" ? /^tf:([^:]+):(\d+)(?::|$)/u.exec(requestID) : null
}

function sameTrust(expected: TrustedContextSnapshot, actual: TrustedContextSnapshot): boolean {
  const differences = policyDifferences(expected, actual)
  return !differences.config && differences.agents.length === 0 && differences.plugins.length === 0
}

/**
 * A non-canonical Taskfeed instance proxies Flowgraph RPC for its own location.
 * Server plugins cannot pass another location to ctx.rpc, so this storage-backed
 * worker is the supported way to invoke the location-scoped Flowgraph plugin.
 * Requests carry an expiry, scheduler generation and trusted-context snapshot.
 * A local file lease claims one request per worker; a crash leaves the request
 * in place and the next worker retries it. Flowgraph's deterministic requestID
 * remains the final idempotency boundary for side effects.
 */
type LocalClient = Readonly<Record<string, ((input?: unknown) => Promise<unknown>) | undefined>>

export class FlowgraphWorker {
  private readonly client: LocalClient
  private timer?: ReturnType<typeof setInterval>
  private running = false
  private lastReadyAt = 0
  private claimRoot?: string

  constructor(
    private readonly options: {
      readonly kv: KVPort
      readonly projectKey: string
      readonly directory: string
      readonly client: LocalClient
      readonly logger: Logger
      readonly trust?: () => Promise<TrustedContextSnapshot>
      readonly capacity?: CapacityPort
      readonly schedulerLease?: (generation: string) => Promise<boolean>
      readonly claimRoot?: string
      readonly now?: () => number
    },
  ) {
    this.client = options.client
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  async start(): Promise<void> {
    this.claimRoot = this.options.claimRoot ?? (await taskfeedRoot())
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
          await this.process(entry.key, entry.value)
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

  private async process(key: string, value: unknown): Promise<void> {
    const parsed = WorkerRequestSchema.safeParse(value)
    if (!parsed.success) {
      await this.options.kv.remove(key).catch(() => undefined)
      return
    }
    const request = parsed.data
    if (request.directory !== this.options.directory || !METHODS.includes(request.method)) {
      await this.options.kv.remove(key).catch(() => undefined)
      return
    }
    const responseKey = workerResponseKey(this.options.projectKey, this.options.directory, request.id)
    if ((await this.options.kv.get(responseKey)) !== undefined) {
      await this.options.kv.remove(key).catch(() => undefined)
      return
    }
    const claim = await this.claim(request.id)
    if (!claim) return
    let heartbeat: ReturnType<typeof setInterval> | undefined
    try {
      const current = WorkerRequestSchema.safeParse(await this.options.kv.get(key))
      if (!current.success) return
      const claimed = current.data
      const admissionKey = workerAdmissionKey(this.options.projectKey, this.options.directory, claimed.id)
      const admissionValue = await this.options.kv.get(admissionKey)
      const admitted = admissionValue !== undefined
      if (admitted) {
        const record = admissionValue as { fingerprint?: unknown }
        if (record?.fingerprint !== requestFingerprint(claimed)) {
          await this.respond(key, claimed, this.failure(claimed, "job_mismatch", "Flowgraph request ID was reused for a different operation", "uncertain"))
          return
        }
      }
      const rejected = await this.preconditions(key, claimed, claim)
      if (rejected) {
        await this.respond(key, claimed, SIDE_EFFECTS.has(claimed.method)
          ? { ...rejected, admission: admitted ? "uncertain" : "rejected" }
          : rejected)
        return
      }
      const jobID = requestIdentity(claimed.input)?.[1]
      const job = jobID ? StoredJobReader.safeParse(await this.options.kv.get(`${this.options.projectKey}/jobs/${jobID}`)) : undefined
      if (SIDE_EFFECTS.has(claimed.method) && claimed.method !== "cancelRun" &&
          (!job?.success || job.data.executionContext?.policyVersion !== 2)) {
        if (!claimed.trust || !this.options.trust) {
          await this.respond(key, claimed, this.failure(claimed, "untrusted_context", "Flowgraph side effects require a trusted context snapshot", admitted ? "uncertain" : "rejected"))
          return
        }
        const currentTrust = await this.options.trust().catch(() => undefined)
        if (!currentTrust || !sameTrust(claimed.trust, currentTrust)) {
          await this.respond(key, claimed, this.failure(claimed, "untrusted_context", "Worktree agent or plugin definitions no longer match the job's authorized snapshot", admitted ? "uncertain" : "rejected"))
          return
        }
      }
      if (!admitted && SIDE_EFFECTS.has(claimed.method)) {
        await this.options.kv.set(admissionKey, {
          id: claimed.id,
          at: this.now(),
          generation: claimed.generation,
          fingerprint: requestFingerprint(claimed),
        } as never)
      }
      const beforeEffect = await this.preconditions(key, claimed, claim)
      if (beforeEffect) {
        await this.respond(key, claimed, SIDE_EFFECTS.has(claimed.method)
          ? { ...beforeEffect, admission: admitted ? "uncertain" : "rejected" }
          : beforeEffect)
        return
      }
      heartbeat = setInterval(() => void claim.heartbeat(), 5_000)
      heartbeat.unref?.()
      const response = await this.execute(claimed)
      await this.respond(key, claimed, response)
    } finally {
      if (heartbeat) clearInterval(heartbeat)
      await claim.release().catch(() => undefined)
    }
  }

  private async preconditions(
    key: string,
    request: WorkerRequest,
    claim: Awaited<ReturnType<FlowgraphWorker["claim"]>>,
  ): Promise<WorkerResponse | undefined> {
    const current = WorkerRequestSchema.safeParse(await this.options.kv.get(key))
    if (!current.success || current.data.id !== request.id || requestFingerprint(current.data) !== requestFingerprint(request)) {
      return this.failure(request, "job_mismatch", "Flowgraph request disappeared or changed before admission")
    }
    const latest = current.data
    if (this.now() > latest.expiresAt) return this.failure(request, "expired", "Flowgraph worker request expired")
    if ((await this.options.kv.get(workerCancelKey(this.options.projectKey, this.options.directory, request.id))) !== undefined) {
      return this.failure(request, "cancelled", "Flowgraph worker request was cancelled")
    }
    if (!(await claim?.isHeld())) return this.failure(request, "claim_lost", "Flowgraph worker claim was lost before admission")
    const generation = await this.options.kv.get(schedulerGenerationKey(this.options.projectKey))
    if (generation !== request.generation) {
      return this.failure(request, "obsolete_generation", "Flowgraph request belongs to an obsolete scheduler generation")
    }
    const leaseValid = this.options.schedulerLease
      ? await this.options.schedulerLease(request.generation)
      : await isLockOwnerCurrent(await projectLockPath(this.options.projectKey, "scheduler"), request.generation)
    if (!leaseValid) {
      return this.failure(request, "obsolete_generation", "The Taskfeed scheduler lease is no longer valid")
    }
    if (!SIDE_EFFECTS.has(request.method)) return undefined
    const input = request.input !== null && typeof request.input === "object" ? (request.input as Record<string, unknown>) : {}
    const requestID = typeof input.requestID === "string" ? input.requestID : ""
    const match = requestIdentity(request.input)
    if (!match) return this.failure(request, "job_mismatch", "Flowgraph side effect has no Taskfeed job identity")
    const jobID = match[1]!
    const attempt = Number(match[2])
    const stored = await this.options.kv.get(`${this.options.projectKey}/jobs/${jobID}`)
    const job = StoredJobReader.safeParse(stored)
    if (!job.success || job.data.workspace?.directory !== request.directory) {
      return this.failure(request, "job_mismatch", "Flowgraph request does not match the admitted job and worktree")
    }
    if (request.method !== "cancelRun" && job.data.executionContext &&
        (!request.trust || !latest.trust || !sameTrust(request.trust, latest.trust) ||
         !sameTrust(job.data.executionContext, request.trust))) {
      return this.failure(request, "untrusted_context", "Flowgraph request does not match the authorized execution context")
    }
    if (request.method === "startRun" && job.data.executionContext?.policyVersion === 2 &&
        !(requestID.includes(":decision:")) &&
        (!job.data.capacity || await this.options.kv.get(trustedAgentsReadyKey(this.options.projectKey, jobID)) !== job.data.capacity.token)) {
      return this.failure(request, "untrusted_context", "The canonical agent view is not installed for this admission")
    }
    if (request.method === "startRun" && job.data.executionContext &&
        (job.data.execution.type !== "workflow" || input.workflowID !== job.data.execution.name)) {
      return this.failure(request, "job_mismatch", "Flowgraph request does not match the authorized workflow")
    }
    if (attempt > 0 && (job.data.launchAttempt ?? job.data.attempts) !== attempt) {
      return this.failure(request, "job_mismatch", "Flowgraph request belongs to a different execution attempt")
    }
    if (request.method !== "startRun" && input.runID !== job.data.executionRef?.runID) {
      return this.failure(request, "job_mismatch", "Flowgraph request does not match the recorded run")
    }
    if (request.method === "startRun" && requestID.includes(":decision:")) {
      const admission = job.data.pendingDecision?.admission
      if (
        !admission ||
        admission.kind !== "workflow_rework" ||
        admission.requestID !== requestID ||
        job.data.pendingDecision?.kind !== "changes_requested" ||
        job.data.gate?.kind !== "native_review" ||
        job.data.gate.status !== "changes_requested" ||
        job.data.execution.type !== "workflow" ||
        input.workflowID !== job.data.execution.name ||
        typeof input.objective !== "string" ||
        input.objective !== admission.objective
      ) {
        return this.failure(request, "job_mismatch", "Flowgraph rework start does not match the admitted final review decision")
      }
    }
    if (request.method === "startRun" && !["starting", "running"].includes(job.data.status)) {
      return this.failure(request, "job_mismatch", "Flowgraph start is not admissible for the current job state")
    }
    const capacity = job.data.capacity
    if (!capacity) {
      if (request.method === "cancelRun") return undefined
      return this.failure(request, "capacity_missing", "Flowgraph side effect has no reserved execution capacity")
    }
    if (!this.options.capacity) {
      return this.failure(request, "capacity_missing", "Flowgraph worker has no capacity verifier")
    }
    if (!(await this.options.capacity.heartbeat({
      projectKey: this.options.projectKey,
      jobID,
      token: capacity.token,
      generation: capacity.generation,
    }))) {
      return this.failure(request, "capacity_missing", "Flowgraph execution capacity reservation is no longer owned")
    }
    return undefined
  }

  private async claim(id: string) {
    if (!this.claimRoot) return undefined
    const mutex = new FileMutex(
      path.join(this.claimRoot, "flowgraph-worker", workerKey(this.options.projectKey, this.options.directory), `${stableHash(id, 40)}.lock`),
      { staleMs: 30_000, waitMs: 0 },
    )
    return await mutex.tryAcquire()
  }

  private failure(
    request: WorkerRequest,
    errorCode: NonNullable<WorkerResponse["errorCode"]>,
    error: string,
    admission?: WorkerResponse["admission"],
  ): WorkerResponse {
    return { version: 1, id: request.id, ok: false, error, errorCode, ...(admission ? { admission } : {}), completedAt: this.now() }
  }

  private async respond(key: string, request: WorkerRequest, response: WorkerResponse): Promise<void> {
    try {
      await this.options.kv.set(
        workerResponseKey(this.options.projectKey, this.options.directory, request.id),
        response as never,
      )
      await this.options.kv.remove(key).catch(() => undefined)
    } catch (error) {
      this.options.logger.warn("Flowgraph worker could not publish its response; the request will be retried", {
        requestID: request.id,
        error: error instanceof Error ? error.message : String(error),
      })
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
        ...(SIDE_EFFECTS.has(request.method) ? { admission: "admitted" as const } : {}),
        completedAt: this.now(),
      }
    } catch (error) {
      return {
        version: 1,
        id: request.id,
        ok: false,
        error: error instanceof Error || isRpcError(error) ? error.message : String(error),
        ...(isRpcError(error) && error.type === "not_found" ? { providerNotFound: true as const } : {}),
        errorCode: "failed",
        ...(SIDE_EFFECTS.has(request.method) ? { admission: request.method === "startRun" &&
          isRpcError(error) && PRE_ADMISSION_START_ERRORS.has(error.type) ? "rejected" as const : "uncertain" as const } : {}),
        completedAt: this.now(),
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
  private readonly generation: () => string | undefined
  private readonly trust?: () => Promise<TrustedContextSnapshot>
  private readonly now: () => number

  constructor(options: {
    kv: KVPort
    projectKey: string
    canonicalDirectory: string
    localClient: LocalClient
    logger: Logger
    generation: () => string | undefined
    trust?: () => Promise<TrustedContextSnapshot>
    timeoutMs?: number
    readyTimeoutMs?: number
    now?: () => number
  }) {
    this.kv = options.kv
    this.projectKey = options.projectKey
    this.canonicalDirectory = options.canonicalDirectory
    this.localClient = options.localClient
    this.logger = options.logger
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.readyTimeoutMs = options.readyTimeoutMs ?? 20_000
    this.generation = options.generation
    this.trust = options.trust
    this.now = options.now ?? Date.now
  }

  private async call(method: Method, input: unknown, directory?: string): Promise<unknown> {
    if (!directory || directory === this.canonicalDirectory) {
      const local = this.localClient[method]
      if (typeof local !== "function") throw new Error(`Flowgraph RPC method unavailable: ${method}`)
      return await local(input)
    }
    const readyKey = workerReadyKey(this.projectKey, directory)
    const deadline = this.now() + this.readyTimeoutMs
    for (;;) {
      const ready = await this.kv.get(readyKey)
      if (ready !== undefined) {
        const at =
          ready !== null && typeof ready === "object" && "at" in ready && typeof ready.at === "number" ? ready.at : 0
        if (this.now() - at < 30_000) break
      }
      if (this.now() >= deadline) {
        throw new PreAdmissionError(
          `No Taskfeed Flowgraph worker is active at ${directory}. Install the configured plugins at that OpenCode location.`, { transient: true },
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const id = `fgrpc_${uuid()}`
    const generation = this.generation()
    if (!generation) throw new PreAdmissionError("Taskfeed scheduler generation is unavailable", { transient: true })
    let trust: WorkerRequest["trust"]
    if (SIDE_EFFECTS.has(method) && method !== "cancelRun") {
      const jobID = requestIdentity(input)?.[1]
      const job = jobID ? StoredJobReader.safeParse(await this.kv.get(`${this.projectKey}/jobs/${jobID}`)) : undefined
      const snapshot = (job?.success ? job.data.executionContext : undefined) ?? await this.trust?.()
      if (!snapshot) throw new PreAdmissionError("Taskfeed has no authorized context for the Flowgraph worker")
      trust = contextDigests(snapshot)
    }
    const request: WorkerRequest = {
      version: 1,
      id,
      method,
      ...(input === undefined ? {} : { input }),
      directory,
      createdAt: this.now(),
      expiresAt: this.now() + this.timeoutMs,
      generation,
      ...(trust === undefined ? {} : { trust }),
    }
    const requestKey = `${workerRequestPrefix(this.projectKey, directory)}${id}`
    await this.kv.set(requestKey, request as never)
    const responseKey = workerResponseKey(this.projectKey, directory, id)
    const responseDeadline = this.now() + this.timeoutMs
    try {
      for (;;) {
        const value = await this.kv.get(responseKey)
        if (value !== undefined) {
          const response = WorkerResponseSchema.safeParse(value)
          if (!response.success) throw new Error("Flowgraph worker returned an invalid response")
          if (!response.data.ok) {
            const message = response.data.error ?? `Flowgraph ${method} failed`
            if (response.data.admission === "rejected") throw new PreAdmissionError(message, { transient: response.data.errorCode === "expired" || response.data.errorCode === "claim_lost" })
            throw Object.assign(new Error(message), { code: response.data.providerNotFound ? "not_found" : response.data.errorCode })
          }
          return response.data.output
        }
        if (this.now() >= responseDeadline) {
          await this.cancel(directory, id)
          throw new Error(`Flowgraph ${method} timed out in the worktree worker`)
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    } catch (error) {
      throw error
    } finally {
      await this.kv.remove(responseKey).catch(() => undefined)
    }
  }

  private async cancel(directory: string, id: string): Promise<void> {
    await this.kv
      .set(workerCancelKey(this.projectKey, directory, id), {
        id,
        at: this.now(),
        expiresAt: this.now() + this.timeoutMs,
      } as never)
      .catch(() => undefined)
    await this.kv.remove(`${workerRequestPrefix(this.projectKey, directory)}${id}`).catch(() => undefined)
  }

  async capabilities(input?: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("capabilities", input, options?.location?.directory)
  }
  async listWorkflows(input?: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("listWorkflows", input, options?.location?.directory)
  }
  async listRuns(input: unknown, options?: { location?: { directory?: string } }): Promise<unknown> {
    return await this.call("listRuns", input, options?.location?.directory)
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
