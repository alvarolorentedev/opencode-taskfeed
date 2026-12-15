import { realpath } from "node:fs/promises"
import { applyJobEvent, executionSelection, type Job, JobId, Sha } from "../core/job.js"
import { ORPHAN_ATTESTATION_WARNING, canRecoverOrphan, retireOrphan } from "../core/controls.js"
import type { OrphanAssessment } from "../core/ports.js"
import { ActionError, Scheduler, type SchedulePolicy } from "../core/scheduler.js"
import { TaskfeedSnapshotSchema, type MaintenanceReport, type OrphanAssessmentView, type TaskfeedOperation, type TaskfeedSnapshot } from "../ui/contracts.js"
import { loadConfig, type ConfigState } from "../config/load.js"
import type { NativeBridge } from "../executors/native/bridge.js"
import { NativeExecutor } from "../executors/native/executor.js"
import {
  AdapterNativeExecutor,
  HarnessExecutor,
  isNativeHarnessAdapter,
  type NativeAgentExecutor,
  type NativeHarnessAdapter,
  type NativeHarnessSource,
} from "../executors/native/harness.js"
import { portableFlowgraphWorkflowFactory, type PortableFlowgraphOptions } from "../executors/flowgraph/portable.js"
import { Provider, type ExecutionHost } from "../executors/provider.js"
import type { ProjectRef } from "../project-contract.js"
import { ProjectDatabase } from "../storage/database.js"
import { uuid } from "../util/ids.js"
import type { Logger } from "../util/logger.js"
import { ExecaCommandRunner, type CommandRunner } from "../util/process.js"
import { redact } from "../util/redact.js"
import { PLUGIN_ID, PLUGIN_VERSION } from "../version.js"
import { GitWorktreeApi } from "../workspaces/git.js"
import {
  createWorkspaceLifecycle,
  type WorkspaceLifecycleFactory,
} from "../workspaces/lifecycle.js"
import type { NativeWorktreeApi } from "../workspaces/native.js"
import { globalCapacity, projectOverview } from "./overview.js"
import { hostExecutionIdentity, type TaskfeedHostContext } from "./host.js"
import { ProjectCatalog } from "./project-catalog.js"
import { legacyProjectKeyCandidates, resolveProjectIdentity, type ProjectIdentity } from "./project-identity.js"
import { projectJob } from "./projection.js"
import { serverBackends, type TaskfeedBackends, type TaskfeedBackendsFactory } from "./server-backends.js"
import { unavailableWorkflow, type WorkflowProvider, type WorkflowProviderFactory } from "./workflow.js"

export async function isCanonicalDirectory(directory: string, canonical: string) {
  return await realpath(directory) === await realpath(canonical)
}

export interface TaskfeedServiceOptions {
  readonly host: TaskfeedHostContext
  /** Host native agent bridge or direct shared adapter. Optional when harness is supplied. */
  readonly agent?: NativeBridge | NativeHarnessAdapter
  /** Optional legacy bridge for OpenCode workflow session inspection/events. */
  readonly sessions?: NativeBridge
  /** Optional direct native executor or host adapter/factory overriding the OpenCode bridge path. */
  readonly harness?: NativeAgentExecutor | NativeHarnessSource
  /** Optional workflow-capable host adapter for the portable FlowGraph runtime. */
  readonly workflowHarness?: PortableFlowgraphOptions["harness"]
  readonly logger: Logger
  readonly runner?: CommandRunner
  readonly worktree?: NativeWorktreeApi
  readonly workspace?: WorkspaceLifecycleFactory
  readonly workflow?: WorkflowProviderFactory
  readonly backends?: TaskfeedBackendsFactory
  readonly configLoader?: (input: { canonicalDirectory: string; runner: CommandRunner }) => Promise<ConfigState>
  readonly onChange?: (snapshot: TaskfeedSnapshot) => void | Promise<void>
}

const unavailable = async (): Promise<never> => { throw new ActionError("Taskfeed configuration is unavailable") }
const disabledBackend = {
  source: { observe: unavailable, authorize: unavailable, authorizeStart: unavailable, requirements: unavailable },
  workspace: { prepare: unavailable, candidate: unavailable },
  delivery: { publish: unavailable, feedback: unavailable, authorizeFeedback: unavailable,
    completion: unavailable, authorizeCompletion: unavailable, merge: unavailable,
    openReviewWindow: unavailable, notifyReview: unavailable, findReviewNotice: unavailable },
}

