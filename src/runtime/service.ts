import { realpath } from "node:fs/promises"
import path from "node:path"
import type { MaintenanceReport, ResetReport, TaskfeedOperation, TaskfeedSnapshot } from "../core/types.js"
import type { Logger } from "../util/logger.js"
import type { OpenCodePluginContext } from "../executors/native/bridge.js"
import { OpenCodeNativeBridge } from "../executors/native/bridge.js"
import { CapacityManager } from "../storage/capacity.js"
import { ProjectStore, projectKeyFor } from "../storage/jobs.js"
import { FileLease, FileMutex, isLockOwnerCurrent, projectLockPath } from "../storage/locks.js"
import { NodeCommandRunner } from "../util/process.js"
import { TaskfeedEngine } from "./engine.js"
import { Refusal } from "./job-controls.js"
import { ServerBackendsProvider } from "./server-backends.js"
import { PLUGIN_NAME, PLUGIN_VERSION } from "../version.js"
import { FlowgraphRpc } from "../executors/flowgraph/rpc.js"
import { FlowgraphWorker } from "../executors/flowgraph/worker.js"
import { applyTrustedAgents, trustedAgentsKey, trustedAgentsReadyKey, type AgentEditorLike } from "../executors/native/trust.js"
import { ProjectCatalog } from "./project-catalog.js"
import type { ProjectRef, ProjectInspection } from "../project-contract.js"
import type { GlobalCapacity, ProjectOverview } from "../project-contract.js"
import { projectOverview, globalCapacity as toGlobalCapacity } from "./overview.js"

export async function isCanonicalDirectory(directory: string, canonicalDirectory: string): Promise<boolean> {
  const [actual, canonical] = await Promise.all([realpath(directory), realpath(canonicalDirectory)])
  return actual === canonical
}

export interface TaskfeedServiceOptions {
  readonly ctx: OpenCodePluginContext
  readonly logger: Logger
  readonly onChange?: (snapshot: TaskfeedSnapshot) => void | Promise<void>
}

export class TaskfeedService {
  readonly engine: TaskfeedEngine
  readonly bridge: OpenCodeNativeBridge
  private readonly lease: FileLease
  private readonly store: ProjectStore
  private readonly catalog: ProjectCatalog
  private readonly capacity: CapacityManager
  private readonly logger: Logger
  private readonly onChange?: (snapshot: TaskfeedSnapshot) => void | Promise<void>
  private timer?: ReturnType<typeof setInterval>
  private initialTimer?: ReturnType<typeof setTimeout>
  private tickPromise?: Promise<void>
  private stopPromise?: Promise<void>
  private started = false
  private lastHeartbeat = 0
  private lastAttempt = 0
  private lastSnapshot = ""
  private closed = false
  private readonly canLead: boolean
  private readonly worker?: FlowgraphWorker
  private readonly disposeTrust?: () => Promise<void>
  private readonly refreshTrust?: () => Promise<void>