export class TaskfeedService {
  readonly bridge?: NativeBridge
  private readonly adapter?: NativeHarnessAdapter
  private readonly db: ProjectDatabase
  private readonly catalog: ProjectCatalog
  private readonly workflow: WorkflowProvider
  private readonly native: NativeAgentExecutor
  private readonly flowgraph: WorkflowProvider["executor"]
  private readonly canonical: string
  private readonly directory: string
  private readonly id: string
  private readonly host: ExecutionHost
  private readonly runner: CommandRunner
  private readonly worktree: NativeWorktreeApi
  private readonly workspaceFactory: WorkspaceLifecycleFactory
  private readonly backendsFactory: TaskfeedBackendsFactory
  private readonly configLoader: (input: { canonicalDirectory: string; runner: CommandRunner }) => Promise<ConfigState>
  private config?: ConfigState
  private configHash?: string
  private backend?: TaskfeedBackends
  private scheduler?: Scheduler
  private timer?: ReturnType<typeof setInterval>
  private running?: Promise<void>
  private pending = false
  private refreshPending = false
  private latest = ""
  private stopping = false
  private nextConfig = 0

  static async create(options: TaskfeedServiceOptions) {
    const runner = options.runner ?? new ExecaCommandRunner()
    const { host } = options
    const identity = await resolveProjectIdentity({ directory: host.location.directory, runner })
    const ownerLocation = await isCanonicalDirectory(host.location.directory, identity.canonical)
    const legacyKeys = await legacyProjectKeyCandidates({
      id: host.location.project.id,
      paths: [host.location.project.canonical, host.location.directory, identity.canonical],
      identity,
      runner,
    })
    return new TaskfeedService(options, identity, legacyKeys, ownerLocation, runner)
  }

  private constructor(
    private readonly options: TaskfeedServiceOptions,
    identity: ProjectIdentity,
    legacyKeys: readonly string[],
    private readonly ownerLocation: boolean,
    runner: CommandRunner,
  ) {
    const { host, agent, logger } = options
    this.runner = runner
    this.canonical = identity.canonical
    this.directory = host.location.directory
    this.id = host.location.project.id
    this.host = hostExecutionIdentity(host)
    const cap = host.globalConcurrency
    const limit = typeof cap === "number" && Number.isInteger(cap) && cap >= 1 && cap <= 64 ? cap : 1
    this.db = new ProjectDatabase(identity.key, limit, undefined, { checkout: this.canonical, legacyKeys })
    this.catalog = new ProjectCatalog({ runner: this.runner, globalLimit: limit })
    this.adapter = agent !== undefined && isNativeHarnessAdapter(agent) ? agent : undefined
    this.bridge = options.sessions ?? (this.adapter || agent === undefined ? undefined : agent as NativeBridge)
    this.worktree = options.worktree ?? new GitWorktreeApi({ canonicalDirectory: this.canonical, runner: this.runner })
    this.workspaceFactory = options.workspace ?? createWorkspaceLifecycle
    this.backendsFactory = options.backends ?? serverBackends
    this.configLoader = options.configLoader ?? loadConfig
    const workflowInput = {
      canonicalDirectory: this.canonical, directory: this.directory,
      database: this.db, logger,
      ...(this.bridge ? { sessions: this.bridge } : {}),
      ...(this.adapter ? { adapter: this.adapter } : {}),
    }
    this.workflow = options.workflow?.(workflowInput)
      ?? (options.workflowHarness
        ? portableFlowgraphWorkflowFactory({ harness: options.workflowHarness })(workflowInput)
        : unavailableWorkflow)
    const supplied = options.harness
    const idleBackground = this.bridge
      ? (sessionID: string) => this.bridge?.idleBackground(sessionID)
      : undefined
    const suppliedExecutor = supplied === undefined ? undefined
      : typeof supplied === "function" ? new HarnessExecutor(supplied, idleBackground)
      : isNativeHarnessAdapter(supplied) ? new AdapterNativeExecutor(supplied, idleBackground)
      : typeof (supplied as NativeAgentExecutor).start === "function" && typeof (supplied as NativeAgentExecutor).mode === "string"
        ? supplied as NativeAgentExecutor
        : undefined
    const unavailableAgent = async () => { throw new Error("Native agent execution is unavailable in this host") }
    this.native = suppliedExecutor
      ?? (this.adapter
        ? new AdapterNativeExecutor(this.adapter, idleBackground)
        : this.bridge
          ? new NativeExecutor(this.bridge)
          : new HarnessExecutor(unavailableAgent, idleBackground))
    this.flowgraph = this.workflow.executor
  }

  async start() {
    this.db.heartbeatRuntime(this.host.harness, this.host.instance)
    if (this.ownerLocation) this.db.lease()
    await this.workflow.start?.()
    this.timer = setInterval(() => {
      if (this.stopping) return
      this.db.heartbeatRuntime(this.host.harness, this.host.instance)
      if (this.ownerLocation) this.db.lease()
      this.wakeQuietly()
    }, 1000)
    this.timer.unref?.()
  }

  async stop() {
    if (this.stopping) return
    this.stopping = true
    clearInterval(this.timer)
    this.pending = false
    this.refreshPending = false
    await this.running?.catch(() => undefined)
    await this.workflow.stop?.()
    const closeNative = (this.native as { close?: () => Promise<void> | void }).close
    if (typeof closeNative === "function") await Promise.resolve(closeNative.call(this.native)).catch(() => undefined)
    this.db.close(true)
  }

  private message(error: unknown) {
    return redact(error instanceof Error ? error.message : String(error)).slice(0, 1000)
  }

  private policy(config = this.config): SchedulePolicy {
    const current = config?.status === "valid" ? config.config : undefined
    const settings = this.db.settings()
    return {
      enabled: Boolean(current && current.scheduler.enabled && !settings.paused),
      concurrency: current?.scheduler.concurrency ?? 1, publication: current?.publication.enabled ?? false,
      deliveryMode: current?.delivery.mode ?? "manual",
      selection: current?.execution ?? { type: "agent", name: "unconfigured" },
      conflictAgent: current?.execution.conflict_agent ?? "build",
      attempts: current?.limits.max_attempts ?? 2,
      pollMs: (current?.scheduler.poll_interval_seconds ?? 60) * 1000,
    }
  }

  private async configure() {
    if (this.scheduler && Date.now() < this.nextConfig) return
    this.config = await this.configLoader({ canonicalDirectory: this.canonical, runner: this.runner })
    this.nextConfig = Date.now() + 3000
    const hash = this.config.status === "valid" ? this.config.contentHash : this.config.status
    if (this.scheduler && this.configHash === hash) return
    if (this.config.status === "valid") {
      const state = this.config
      const workspace = this.workspaceFactory({
        state, projectID: this.id, runner: this.runner, logger: this.options.logger,
        database: this.db, worktree: this.worktree,
      })
      this.backend = await this.backendsFactory({
        state, host: this.options.host, runner: this.runner, logger: this.options.logger,
        database: this.db, workspace,
      })
    } else {
      this.backend = undefined
    }
    this.configHash = hash
    this.scheduler = new Scheduler({
      ...(this.backend ?? disabledBackend), store: this.db, project: this.db.project,
      id: uuid, clock: Date.now, policy: () => this.policy(), report: (error) => this.message(error),
      execution: (selection, job) => this.executionProvider(selection, job),
      ownership: () => this.executionHost(),
      wake: () => this.wakeQuietly(),
      role: this.ownerLocation ? "both" : "worker",
    })
  }

  private executionHost(): ExecutionHost {
    return {
      harness: this.host.harness,
      ...(this.host.instance ? { instance: this.host.instance } : {}),
      ...(this.host.connection ? { connection: this.host.connection } : {}),
    }
  }

  private executionProvider(selection: Job["selection"], job?: Job) {
    const recorded = job?.phase === "executing" ? job.ownership?.adapter : undefined
    const type = recorded ?? selection.type
    const host = this.executionHost()
    if (type === "agent") return new Provider(this.native, this.native, undefined,
      (this.config?.status === "valid" ? this.config.config.limits.execution_timeout_seconds : 14400) * 1000, host, this.canonical)
    if (type === "workflow") return new Provider(this.flowgraph, undefined, this.workflow, 0, host, this.canonical)
    throw new ActionError("The recorded execution provider is unavailable")
  }