  static async create(options: TaskfeedServiceOptions): Promise<TaskfeedService> {
    const projectID = options.ctx.location.project.id
    const canonical = options.ctx.location.project.canonical
    const projectKey = projectKeyFor(projectID, canonical)
    const runner = new NodeCommandRunner()
    const lock = new FileMutex(await projectLockPath(projectKey, "state"), {
      staleMs: 30_000,
      waitMs: 10_000,
    })
    const kv = {
      get: (key: string) => options.ctx.storage.get(key),
      set: (key: string, value: never) => options.ctx.storage.set(key, value),
      remove: (key: string) => options.ctx.storage.remove(key),
      scan: (input: { prefix: string; after?: string; limit?: number }) => options.ctx.storage.scan(input),
    }
    const store = new ProjectStore({
      kv,
      projectKey,
      lock,
    })
    const catalog = new ProjectCatalog({
      listWorktrees: (input) => options.ctx.worktree.list(input),
      kv,
      runner,
    })
    const rawLimit = options.ctx.options.globalConcurrency
    const limit =
      typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 64 ? rawLimit : 1
    const capacity = new CapacityManager(limit)
    const leasePath = await projectLockPath(projectKey, "scheduler")
    const lease = new FileLease(leasePath, 30_000)
    const leader = {
      isLeader: () => lease.isLeader(),
      heartbeat: () => lease.heartbeat(),
    }
    const bridge = new OpenCodeNativeBridge(options.ctx, options.logger)
    const provider = new ServerBackendsProvider({
      ctx: options.ctx,
      bridge,
      runner,
      logger: options.logger,
      projectID,
      projectKey,
      canonicalDirectory: canonical,
      kv,
      capacity,
      schedulerGeneration: () => lease.token,
      schedulerOwnsLocation: () => lease.isLeader(),
    })
    const canLead = await isCanonicalDirectory(options.ctx.location.directory, canonical)
    const engine = new TaskfeedEngine({
      projectID,
      canonicalDirectory: canonical,
      projectKey,
      store,
      capacity,
      leader,
      provider,
      logger: options.logger,
      canLead,
    })
    const worker = canLead
      ? undefined
      : new FlowgraphWorker({
          kv,
          projectKey,
          directory: options.ctx.location.directory,
          client: options.ctx.rpc(FlowgraphRpc) as never,
          trust: () => bridge.trustedContext(options.ctx.location.directory),
          capacity,
          logger: options.logger,
        })
    let disposeTrust: (() => Promise<void>) | undefined
    let refreshTrust: (() => Promise<void>) | undefined
    if (!canLead) {
      const directory = path.resolve(options.ctx.location.directory)
      const findJob = async () => (await store.list()).find((job) => job.status !== "completed" &&
        job.workspace !== null && path.resolve(job.workspace.directory) === directory)
      let jobID = (await findJob())?.jobID
      let key: string | undefined
      let definitions: Record<string, unknown> | undefined
      let preparedToken: string | undefined
      const readDefinitions = async (storageKey: string) => {
        const value = await kv.get(storageKey)
        return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
      }
      const initial = jobID ? await store.get(jobID) : undefined
      if (initial?.executionContext) {
        key = trustedAgentsKey(projectKey, initial.executionContext)
        definitions = await readDefinitions(key)
      }
      const registration = await options.ctx.agent.transform((editor) => {
        if (definitions) applyTrustedAgents(editor as unknown as AgentEditorLike, definitions)
      })
      disposeTrust = () => registration.dispose()
      refreshTrust = async () => {
        const job = jobID ? await store.get(jobID) : await findJob()
        if (!job) return
        jobID = job.jobID
        const starting = job.status === "starting" && job.launch === "preparing" && !job.executionRef
        const reviewing = job.status === "awaiting_approval" && job.integrationReview?.status === "admitting" && !job.integrationReview.sessionID
        if (job.executionContext?.policyVersion !== 2 || (!starting && !reviewing) ||
            job.cancellation || !job.capacity || job.capacity.token === preparedToken ||
            !job.workspace || path.resolve(job.workspace.directory) !== directory) return
        const nextKey = trustedAgentsKey(projectKey, job.executionContext)
        const next = await readDefinitions(nextKey)
        const generation = await store.schedulerGeneration()
        if (!next || !generation || !await isLockOwnerCurrent(leasePath, generation)) return
        const live = await store.get(job.jobID)
        if (live?.revision !== job.revision || live.launch !== job.launch ||
            live.integrationReview?.requestID !== job.integrationReview?.requestID ||
            live.capacity?.token !== job.capacity.token || live.cancellation) return
        if (nextKey !== key || !definitions) {
          definitions = next
          await options.ctx.agent.reload()
          key = nextKey
        }
        await kv.set(trustedAgentsReadyKey(projectKey, job.jobID), job.capacity.token as never)
        preparedToken = job.capacity.token
      }
    }
    return new TaskfeedService({
      engine,
      bridge,
      lease,
      store,
      catalog,
      capacity,
      logger: options.logger,
      canLead,
      ...(worker === undefined ? {} : { worker }),
      ...(disposeTrust === undefined ? {} : { disposeTrust }),
      ...(refreshTrust === undefined ? {} : { refreshTrust }),
      ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
    })
  }