  private requestWake() {
    if (this.stopping) return Promise.resolve()
    this.pending = true
    if (!this.running) {
      let resolve!: () => void
      let reject!: (error: unknown) => void
      this.running = new Promise<void>((done, fail) => { resolve = done; reject = fail })
      Promise.resolve().then(() => this.drain(resolve, reject))
    }
    return this.running
  }

  private wakeQuietly() {
    void this.requestWake().catch((error) =>
      this.options.logger.warn("Taskfeed scheduler update failed", { error: this.message(error) }))
  }

  private async drain(resolve: () => void, reject: (error: unknown) => void) {
    try {
      while (!this.stopping && (this.pending || this.refreshPending)) {
        const refresh = this.refreshPending
        this.pending = false
        this.refreshPending = false
        if (refresh) { this.nextConfig = 0; await this.configure(); this.scheduler?.refresh() }
        else await this.configure()
        await this.scheduler?.tick()
        if (this.stopping) break
        if (this.options.onChange) {
          const snapshot = await this.snapshot()
          const json = JSON.stringify(snapshot)
          if (json !== this.latest) {
            this.latest = json
            await this.options.onChange(snapshot)
          }
        }
      }
      this.running = undefined
      resolve()
    } catch (error) {
      this.running = undefined
      reject(error)
    }
  }

  private tick() { return this.requestWake() }

  sessionIdle(sessionID: string) {
    if (this.stopping || !this.ownerLocation || !this.db.lease()) return
    if (!this.db.jobs().some((job) => job.phase === "executing" &&
        (job.handle?.sessionID === sessionID || job.handle?.rootSessionID === sessionID))) return
    this.wakeQuietly()
  }

  async snapshot(): Promise<TaskfeedSnapshot> {
    const config = this.config ?? await this.configLoader({ canonicalDirectory: this.canonical, runner: this.runner })
    const settings = this.db.settings()
    const { concurrency, pollMs, attempts } = this.policy(config)
    const capacity = this.db.capacity()
    const scheduler = this.scheduler
    const snapshot: TaskfeedSnapshot = {
      stateVersion: 2,
      plugin: { name: PLUGIN_ID, version: PLUGIN_VERSION },
      project: { id: this.id, canonical: this.canonical, directory: this.directory },
      config: { status: config.status, path: config.path,
        repository: config.status === "valid" ? config.repository : null,
        execution: config.status === "valid" ? config.config.execution : null,
        error: config.status === "invalid" ? config.error : null },
      scheduler: { enabled: config.status === "valid" && config.config.scheduler.enabled,
        paused: settings.paused, leader: this.ownerLocation && this.db.owns(),
        ready: config.status === "valid", concurrency, running: capacity.projects,
        globalUsed: capacity.used, globalLimit: capacity.limit, globalAmbiguous: capacity.ambiguous,
        capacityAvailable: true, pollIntervalSeconds: pollMs / 1000,
        lastPollAt: scheduler?.lastPoll ?? null, lastSuccessfulPollAt: scheduler?.lastSuccess ?? null, lastError: scheduler?.error ?? null,
        remote: await this.backend?.status() },
      jobs: this.db.jobs().filter((job) => !job.archived).map((job) => projectJob(job, attempts)),
    }
    return TaskfeedSnapshotSchema.parse(JSON.parse(JSON.stringify(snapshot)))
  }

  snapshotStrict() { return this.snapshot() }
  inspectProject(ref: ProjectRef) { return this.catalog.inspect(ref) }
  async projectOverview() {
    const snapshot = await this.snapshot()
    return projectOverview({ ...snapshot, scheduler: { ...snapshot.scheduler, leader: this.db.hasLeader() } })
  }
  async globalCapacity() { return globalCapacity(this.db.capacity()) }

  async requireCommandOwner() {
    if (!this.ownerLocation || !this.db.owns()) throw new Error("Run this command from the canonical scheduler")
  }

  async refreshNow() {
    await this.requireCommandOwner()
    this.refreshPending = true
    await this.tick()
    return await this.snapshot()
  }

  refresh() { return this.refreshNow() }

  async setEnabled(enabled: boolean) {
    // Legacy enable toggle: config remains the only configured enable, so this only resumes or pauses.
    await this.requireCommandOwner()
    await this.configure()
    if (enabled && this.config?.status !== "valid") throw new Error("Taskfeed configuration is unavailable")
    return await this.setPaused(!enabled)
  }

  async setPaused(paused: boolean) {
    await this.requireCommandOwner()
    this.db.setSettings({ paused })
    return await this.refreshNow()
  }

  async requestControl(input: { action: "cancel" | "retry" | "cleanup_workspace"; jobID: string }): Promise<TaskfeedOperation> {
    await this.requireCommandOwner()
    const job = this.requireJob(input.jobID)
    await this.configure()
    let accepted = false
    if (input.action === "cancel" || input.action === "retry") {
      accepted = Boolean(this.scheduler?.control(job, input.action))
    } else if (input.action === "cleanup_workspace") {
      if (job.phase !== "done" || !job.workspace || !["merged", "no_change", "cancelled"].includes(job.outcome!)) {
        throw new Error("Cleanup requires settled work and a protected commit")
      }
      if (!this.backend) throw new Error("Taskfeed workspace configuration is unavailable")
      await this.backend.cleanup(job)
      const cleaned = applyJobEvent(job, { type: "WORKSPACE_CLEANED" }, Date.now())
      accepted = Boolean(cleaned && this.db.save(job, cleaned))
    }
    if (accepted) {
      const current = this.db.get(job.id)
      if (current && ((input.action === "cancel" && current.phase !== "done" && current.artifact) ||
          (input.action === "retry" && current.phase === "review"))) this.scheduler?.requestEarlyPoll()
      await this.tick()
    }
    return { outcome: accepted ? "succeeded" : "refused", message: accepted ? "Request recorded" : "This action is unavailable in the current job state", snapshot: await this.snapshot() }
  }

  private requireJob(id: string) {
    const job = this.db.get(JobId.parse(id))
    if (!job) throw new Error("Taskfeed job was not found")
    return job
  }

  async adoptCandidate(input: { jobID: string; expectedHeadSHA: string; candidateSHA: string }) {
    await this.requireCommandOwner()
    const job = this.requireJob(input.jobID)
    const expected = Sha.parse(input.expectedHeadSHA)
    const candidate = Sha.parse(input.candidateSHA)
    if (!this.backend || !job.workspace || job.phase !== "publishing" || expected !== job.candidate ||
        (await this.backend.workspace.candidate(job)).sha !== candidate) {
      throw new Error("The replacement candidate does not match the recorded worktree")
    }
    const adopted = applyJobEvent(job, { type: "CANDIDATE_ADOPTED", candidate }, Date.now())
    if (!adopted || !this.db.save(job, adopted)) {
      throw new Error("The job changed before recording the candidate")
    }
    await this.tick()
    return await this.snapshot()
  }

  async archiveJob(id: string): Promise<TaskfeedOperation> {
    await this.requireCommandOwner()
    const job = this.requireJob(id)
    const archived = job.phase === "done" ? applyJobEvent(job, { type: "JOB_ARCHIVED" }, Date.now()) : undefined
    const accepted = Boolean(archived && this.db.save(job, archived))
    if (accepted) await this.tick()
    return { outcome: accepted ? "succeeded" : "refused", message: accepted ? "Job archived; local record and history were preserved" : "Only settled jobs can be archived", snapshot: await this.snapshot() }
  }

  async deleteJob(input: { jobID: string; expectedRevision?: number; confirm: boolean }): Promise<TaskfeedOperation> {
    await this.requireCommandOwner()
    if (input.confirm !== true) throw new ActionError("Permanent deletion requires explicit confirmation")
    const jobID = JobId.parse(input.jobID)
    const job = this.db.get(jobID)
    if (!job) {
      if (this.db.isTombstoned(jobID)) return { outcome: "succeeded", message: "Taskfeed job was already deleted", snapshot: await this.snapshot() }
      throw new Error("Taskfeed job was not found")
    }
    const result = this.db.deleteJob({ jobID: job.id, expectedRevision: input.expectedRevision, now: Date.now() })
    if (!result.ok) {
      if (result.code === "not_found") {
        return this.db.isTombstoned(job.id)
          ? { outcome: "succeeded", message: "Taskfeed job was already deleted", snapshot: await this.snapshot() }
          : { outcome: "refused", message: result.message, snapshot: await this.snapshot() }
      }
      return { outcome: "refused", message: result.message, snapshot: await this.snapshot() }
    }
    await this.tick()
    return {
      outcome: "succeeded",
      message: `Taskfeed job ${job.id} for ${job.issue.repository}#${job.issue.number} was permanently deleted. GitHub issue/PR, branch, commits and worktree were not changed.`,
      snapshot: await this.snapshot(),
    }
  }