  private constructor(input: {
    engine: TaskfeedEngine
    bridge: OpenCodeNativeBridge
    lease: FileLease
    store: ProjectStore
    catalog: ProjectCatalog
    capacity: CapacityManager
    logger: Logger
    canLead: boolean
    worker?: FlowgraphWorker
    disposeTrust?: () => Promise<void>
    refreshTrust?: () => Promise<void>
    onChange?: (snapshot: TaskfeedSnapshot) => void | Promise<void>
  }) {
    this.engine = input.engine
    this.bridge = input.bridge
    this.lease = input.lease
    this.store = input.store
    this.catalog = input.catalog
    this.capacity = input.capacity
    this.logger = input.logger
    this.canLead = input.canLead
    this.worker = input.worker
    this.disposeTrust = input.disposeTrust
    this.refreshTrust = input.refreshTrust
    this.onChange = input.onChange
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error("Taskfeed service is stopped")
    if (this.started) return
    this.started = true
    if (!this.canLead) {
      await this.worker?.start()
      if (this.refreshTrust) {
        this.timer = setInterval(() => this.backgroundTick(), 1_000)
        this.timer.unref?.()
      }
      this.logger.info("Taskfeed loaded as a worktree observer; scheduler ownership remains in the canonical checkout")
      return
    }
    await this.attemptLeadership()
    // Keep the first scheduling pass off the plugin setup path so location
    // activation and RPC registration are never blocked by GitHub work.
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined
      this.backgroundTick()
    }, 2_000)
    this.timer = setInterval(() => this.backgroundTick(), 1_000)
    this.timer.unref?.()
    this.logger.info("Taskfeed scheduler started", {
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      leader: await this.lease.isLeader(),
    })
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return await this.stopPromise
    this.closed = true
    if (this.initialTimer) clearTimeout(this.initialTimer)
    this.initialTimer = undefined
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.stopPromise = (async () => {
      await this.tickPromise?.catch(() => undefined)
      await this.worker?.stop()
      await this.disposeTrust?.()
      const generation = this.lease.token
      await this.lease.release()
      if (generation) await this.store.clearSchedulerGeneration(generation).catch(() => undefined)
    })()
    await this.stopPromise
  }

  async snapshot(): Promise<TaskfeedSnapshot> {
    return await this.engine.snapshot()
  }

  async snapshotStrict(): Promise<TaskfeedSnapshot> {
    return await this.engine.snapshotStrict()
  }

  async inspectProject(project: ProjectRef): Promise<ProjectInspection> {
    return await this.catalog.inspect(project)
  }

  async projectOverview(): Promise<ProjectOverview> {
    return projectOverview(await this.engine.snapshotStrict())
  }

  async globalCapacity(): Promise<GlobalCapacity> {
    return toGlobalCapacity(await this.capacity.snapshot())
  }

  async setEnabled(enabled: boolean): Promise<TaskfeedSnapshot> {
    this.requireCanLead("change automation")
    await this.engine.setEnabled(enabled)
    await this.tick()
    return await this.engine.snapshot()
  }

  async setPaused(paused: boolean): Promise<TaskfeedSnapshot> {
    this.requireCanLead("pause automation")
    await this.engine.setPaused(paused)
    return await this.engine.snapshot()
  }

  async refresh(): Promise<TaskfeedSnapshot> {
    this.requireCanLead("refresh automation")
    await this.engine.refresh()
    return await this.engine.snapshot()
  }

  async requireCommandOwner(): Promise<void> {
    if (!this.canLead) throw new Refusal("Run this command from the canonical checkout.")
    if (!(await this.lease.isLeader())) throw new Refusal("The canonical scheduler does not currently own the lease.")
  }

  async refreshNow(): Promise<TaskfeedSnapshot> {
    await this.requireCommandOwner()
    await this.engine.refreshNow()
    await this.emitIfChanged()
    return await this.engine.snapshotStrict()
  }

  async requestControl(input: {
    action:
      | "dispatch"
      | "cancel"
      | "retry"
      | "recover"
      | "recover_orphan"
      | "cleanup_workspace"
      | "pause_workflow"
      | "resume_workflow"
      | "resume_job"
    requestedBy?: string
    jobID: string
    authorizeExtraAttempt?: boolean
    refreshExecutionPolicy?: boolean
  }): Promise<TaskfeedOperation> {
    this.requireCanLead(`request ${input.action}`)
    const request = await this.engine.requestControl({ ...input, requestedBy: input.requestedBy ?? "tui" })
    await this.tick()
    // The scheduler is the only writer of the outcome; a still-pending request
    // means it has not been executed yet, which is reported as such.
    const { outcome, message } = await this.engine.controlOutcome(request.id)
    return {
      outcome,
      message,
      controlID: request.id,
      snapshot: await this.engine.snapshot(),
    }
  }

  async adoptCandidate(input: { jobID: string; expectedHeadSHA: string; candidateSHA: string }): Promise<TaskfeedSnapshot> {
    this.requireCanLead("adopt a candidate")
    await this.engine.adoptCandidate(input.jobID, input.expectedHeadSHA, input.candidateSHA)
    await this.tick()
    return await this.engine.snapshot()
  }

  async deleteJob(jobID: string, authorizeAmbiguous = false): Promise<TaskfeedSnapshot> {
    this.requireCanLead("delete a job")
    await this.engine.deleteJob(jobID, authorizeAmbiguous)
    return await this.engine.snapshot()
  }

  async maintenance(): Promise<MaintenanceReport> {
    this.requireCanLead("inspect Taskfeed state")
    return await this.engine.maintenance()
  }

  async maintenanceAction(input: {
    kind: "capacity" | "index" | "control"
    id: string
    authorizeAmbiguous?: boolean
  }): Promise<TaskfeedSnapshot> {
    this.requireCanLead("clean up Taskfeed state")
    await this.engine.maintenanceAction(input)
    return await this.engine.snapshot()
  }

  async reset(dryRun: boolean): Promise<ResetReport> {
    this.requireCanLead("reset Taskfeed state")
    return await this.engine.reset(dryRun)
  }

  async reEnqueue(issueNumber: number): Promise<TaskfeedSnapshot> {
    this.requireCanLead("re-enqueue an issue")
    await this.engine.reEnqueue(issueNumber)
    await this.tick()
    return await this.engine.snapshot()
  }

  private requireCanLead(action: string): void {
    if (!this.canLead) {
      throw new Error(`Taskfeed cannot ${action} from a worktree observer; use the canonical checkout.`)
    }
  }

  private async attemptLeadership(): Promise<void> {
    if (!this.canLead || this.closed) return
    if (await this.lease.isLeader()) {
      if (this.lease.token) await this.store.setSchedulerGeneration(this.lease.token).catch(() => undefined)
      return
    }
    const acquired = await this.lease.acquire()
    if (acquired) {
      if (this.lease.token) {
        await this.store.setSchedulerGeneration(this.lease.token).catch((error) => {
          this.logger.warn("could not publish the scheduler generation for Flowgraph workers", {
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
      this.logger.info("Taskfeed acquired scheduler ownership")
      this.lastHeartbeat = Date.now()
    }
  }

  private backgroundTick(): void {
    void this.keepLeadership().then(() => this.tick()).catch((error) => {
      this.logger.warn("Taskfeed scheduler update failed", { error: error instanceof Error ? error.message : String(error) })
    })
  }

  private async keepLeadership(): Promise<void> {
    if (this.closed || !this.canLead || Date.now() - this.lastHeartbeat < 5_000) return
    this.lastHeartbeat = Date.now()
    const generation = this.lease.token
    if (generation && !(await this.lease.heartbeat())) {
      await this.store.clearSchedulerGeneration(generation).catch(() => undefined)
      this.logger.warn("Taskfeed scheduler ownership was lost")
    }
  }

  private async tick(): Promise<void> {
    if (this.closed) return
    if (this.tickPromise) return await this.tickPromise
    const work = this.canLead ? this.performTick() : this.refreshTrust?.()
    if (!work) return
    this.tickPromise = work.finally(() => {
      this.tickPromise = undefined
    })
    return await this.tickPromise
  }

  private async performTick(): Promise<void> {
    if (this.closed || !this.canLead) return
    const now = Date.now()
    if (!(await this.lease.isLeader())) {
      if (now - this.lastAttempt >= 5_000) {
        this.lastAttempt = now
        await this.attemptLeadership()
      }
      return
    }
    await this.engine.tick()
    await this.emitIfChanged()
  }

  private async emitIfChanged(): Promise<void> {
    if (!this.onChange) return
    try {
      const snapshot = await this.engine.snapshot()
      const serialized = JSON.stringify(snapshot)
      if (serialized === this.lastSnapshot) return
      this.lastSnapshot = serialized
      await this.onChange(snapshot)
    } catch (error) {
      this.logger.warn("could not emit Taskfeed snapshot", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