  private async orphanAssessment(job: Job): Promise<OrphanAssessment> {
    if (!canRecoverOrphan(job)) {
      return { kind: "refused_unavailable", message: "Only executing jobs with an ambiguous or unresolved execution reservation can use orphan recovery." }
    }
    try {
      return await this.executionProvider(executionSelection(job), job).assessOrphan(job)
    } catch (error) {
      return { kind: "refused_unavailable", message: this.message(error) }
    }
  }

  async assessOrphan(input: { jobID: string }): Promise<OrphanAssessmentView> {
    await this.requireCommandOwner()
    const job = this.requireJob(input.jobID)
    if (!canRecoverOrphan(job)) {
      return { jobID: job.id, revision: job.revision, outcome: "ineligible",
        message: "Only executing jobs with an ambiguous or unresolved execution reservation can use orphan recovery." }
    }
    const assessment = await this.orphanAssessment(job)
    const evidence = "evidence" in assessment && assessment.evidence ? redact(assessment.evidence).slice(0, 4000) : undefined
    return {
      jobID: job.id, revision: job.revision,
      outcome: assessment.kind,
      message: redact(assessment.message).slice(0, 2000),
      ...(evidence ? { evidence } : {}),
      ...(assessment.kind === "attestation_required" ? { warning: ORPHAN_ATTESTATION_WARNING } : {}),
    }
  }

  async recoverOrphan(input: { jobID: string; expectedRevision?: number; mode: "confirm" | "attest"; reason?: string }): Promise<TaskfeedOperation> {
    await this.requireCommandOwner()
    const job = this.requireJob(input.jobID)
    const refuse = async (message: string): Promise<TaskfeedOperation> =>
      ({ outcome: "refused", message, snapshot: await this.snapshot() })
    if (!canRecoverOrphan(job)) {
      return refuse("Only executing jobs with an ambiguous or unresolved execution reservation can use orphan recovery.")
    }
    if (input.expectedRevision !== undefined && job.revision !== input.expectedRevision) {
      return refuse("The job changed; refresh and inspect the orphaned execution again before recovering it.")
    }
    const assessment = await this.orphanAssessment(job)
    if (assessment.kind === "refused_active" || assessment.kind === "refused_unavailable") {
      return refuse(redact(assessment.message).slice(0, 2000))
    }
    if (input.mode === "confirm" && assessment.kind !== "inactive") {
      return refuse("Inspection could not conclusively confirm inactivity; use explicit operator attestation with a reason after reviewing the duplicate-execution warning.")
    }
    const reason = input.reason?.trim()
    if (input.mode === "attest") {
      if (assessment.kind !== "attestation_required") {
        return refuse("Explicit attestation is only accepted when provider checks succeeded without an active execution and absence cannot be conclusively proven.")
      }
      if (!reason || reason.length > 1000) return refuse("Attestation requires a non-empty reason of at most 1000 characters.")
    }
    const evidence = redact(assessment.evidence).slice(0, 4000)
    const safeReason = input.mode === "attest" ? redact(reason!).slice(0, 1000) : undefined
    let after: Job
    try {
      after = retireOrphan(job, { now: Date.now(), mode: input.mode === "attest" ? "attested" : "confirmed", evidence,
        ...(safeReason ? { reason: safeReason } : {}) })
    } catch (error) {
      return refuse(this.message(error))
    }
    if (!this.db.save(job, after)) {
      return refuse("The job changed before orphan recovery was applied; refresh and inspect it again.")
    }
    await this.tick()
    return {
      outcome: "succeeded",
      message: after.health?.message ?? "Orphaned attempt retired",
      snapshot: await this.snapshot(),
    }
  }

  async maintenance(): Promise<MaintenanceReport> {
    await this.requireCommandOwner()
    return { findings: this.db.jobs().filter((job) => job.reserved && job.health?.kind === "unknown").map((job) => ({
      title: job.issue.title, detail: job.health!.message,
    })) }
  }

  async reEnqueue(issueNumber: number) {
    await this.requireCommandOwner()
    await this.configure()
    if (!this.backend || !this.scheduler) throw new Error("Taskfeed configuration is unavailable")
    await this.scheduler.enqueue(await this.backend.source.candidate(issueNumber))
    return await this.refreshNow()
  }
}
