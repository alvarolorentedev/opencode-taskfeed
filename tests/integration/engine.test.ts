import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import type { LoadedConfig } from "../../src/config/load.js"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import { PreAdmissionError, WorkspacePreparationError } from "../../src/core/ports.js"
import type {
  CapacityPort,
  DecisionReadPurpose,
  DependencyIssueSnapshot,
  Executor,
  ExecutionInspectionInput,
  ExecutionStart,
  OrphanRecoveryEvidence,
  PublicationInput,
  Publisher,
  WorkSource,
  WorkspaceProvider,
} from "../../src/core/ports.js"
import type {
  DecisionComment,
  ExecutionObservation,
  IssueSummary,
  IssueTask,
  Job,
  LinkedPullRequest,
  PublishedComment,
  PublicationResult,
  Workspace,
  WorkspacePlan,
} from "../../src/core/types.js"
import { JobSchema } from "../../src/core/types.js"
import { createJob } from "../../src/core/state.js"
import { TaskfeedEngine } from "../../src/runtime/engine.js"
import type { BackendsProvider, ReadyBackends } from "../../src/runtime/backends.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { ProjectStore } from "../../src/storage/jobs.js"
import { MemoryKV } from "../helpers/memory.js"
import { FileMutex } from "../../src/storage/locks.js"
import { MemoryLogger } from "../helpers/memory.js"
import { GitHubClient, GitHubError } from "../../src/sources/github/client.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { blockerComment } from "../../src/core/comments.js"
import { stableHash } from "../../src/util/ids.js"

const fixtureTime = new Date().toISOString()

function reviewTimestamps(gate: { createdAt: number }): { createdAt: string; updatedAt: string } {
  const timestamp = new Date(gate.createdAt + 1_000).toISOString()
  return { createdAt: timestamp, updatedAt: timestamp }
}
const dirs: string[] = []
class CountingKV extends MemoryKV {
  readonly writes: string[] = []

  override async set(key: string, value: Parameters<MemoryKV["set"]>[1]): Promise<void> {
    this.writes.push(key)
    await super.set(key, value)
  }

  jobWrites(): number {
    return this.writes.filter((key) => key.includes("/jobs/")).length
  }
}
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "taskfeed-engine-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

class FakeSource implements WorkSource {
  readonly repository = "owner/repo"
  issues: IssueTask[]
  decisions: DecisionComment[] = []
  links: LinkedPullRequest[] = []
  comments: Array<{ marker: string; body: string; id: number }> = []
  labels: Array<{ add: string[]; remove: string[] }> = []
  applyLabelsCalls = 0
  applyLabelsError?: Error
  loadContextError?: Error
  listReadyError?: Error
  listReadyCalls = 0
  approvalReads = 0
  controlReads = 0
  onApprovalRead?: () => void
  issueState: "open" | "closed" | "missing" = "open"
  dependencyIssues = new Map<number, Pick<DependencyIssueSnapshot, "state" | "stateReason" | "body">>()
  dependencyLinks = new Map<number, LinkedPullRequest[]>()
  dependencyErrors = new Map<number, Error>()
  dependencyCalls: number[] = []
  issueStateCalls = 0
  issueStateError?: Error
  upserts = 0
  upsertError?: Error
  private nextComment = 100
  constructor(issue: IssueTask) {
    this.issues = [issue]
  }
  async validate() {
    return { defaultBranch: "main", repository: this.repository }
  }
  async ensureLabels() {}
  async listReady(input: { triggerLabels: readonly string[]; enqueueUsers: readonly string[] }) {
    this.listReadyCalls++
    if (this.listReadyError) throw this.listReadyError
    return {
      issues: this.issues
        .filter((issue) => input.triggerLabels.every((label) => issue.labels.includes(label)))
        .map((issue) => ({
          repository: issue.repository,
          number: issue.number,
          title: issue.title,
          url: issue.url,
          updatedAt: issue.updatedAt,
          labels: issue.labels,
        })),
      skipped: [],
    }
  }
  async authorizeAdmission(summary: IssueSummary, policy: { triggerLabels: readonly string[]; enqueueUsers: readonly string[] }) {
    const issue = this.issues.find((item) => item.number === summary.number)
    if (!issue) throw new Error("missing issue")
    if (!policy.triggerLabels.every((label) => issue.labels.includes(label))) throw Object.assign(new Error("ready label missing"), { code: "forbidden" })
    if (!policy.enqueueUsers.map((user) => user.toLowerCase()).includes(issue.enqueuedBy.toLowerCase())) {
      throw new Error("unauthorized enqueue")
    }
    return {
      repository: issue.repository,
      issueNumber: issue.number,
      issueURL: issue.url,
      actor: issue.enqueuedBy,
      admittedAt: issue.enqueuedAt,
      labels: policy.triggerLabels.map((name) => ({ name, actor: issue.enqueuedBy, at: new Date(issue.enqueuedAt).toISOString() })),
    }
  }
  async loadContext(summary: IssueSummary) {
    if (this.loadContextError) throw this.loadContextError
    const issue = this.issues.find((item) => item.number === summary.number)
    if (!issue) throw new Error("missing issue")
    return { ...issue, linkedPullRequests: this.links }
  }
  async getIssueState(task: { repository: string; issueNumber: number }) {
    this.issueStateCalls++
    if (this.issueStateError) throw this.issueStateError
    const issue = this.issues.find((item) => item.number === task.issueNumber)
    if (this.issueState === "missing") return { state: "missing" as const, labels: [] }
    if (!issue) return { state: this.issueState, labels: [] }
    return { state: this.issueState, labels: issue.labels }
  }
  async getDependencyIssue(repository: string, issueNumber: number): Promise<DependencyIssueSnapshot> {
    this.dependencyCalls.push(issueNumber)
    const error = this.dependencyErrors.get(issueNumber)
    if (error) throw error
    const override = this.dependencyIssues.get(issueNumber)
    const known = this.issues.find((item) => item.number === issueNumber)
    if (!override && !known) {
      return { repository, number: issueNumber, state: this.issueState, stateReason: null, body: "" }
    }
    return {
      repository,
      number: issueNumber,
      state: override?.state ?? (this.issueState === "missing" ? "open" : this.issueState),
      stateReason: override?.stateReason ?? null,
      body: override?.body ?? known?.body ?? "",
    }
  }
  async getComment(_repository: string, _issueNumber: number, commentID: number) {
    const published = this.comments.find((comment) => comment.id === commentID)
    if (published) {
      return { id: published.id, author: "taskfeed", body: published.body, createdAt: fixtureTime, updatedAt: fixtureTime }
    }
    return this.decisions.find((comment) => comment.id === commentID)
  }
  async getPullRequest(_repository: string, pullRequestNumber: number) {
    const link = this.links.find((item) => item.number === pullRequestNumber) ?? [...this.dependencyLinks.values()].flat().find((item) => item.number === pullRequestNumber)
    const headRef = link?.headRef ?? `taskfeed/issue-${this.issues[0]?.number ?? 1}-abcdef12`
    if (link?.headSHA) return { ...link, headSHA: link.headSHA, headRef, draft: link.draft ?? true }
    return {
      number: pullRequestNumber,
      url: `https://github.com/owner/repo/pull/${pullRequestNumber}`,
      state: "open" as const,
      headSHA: "abc123",
      headRef,
      draft: true,
    }
  }
  async readDecisions(_job: { task: { repository: string; issueNumber: number } }, purpose?: DecisionReadPurpose) {
    if (purpose === "control") {
      this.controlReads++
    } else {
      this.approvalReads++
      this.onApprovalRead?.()
    }
    return this.decisions
  }
  async applyLabels(input: { issueNumber: number; add: readonly string[]; remove: readonly string[] }) {
    this.applyLabelsCalls++
    if (this.applyLabelsError) throw this.applyLabelsError
    this.labels.push({ add: [...input.add], remove: [...input.remove] })
    const issue = this.issues.find((item) => item.number === input.issueNumber) as (IssueTask & { labels: string[] }) | undefined
    if (!issue) return
    issue.labels = issue.labels.filter((label: string) => !input.remove.includes(label))
    for (const label of input.add) if (!issue.labels.includes(label)) issue.labels.push(label)
  }
  async upsertComment(input: { marker: string; body: string }): Promise<PublishedComment> {
    this.upserts++
    if (this.upsertError) throw this.upsertError
    const existing = this.comments.find((comment) => comment.marker === input.marker)
    if (existing) {
      existing.body = input.body
      return { commentID: existing.id, url: `https://github.com/owner/repo/issues/${issue().number}#issuecomment-${existing.id}` }
    }
    const item = { marker: input.marker, body: input.body, id: this.nextComment++ }
    this.comments.push(item)
    return { commentID: item.id, url: `https://github.com/owner/repo/issues/${issue().number}#issuecomment-${item.id}` }
  }
  async listLinkedPullRequests(_repository: string, issueNumber: number) {
    const dependency = this.dependencyLinks.get(issueNumber)
    if (dependency) return dependency
    const branch = `taskfeed/issue-${this.issues[0]?.number ?? 1}-abcdef12`
    return this.links.map((link) => ({ ...link, headRef: link.headRef ?? branch }))
  }
}

class FakeExecutor implements Executor {
  readonly mode: "agent" | "workflow"
  starts = 0
  startedJobIDs: string[] = []
  startInputs: Array<Partial<Parameters<Executor["start"]>[0]>> = []
  private readonly requestRuns = new Map<string, string>()
  submits = 0
  submitInputs: Array<{ prompt?: string }> = []
  responds: Array<{ kind: string; feedback: string }> = []
  cancels = 0
  pauses = 0
  resumes = 0
  resumeError?: Error
  resumeNextState?: ExecutionObservation
  lastResume?: { runID?: string; interruptedRevision?: number }
  inspectedRunIDs: Array<string | undefined> = []
  cancelConfirmed = true
  context?: import("../../src/core/types.js").ExecutionContext
  captureContext() { return this.context }
  forContext() { return this }
  startError?: Error
  submitError?: Error
  respondError?: Error
  state: ExecutionObservation = { state: "running" }
  sessionID = "sess_1"
  runID = "run_1"
  constructor(mode: "agent" | "workflow") {
    this.mode = mode
  }
  async validate() {}
  async start(input?: Parameters<Executor["start"]>[0]) {
    this.starts++
    if (input?.jobID) this.startedJobIDs.push(input.jobID)
    this.startInputs.push(input ?? {})
    if (this.startError instanceof PreAdmissionError) throw this.startError
    if (this.mode === "workflow") {
      const requestID = input?.requestID ?? `initial:${this.starts}`
      this.runID = this.requestRuns.get(requestID) ?? `run_${this.starts}`
      this.requestRuns.set(requestID, this.runID)
    }
    if (this.startError) throw this.startError
    return this.mode === "agent" ? { sessionID: this.sessionID } : { runID: this.runID, runRevision: 1 }
  }
  async submit(input?: { prompt?: string }) {
    this.submits++
    this.submitInputs.push(input ?? {})
    if (this.submitError) throw this.submitError
    return { promptMessageID: "msg_1" }
  }
  async inspect(input?: { runID?: string }) {
    this.inspectedRunIDs.push(input?.runID)
    return this.state
  }
  async pause(_input: ExecutionInspectionInput) {
    this.pauses++
    this.state = { state: "paused", runID: this.runID, resumable: true, pauseReason: "user" }
  }
  async resume(input: ExecutionInspectionInput & {
    interruptedRevision?: number
    verifyAdmission?: () => Promise<void>
  }) {
    this.resumes++
    this.lastResume = { runID: input.runID, interruptedRevision: input.interruptedRevision }
    await input.verifyAdmission?.()
    if (this.resumeError) throw this.resumeError
    this.state = this.resumeNextState ?? { state: "running", runID: this.runID, runRevision: 2 }
  }
  async respond(input: { decision: { kind: string; feedback: string } }) {
    this.responds.push({ kind: input.decision.kind, feedback: input.decision.feedback })
    if (this.respondError) throw this.respondError
    this.state = { state: "running", sessionID: this.sessionID, runID: this.runID, runRevision: 2 }
    return this.mode === "agent"
      ? { sessionID: this.sessionID, promptMessageID: "msg_2" }
      : { runID: this.runID, runRevision: 2 }
  }
  async cancel() {
    this.cancels++
    return { confirmed: this.cancelConfirmed, observation: { state: "cancelled" as const } }
  }
  async recover(input?: { rework?: { requestID: string; objective: string } }): Promise<ExecutionStart | undefined> {
    if (input?.rework) {
      const runID = this.requestRuns.get(input.rework.requestID)
      return runID === undefined ? undefined : { runID, runRevision: 1 }
    }
    return this.starts > 0 ? { sessionID: this.sessionID } : undefined
  }
  orphanError?: Error
  async inspectOrphan(input: {
    jobID: string
    sessionID: string
    workspace: Workspace
    attempt: number
  }): Promise<OrphanRecoveryEvidence> {
    if (this.orphanError) throw this.orphanError
    return { missingSessionID: input.sessionID, inspectedSessionIDs: [] }
  }
}

class FakeWorkspace implements WorkspaceProvider {
  cleaned = 0
  stateValue = { exists: true, clean: true, headSHA: "abc123", dirtyFiles: [] as string[] }
  baseBranch = "main"
  prepareError?: Error
  stateError?: Error
  prepareInputs: Array<{ baseBranch?: string; plan?: WorkspacePlan; onPlan?: unknown }> = []
  async prepare(input: {
    jobID: string
    issueNumber: number
    title: string
    baseBranch?: string
    plan?: WorkspacePlan
    onPlan?: (plan: WorkspacePlan) => Promise<void>
  }): Promise<Workspace> {
    this.prepareInputs.push(input)
    if (this.prepareError) throw this.prepareError
    const branch = `taskfeed/issue-${input.issueNumber}-abcdef12`
    const plan: WorkspacePlan = input.plan ?? {
      branch,
      name: `taskfeed-${input.issueNumber}-fake`,
      baseBranch: input.baseBranch ?? this.baseBranch,
      baseSHA: "a".repeat(40),
      plannedAt: 1,
    }
    if (!input.plan && input.onPlan) await input.onPlan(plan)
    return {
      directory: `/tmp/taskfeed-fake-${input.jobID}`,
      branch: plan.branch,
      baseBranch: plan.baseBranch,
      baseSHA: plan.baseSHA,
      strategy: "fake",
      createdAt: 1,
    }
  }
  async state() {
    if (this.stateError) throw this.stateError
    return this.stateValue
  }
  async cleanup() {
    this.cleaned++
  }
}

class FakePublisher implements Publisher {
  enabled: boolean
  publishes = 0
  inputs: PublicationInput[] = []
  failure?: PublicationResult
  constructor(enabled: boolean) {
    this.enabled = enabled
  }
  async publish(input: PublicationInput): Promise<PublicationResult> {
    this.publishes++
    this.inputs.push(input)
    if (this.failure) return this.failure
    if (!this.enabled) return { status: "disabled" as const, error: "disabled" }
    return {
      status: "published" as const,
      branch: input.branch,
      remote: "origin",
      pullRequestNumber: 4,
      pullRequestURL: "https://github.com/owner/repo/pull/4",
      headSHA: input.headSHA,
    }
  }
}

function issue(): IssueTask {
  return {
    repository: "owner/repo",
    number: 12,
    title: "Fix timeout",
    url: "https://github.com/owner/repo/issues/12",
    body: "Please fix it.",
    bodyHash: "hash",
    labels: ["agent-ready"],
    updatedAt: fixtureTime,
    enqueuedBy: "alice",
    enqueuedAt: Date.now(),
    comments: [],
    linkedPullRequests: [],
  }
}

function priorityIssue(number: number, labels: string[], enqueuedAt: number): IssueTask {
  return {
    ...issue(),
    number,
    title: `Task ${number}`,
    url: `https://github.com/owner/repo/issues/${number}`,
    labels,
    enqueuedAt,
  }
}

function priorityJob(config: LoadedConfig, task: IssueTask, jobID: string, now: number) {
  return createJob({
    projectKey: "project",
    issue: task,
    execution: { type: "workflow", name: "development" },
    idempotencyKey: `github:owner/repo#${task.number}`,
    statusLabels: config.config.source.status_labels,
    now,
    jobID,
  })
}

function loaded(
  execution: "agent" | "workflow",
  publication: boolean,
  schedulerEnabled = true,
  concurrency = 1,
  pollIntervalSeconds = 5,
  bases: { workspace?: string; publication?: string } = {},
  validator = false,
  validatorMaxAttempts?: number,
): LoadedConfig {
  const config = TaskfeedConfigSchema.parse({
    version: 1,
    source: { type: "github", repository: "owner/repo", labels: ["agent-ready"] },
    execution: { type: execution, name: execution === "agent" ? "build" : "development" },
    scheduler: { enabled: schedulerEnabled, poll_interval_seconds: pollIntervalSeconds, concurrency },
    workspace: { isolation: "worktree", ...(bases.workspace ? { base_branch: bases.workspace } : {}) },
    limits: { max_attempts: 2, max_feedback_iterations: 2, execution_timeout_seconds: 3600, retry_backoff_seconds: 1 },
    approvals: { authorized_users: ["alice"], enqueue_users: ["alice"] },
    ...(validator ? {
      blocker_validation: {
        agent: "diagnose",
        timeout_seconds: 10,
        ...(validatorMaxAttempts === undefined ? {} : { max_attempts: validatorMaxAttempts }),
      },
    } : {}),
    publication: {
      enabled: publication,
      remote: "origin",
      branch_prefix: "taskfeed/",
      ...(bases.publication ? { base_branch: bases.publication } : {}),
    },
  })
  return {
    status: "valid",
    path: "/tmp/.taskfeed.yaml",
    canonicalDirectory: "/tmp/taskfeed-canonical",
    contentHash: `hash-${execution}-${publication}-${bases.workspace ?? ""}-${bases.publication ?? ""}`,
    repository: "owner/repo",
    config,
    enqueueUsers: ["alice"],
  }
}

async function setup(input: {
  execution: "agent" | "workflow"
  publication?: boolean
  schedulerEnabled?: boolean
  concurrency?: number
  pollIntervalSeconds?: number
  decisionPollMs?: number
  source?: FakeSource
  backendSource?: WorkSource
  executor?: FakeExecutor
  validator?: FakeExecutor
  store?: ProjectStore
  kv?: MemoryKV
  capacity?: CapacityPort
  capacityLimit?: number
  now?: () => number
  workspace?: FakeWorkspace
  publisher?: FakePublisher
  leader?: { value: boolean }
  canLead?: boolean
  bases?: { workspace?: string; publication?: string }
  validatorMaxAttempts?: number
}) {
  const source = input.source ?? new FakeSource(issue())
  const executor = input.executor ?? new FakeExecutor(input.execution)
  const workspace = input.workspace ?? new FakeWorkspace()
  const publisher = input.publisher ?? new FakePublisher(input.publication ?? true)
  const config = loaded(
    input.execution,
    input.publication ?? true,
    input.schedulerEnabled ?? true,
    input.concurrency ?? 1,
    input.pollIntervalSeconds ?? 5,
    input.bases,
    input.validator !== undefined,
    input.validatorMaxAttempts,
  )
  const backend: ReadyBackends = {
    config,
    source: input.backendSource ?? source,
    executors: { agent: input.validator ?? executor, workflow: executor } as never,
    workspace,
    publisher,
  }
  const backends: BackendsProvider = {
    async get() {
      return { kind: "ready", configState: config, backends: backend }
    },
  }
  const kv = input.kv ?? new MemoryKV()
  const store = input.store ?? new ProjectStore({
    kv,
    projectKey: "project",
    lock: new FileMutex(path.join(await temp(), "state.lock")),
  })
  const capacity = input.capacity ?? new CapacityManager(input.capacityLimit ?? 1, path.join(await temp(), "capacity"))
  const leaderState = input.leader ?? { value: true }
  const engine = new TaskfeedEngine({
    projectID: "project-id",
    canonicalDirectory: "/tmp/taskfeed-canonical",
    projectKey: "project",
    store,
    capacity,
    leader: {
      async isLeader() {
        return leaderState.value
      },
      async heartbeat() {
        return leaderState.value
      },
    },
    provider: backends,
    logger: new MemoryLogger(),
    canLead: input.canLead ?? true,
    now: input.now ?? (() => Date.now()),
    decisionPollMs: input.decisionPollMs ?? 0,
  })
  return { engine, source, executor, workspace, publisher, store, kv, capacity, leaderState, config }
}

async function injectJob(
  store: ProjectStore,
  config: LoadedConfig,
  input: { issueNumber?: number; patch?: Partial<Job> } = {},
): Promise<Job> {
  const task = { ...issue(), number: input.issueNumber ?? 12 }
  const job = createJob({
    projectKey: "project",
    issue: task,
    execution: config.config.execution,
    idempotencyKey: `github:owner/repo#${task.number}`,
    statusLabels: config.config.source.status_labels,
    now: 100_000,
    jobID: `tf_injected_${task.number}`,
  })
  const injected = JobSchema.parse({ ...job, ...input.patch })
  await store.create(injected)
  return injected
}

function fakeWorkspace(): Workspace {
  return {
    directory: "/tmp/taskfeed-fake-injected",
    branch: "taskfeed/issue-12-abcdef12",
    baseSHA: "base123",
    strategy: "fake",
    createdAt: 100_000,
  }
}

async function injectPausedWorkflow(store: ProjectStore, config: LoadedConfig, patch: Partial<Job> = {}): Promise<Job> {
  return await injectJob(store, config, {
    patch: {
      status: "paused",
      attempts: 1,
      workspace: fakeWorkspace(),
      executionRef: {
        mode: "workflow", runID: "run_1", rootSessionID: "sess_1", runRevision: 1, startedAt: 100_000,
      },
      capacity: null,
      ...patch,
    },
  })
}

function workflowWithValidator(): FakeExecutor {
  const executor = new FakeExecutor("workflow")
  executor.context = { agents: { diagnose: "a".repeat(64) }, plugins: {}, configHash: "b".repeat(64), workflowHash: "workflow" }
  return executor
}

describe("scheduler and approval flows", () => {
  it("keeps the legacy snapshot fallback while strict overview reads fail closed", async () => {
    class JobReadFailure extends MemoryKV {
      override async scan(options: Parameters<MemoryKV["scan"]>[0]): Promise<Awaited<ReturnType<MemoryKV["scan"]>>> {
        if (options.prefix.endsWith("/jobs/")) throw new Error("job store unavailable")
        return await super.scan(options)
      }
    }
    const base = await setup({ execution: "agent", kv: new JobReadFailure() })
    await expect(base.engine.snapshotStrict()).rejects.toThrow("job store unavailable")
    await expect(base.engine.snapshot()).resolves.toMatchObject({ jobs: [] })
  })

  it("does not discover or dispatch queued work after automation is disabled", async () => {
    const base = await setup({ execution: "agent", capacityLimit: 1 })
    const blocker = await base.capacity.acquire({ projectKey: "other-project", jobID: "other-job" })
    expect(blocker).toBeDefined()

    await base.engine.tick()
    expect(base.source.listReadyCalls).toBe(1)
    expect(base.executor.starts).toBe(0)
    expect((await base.engine.snapshot()).jobs[0]?.status).toBe("queued")

    await base.engine.setEnabled(false)
    await base.capacity.release({
      projectKey: "other-project",
      jobID: "other-job",
      token: blocker!.token,
      generation: blocker!.generation,
    })
    await base.engine.tick()

    expect(base.source.listReadyCalls).toBe(1)
    expect(base.executor.starts).toBe(0)
    expect((await base.engine.snapshot()).jobs[0]?.status).toBe("queued")
  })

  it("retains GitHub poll failures and retries with bounded backoff", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.listReadyError = new Error("GitHub unavailable")
    const { engine } = await setup({ execution: "agent", source, now: () => now })

    await engine.tick()
    let scheduler = (await engine.snapshot()).scheduler
    expect(scheduler.lastPollAt).toBe(now)
    expect(scheduler.lastSuccessfulPollAt).toBeNull()
    expect(scheduler.lastError).toContain("GitHub poll failed: GitHub unavailable")

    source.listReadyError = undefined
    now += 5_000
    await engine.tick()
    scheduler = (await engine.snapshot()).scheduler
    expect(source.listReadyCalls).toBe(1)
    expect(scheduler.lastError).toContain("GitHub poll failed")
    expect(scheduler.lastSuccessfulPollAt).toBeNull()

    now += 5_000
    await engine.tick()
    scheduler = (await engine.snapshot()).scheduler
    expect(source.listReadyCalls).toBe(2)
    expect(scheduler.lastPollAt).toBe(now)
    expect(scheduler.lastSuccessfulPollAt).toBe(now)
    expect(scheduler.lastError).toBeNull()
  })

  it("passes workspace.base_branch before publication.base_branch and persists the resolved workspace", async () => {
    const workspace = new FakeWorkspace()
    const first = await setup({ execution: "agent", workspace, bases: { workspace: "develop", publication: "release" } })
    await first.engine.tick()
    expect(workspace.prepareInputs[0]?.baseBranch).toBe("develop")
    expect((await first.store.list())[0]).toMatchObject({
      attempts: 1,
      workspacePlan: undefined,
      workspace: { baseBranch: "develop", baseSHA: "a".repeat(40) },
    })

    const secondWorkspace = new FakeWorkspace()
    const second = await setup({ execution: "agent", workspace: secondWorkspace, bases: { publication: "release" } })
    await second.engine.tick()
    expect(secondWorkspace.prepareInputs[0]?.baseBranch).toBe("release")
    expect((await second.store.list())[0]).toMatchObject({
      workspace: { baseBranch: "release", baseSHA: "a".repeat(40) },
    })
  })

  it("does not consume an attempt for a transient workspace preparation failure and retries with backoff", async () => {
    let now = 100_000
    const workspace = new FakeWorkspace()
    workspace.prepareError = new WorkspacePreparationError("fetch_failed", "network unavailable", true)
    const base = await setup({ execution: "agent", workspace, publication: false, now: () => now })

    await base.engine.tick()
    let job = (await base.store.list())[0]!
    expect(job).toMatchObject({
      status: "failed", attempts: 0, preparationFailures: 1, capacity: null,
      blocker: { code: "workspace_fetch_failed" },
    })
    expect(job.retryAt).toBe(now + 1_000)
    expect(base.executor.starts).toBe(0)
    expect((await base.capacity.snapshot()).used).toBe(0)

    await base.engine.tick()
    const reads = base.source.issueStateCalls
    now += 999
    await base.engine.tick()
    expect(base.source.issueStateCalls).toBe(reads)
    expect(workspace.prepareInputs).toHaveLength(1)

    workspace.prepareError = undefined
    now += 2
    await base.engine.tick()
    job = (await base.store.list())[0]!
    expect(job).toMatchObject({ status: "running", attempts: 1, preparationFailures: undefined })
    expect(base.executor.starts).toBe(1)
  })

  it("blocks capped transient preparation failures and resets the counter only on explicit retry", async () => {
    let now = 100_000
    const workspace = new FakeWorkspace()
    workspace.prepareError = new WorkspacePreparationError("fetch_failed", "network unavailable", true)
    const base = await setup({ execution: "agent", workspace, publication: false, now: () => now })

    for (let attempt = 1; attempt <= 4; attempt++) {
      await base.engine.tick()
      now += 10_000
    }
    const blocked = (await base.store.list())[0]!
    expect(blocked).toMatchObject({
      status: "blocked", attempts: 0, preparationFailures: 4, capacity: null,
      blocker: { code: "workspace_preparation_failed" },
    })
    expect(blocked.retryAt).toBeUndefined()
    expect(base.executor.starts).toBe(0)
    expect((await base.capacity.snapshot()).used).toBe(0)

    await base.engine.retry(blocked.jobID)
    expect(await base.store.get(blocked.jobID)).toMatchObject({
      status: "queued", preparationFailures: undefined, attempts: 0,
    })
  })

  it("blocks a permanent workspace preparation failure without stale execution", async () => {
    const workspace = new FakeWorkspace()
    workspace.prepareError = new WorkspacePreparationError("remote_unavailable", "configured remote is missing", false)
    const base = await setup({ execution: "agent", workspace, publication: false })

    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job).toMatchObject({
      status: "blocked", attempts: 0, preparationFailures: 1, capacity: null, retryAt: undefined,
      blocker: { code: "workspace_preparation_failed", message: "configured remote is missing" },
    })
    expect(base.executor.starts).toBe(0)
    expect((await base.capacity.snapshot()).used).toBe(0)
  })

  it("reuses the persisted workspace plan after a restart while preparing without spending an attempt", async () => {
    const now = 100_000
    const workspace = new FakeWorkspace()
    const base = await setup({ execution: "agent", workspace, publication: false, now: () => now })
    await base.engine.tick()
    const running = (await base.store.list())[0]!
    await base.capacity.release({
      projectKey: "project",
      jobID: running.jobID,
      token: running.capacity!.token,
      generation: running.capacity!.generation,
    })
    const plan: WorkspacePlan = {
      branch: running.workspace!.branch,
      name: "taskfeed-12-fake",
      baseBranch: "main",
      baseSHA: "b".repeat(40),
      remote: "origin",
      plannedAt: 1,
    }
    await base.store.mutate(running.jobID, (job) => ({
      ...job,
      status: "starting",
      launch: "preparing",
      attempts: 0,
      workspace: null,
      workspacePlan: plan,
      executionRef: null,
      capacity: null,
      updatedAt: now,
    }))

    const restarted = await setup({
      execution: "agent",
      workspace,
      publication: false,
      store: base.store,
      capacity: base.capacity,
      executor: base.executor,
      now: () => now,
    })
    await restarted.engine.tick()
    const recovered = (await base.store.get(running.jobID))!
    expect(recovered).toMatchObject({
      status: "running", attempts: 1, workspacePlan: undefined,
      workspace: { branch: plan.branch, baseBranch: plan.baseBranch, baseSHA: plan.baseSHA },
    })
    expect(workspace.prepareInputs.at(-1)?.plan?.baseSHA).toBe(plan.baseSHA)
  })

  it("Scenario A/C: native execution publishes a remote artifact, waits for approval, and reworks the same session", async () => {
    const { engine, source, executor, publisher } = await setup({ execution: "agent" })
    await engine.tick()
    expect(executor.starts).toBe(1)
    expect(executor.submits).toBe(1)
    expect((await engine.snapshot()).jobs[0]?.status).toBe("running")

    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "Implemented timeout", evidence: [] }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    expect(waiting.status).toBe("awaiting_approval")
    expect(waiting.gate?.pullRequestURL).toContain("/pull/4")
    expect(publisher.publishes).toBe(1)
    expect(source.comments.some((comment) => comment.body.includes("Taskfeed review requested"))).toBe(true)

    source.decisions = [
      {
        id: 50,
        author: "alice",
        body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nPlease add a test.`,
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    await engine.tick()
    expect(executor.responds.at(-1)?.feedback).toContain("add a test")
    expect((await engine.snapshot()).jobs[0]?.status).toBe("running")

    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "Added test", evidence: [] }
    await engine.tick()
    const newGate = (await engine.snapshot()).jobs[0]!
    expect(newGate.gate?.id).not.toBe(waiting.gate?.id)
  })

  it("blocks native completion when publication is disabled instead of advertising local code", async () => {
    const { engine, executor, source } = await setup({ execution: "agent", publication: false })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    const job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("blocked")
    expect(job.publication?.status).toBe("disabled")
    expect(job.gate).toBeNull()
    expect(source.comments.some((comment) => comment.body.includes("review requested"))).toBe(false)
  })

  it("does not forward an approval until execution capacity is available", async () => {
    const { engine, source, executor, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    const blocker = await capacity.acquire({ projectKey: "other", jobID: "other-job" })
    expect(blocker).toBeDefined()
    source.decisions = [
      {
        id: 70,
        author: "alice",
        body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nAdd a regression test.`,
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    await engine.tick()
    const pending = (await engine.snapshot()).jobs[0]!
    expect(pending.status).toBe("awaiting_approval")
    expect(pending.pendingDecision).not.toBeNull()
    expect(executor.responds).toHaveLength(0)
    await capacity.release(blocker!)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await engine.tick()
    expect(executor.responds).toHaveLength(1)
    expect((await engine.snapshot()).jobs[0]?.status).toBe("running")
  })

  it("retains capacity and blocks when execution outcome is ambiguous", async () => {
    const { engine, executor, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const original = executor.inspect.bind(executor)
    executor.inspect = async () => {
      throw new Error("provider temporarily unavailable")
    }
    await engine.tick()
    const snapshot = await engine.snapshot()
    expect(snapshot.jobs[0]?.status).toBe("blocked")
    expect(snapshot.jobs[0]?.blocker?.code).toBe("provider_error")
    expect((await capacity.snapshot()).ambiguous).toBe(1)
    executor.inspect = original
  })

  it("repeats blocked observations without an invalid transition or revision churn", async () => {
    const { engine, executor, store } = await setup({ execution: "agent" })
    await engine.tick()
    executor.orphanError = new Error("Session inventory is unavailable")
    executor.inspect = async () => ({
      state: "blocked",
      sessionID: executor.sessionID,
      error: { code: "session_missing", message: "Native session no longer exists" },
    })
    await engine.tick()
    const first = (await store.list())[0]!
    expect(first.status).toBe("blocked")
    await engine.tick()
    await engine.tick()
    const after = (await store.list())[0]!
    expect(after.status).toBe("blocked")
    expect(after.revision).toBe(first.revision)
    expect((await engine.snapshot()).scheduler.lastError).toBeNull()
  })

  it("reconciles an existing trusted-context block after the runtime is corrected without starting another attempt", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "workflow" })
    await engine.tick()
    const admitted = (await store.list())[0]!
    expect(admitted).toMatchObject({ status: "running", attempts: 1 })

    executor.state = {
      state: "blocked",
      runID: executor.runID,
      error: { code: "trusted_context_changed", message: "Taskfeed runtime changed" },
    }
    await engine.tick()
    const blocked = (await store.get(admitted.jobID))!
    expect(blocked).toMatchObject({ status: "blocked", attempts: 1, blocker: { code: "trusted_context_changed" } })
    expect((await capacity.snapshot()).ambiguous).toBe(1)

    executor.state = { state: "running", runID: executor.runID }
    await engine.tick()
    const recovered = (await store.get(admitted.jobID))!
    expect(recovered).toMatchObject({ status: "running", attempts: 1, executionRef: { runID: executor.runID } })
    expect(recovered.workspace).toEqual(admitted.workspace)
    expect(executor.starts).toBe(1)
    expect((await capacity.snapshot()).used).toBe(1)
  })

  it("recovers an inactive blocked execution, preserves its history and releases capacity", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    executor.inspect = async () => ({
      state: "blocked",
      sessionID: executor.sessionID,
      error: { code: "outcome_unknown", message: "Native session is idle but has no provable outcome" },
    })
    await engine.tick()
    const blocked = (await store.list())[0]!
    expect(blocked.status).toBe("blocked")
    expect((await capacity.snapshot()).ambiguous).toBe(1)
    await engine.requestControl({ action: "recover", jobID: blocked.jobID, requestedBy: "tui" })
    await engine.tick()
    const recovered = (await store.list())[0]!
    expect(recovered.status).toBe("failed")
    expect(recovered.capacity).toBeNull()
    expect(recovered.executionRef).toBeNull()
    expect(recovered.executionHistory.at(-1)?.sessionID).toBe(executor.sessionID)
    expect(recovered.blocker?.code).toBe("recovered_inactive")
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("resumes a still-running record only after the provider confirms the historical attempt stopped", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    await expect(engine.resumeJob(job.jobID)).rejects.toThrow("Execution is running")
    expect(await store.get(job.jobID)).toMatchObject({ status: "running" })
    expect((await capacity.snapshot()).used).toBe(1)
    executor.state = { state: "interrupted", error: { code: "interrupted", message: "Provider stopped the session" } }
    await engine.resumeJob(job.jobID)
    expect(await store.get(job.jobID)).toMatchObject({
      status: "queued", attempts: 1, workspace: job.workspace, capacity: null,
      executionHistory: [expect.objectContaining({ sessionID: executor.sessionID })],
    })
    expect(executor.starts).toBe(1)
  })

  it("upgrades an alpha.1 blocked ambiguous job, recovers, retries the same issue and publishes", async () => {
    const base = await setup({ execution: "agent", publication: true })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    const { executionHistory: _history, extraAttemptsUsed: _extra, priority: _priority, ...legacy } = original
    await base.store.replace(
      JobSchema.parse({
        ...legacy,
        status: "blocked",
        revision: original.revision + 1,
        blocker: {
          code: "provider_error",
          message: "Execution provider could not be inspected",
          at: Date.now(),
        },
        lastError: "Execution provider could not be inspected",
      }),
    )
    const restarted = await setup({
      execution: "agent",
      source: base.source,
      store: base.store,
      capacity: base.capacity,
      executor: base.executor,
      publisher: base.publisher,
      workspace: base.workspace,
    })
    const originalInspect = restarted.executor.inspect.bind(restarted.executor)
    restarted.executor.inspect = async () => ({
      state: "blocked",
      sessionID: restarted.executor.sessionID,
      error: { code: "outcome_unknown", message: "idle" },
    })
    await restarted.engine.tick()
    await restarted.engine.recover(original.jobID)
    const recovered = (await base.store.list())[0]!
    expect(recovered.status).toBe("failed")
    expect(recovered.executionHistory).toHaveLength(1)
    expect((await base.capacity.snapshot()).used).toBe(0)

    restarted.executor.inspect = originalInspect
    restarted.executor.state = {
      state: "completed",
      sessionID: restarted.executor.sessionID,
      summary: "Upgraded implementation",
      evidence: [],
    }
    await restarted.engine.retry(original.jobID)
    await restarted.engine.tick()
    await restarted.engine.tick()
    const published = (await base.store.list())[0]!
    expect(published.jobID).toBe(original.jobID)
    expect(published.taskKey).toBe(original.taskKey)
    expect(published.attempts).toBe(2)
    expect(published.status).toBe("awaiting_approval")
    expect(published.gate?.pullRequestURL).toContain("/pull/4")
    expect(base.publisher.publishes).toBe(1)
  })

  it("manually recovers an alpha.1 blocked job after its native session was deleted, then retries the same issue", async () => {
    const base = await setup({ execution: "agent", publication: true })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    const { executionHistory: _history, extraAttemptsUsed: _extra, priority: _priority, ...legacy } = original
    const deletedSessionID = "sess_deleted"
    if (!original.capacity || !original.executionRef || !original.workspace || !original.admission) {
      throw new Error("expected a durable alpha.1 execution")
    }
    await base.capacity.markAmbiguous({
      projectKey: "project",
      jobID: original.jobID,
      token: original.capacity.token,
      generation: original.capacity.generation,
    })
    await base.store.replace(
      JobSchema.parse({
        ...legacy,
        status: "blocked",
        revision: original.revision + 1,
        executionRef: { ...original.executionRef, sessionID: deletedSessionID, promptMessageID: undefined, promptRequestID: undefined },
        capacity: { ...original.capacity, state: "ambiguous" },
        blocker: {
          code: "cancel_unconfirmed",
          message: "The execution provider did not confirm cancellation and inactivity is not proven",
          at: Date.now(),
          action: "Inspect the native session before trying again; capacity remains reserved.",
        },
        lastError: "The execution provider did not confirm cancellation",
      }),
    )
    const restarted = await setup({
      execution: "agent",
      source: base.source,
      store: base.store,
      capacity: base.capacity,
      executor: base.executor,
      publisher: base.publisher,
      workspace: base.workspace,
    })
    const normalInspect = restarted.executor.inspect.bind(restarted.executor)
    restarted.executor.inspect = async () => ({
      state: "blocked",
      sessionID: deletedSessionID,
      error: { code: "session_missing", message: "Native session no longer exists" },
    })
    await restarted.engine.tick()
    await expect(restarted.engine.recover(original.jobID)).rejects.toThrow(/blocked/u)
    expect((await base.capacity.snapshot()).ambiguous).toBe(1)

    await restarted.engine.recoverOrphan(original.jobID)
    const recovered = (await base.store.list())[0]!
    expect(recovered.status).toBe("failed")
    expect(recovered.capacity).toBeNull()
    expect(recovered.executionRef).toBeNull()
    expect(recovered.executionHistory).toHaveLength(1)
    expect(recovered.executionHistory[0]?.sessionID).toBe(deletedSessionID)
    expect(recovered.workspace).toEqual(original.workspace)
    expect(recovered.admission).toEqual(original.admission)
    expect(recovered.attempts).toBe(original.attempts)
    expect(recovered.blocker?.code).toBe("manual_orphan_recovery")
    expect((await base.capacity.snapshot()).used).toBe(0)

    restarted.executor.inspect = normalInspect
    restarted.executor.state = { state: "running", sessionID: restarted.executor.sessionID }
    await restarted.engine.retry(original.jobID)
    await restarted.engine.tick()
    const retried = (await base.store.list())[0]!
    expect(retried.jobID).toBe(original.jobID)
    expect(retried.taskKey).toBe(original.taskKey)
    expect(retried.attempts).toBe(original.attempts + 1)
    expect(retried.status).toBe("running")
    expect(base.executor.starts).toBe(2)
  })

  it("retains the execution reference and capacity when orphan confirmation fails", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    await store.mutate(job.jobID, (current) => ({
      ...current,
      status: "blocked",
      blocker: { code: "cancel_unconfirmed", message: "Cancellation was not confirmed", at: Date.now() },
    }))
    executor.orphanError = new Error("connect ECONNREFUSED 127.0.0.1")
    await expect(engine.recoverOrphan(job.jobID)).rejects.toThrow(/could not confirm/u)
    const retained = (await store.list())[0]!
    expect(retained.status).toBe("blocked")
    expect(retained.executionRef?.sessionID).toBe(job.executionRef?.sessionID)
    expect((await capacity.snapshot()).used).toBe(1)
  })

  it("deletes a stale alpha.1 job with a deleted session and capacity, releases only its slot and blocks recreation", async () => {
    const base = await setup({ execution: "agent", publication: true, capacityLimit: 3 })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    if (!original.capacity || !original.executionRef || !original.workspace) throw new Error("expected execution state")
    const deletedSessionID = "sess_deleted_delete"
    await base.capacity.markAmbiguous({
      projectKey: "project",
      jobID: original.jobID,
      token: original.capacity.token,
      generation: original.capacity.generation,
    })
    await base.store.mutate(original.jobID, (current) => ({
      ...current,
      status: "blocked",
      executionRef: { ...current.executionRef!, sessionID: deletedSessionID },
      capacity: current.capacity ? { ...current.capacity, state: "ambiguous" } : null,
    }))
    base.executor.inspect = async () => ({
      state: "blocked",
      sessionID: deletedSessionID,
      error: { code: "session_missing", message: "Native session no longer exists" },
    })
    const other = await base.capacity.acquire({ projectKey: "other", jobID: "other-job" })
    const sameProject = await base.capacity.acquire({ projectKey: "project", jobID: "same-project-job" })
    expect(other).toBeDefined()
    expect(sameProject).toBeDefined()
    await expect(base.engine.deleteJob(original.jobID)).rejects.toThrow(/Administrative override/u)
    const result = await base.engine.deleteJob(original.jobID, true)
    expect(result.removed).toBe(true)
    expect(result.capacityReleased).toBe(true)
    expect(await base.store.list()).toHaveLength(0)
    expect(await base.store.findByTaskKey(original.taskKey)).toBeUndefined()
    expect(await base.store.removalForJob(original.jobID)).toBeDefined()
    const snapshot = await base.capacity.snapshot()
    expect(snapshot.used).toBe(2)
    expect(snapshot.slots.map((slot) => `${slot.projectKey}:${slot.jobID}`).sort()).toEqual([
      "other:other-job",
      "project:same-project-job",
    ])

    const issueIndex = 0
    base.source.issues[issueIndex] = {
      ...base.source.issues[issueIndex]!,
      labels: [...base.source.issues[issueIndex]!.labels, "agent-ready"],
    }
    await base.engine.refresh()
    await base.engine.tick()
    expect(await base.store.list()).toHaveLength(0)
    await base.engine.reEnqueue(original.task.issueNumber)
    const reenqueued = (await base.store.list())[0]!
    expect(reenqueued.taskKey).toBe(original.taskKey)
    expect(reenqueued.status).toBe("queued")
    await base.capacity.release(other!)
    await base.capacity.release(sameProject!)
  })

  it("refuses to delete a running job", async () => {
    const base = await setup({ execution: "agent" })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    await expect(base.engine.deleteJob(job.jobID, true)).rejects.toThrow(/active job/u)
    expect((await base.store.list())[0]?.jobID).toBe(job.jobID)
    expect((await base.capacity.snapshot()).used).toBe(1)
  })

  it("resumes an interrupted job deletion from its durable removal record", async () => {
    const base = await setup({ execution: "agent" })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    if (job.capacity) {
      await base.capacity.release({
        projectKey: "project",
        jobID: job.jobID,
        token: job.capacity.token,
        generation: job.capacity.generation,
      })
    }
    await base.store.mutate(job.jobID, (current) => ({
      ...current,
      status: "failed",
      capacity: null,
      executionRef: null,
      blocker: null,
    }))
    await base.store.markRemoved({
      version: 1,
      jobID: job.jobID,
      taskKey: job.taskKey,
      repository: job.task.repository,
      issueNumber: job.task.issueNumber,
      labels: [],
      reason: "interrupted deletion test",
      removedAt: Date.now(),
    })
    await base.store.remove(job.jobID)
    await base.store.enqueueControl({
      id: "ctl_interrupted_delete",
      action: "cancel",
      jobID: job.jobID,
      at: Date.now(),
      requestedBy: "tui",
    })
    const result = await base.engine.deleteJob(job.jobID, true)
    expect(result.removed).toBe(true)
    expect(await base.store.controls()).toHaveLength(0)
    expect(await base.store.findByTaskKey(job.taskKey)).toBeUndefined()
    expect(await base.store.removalForJob(job.jobID)).toBeDefined()
  })

  it("resets only the current project, preserves other projects, and accepts new work afterwards", async () => {
    const base = await setup({ execution: "agent", schedulerEnabled: false, capacityLimit: 2 })
    const task = issue()
    const current = await base.store.create(
      createJob({
        projectKey: "project",
        issue: task,
        execution: { type: "agent", name: "build" },
        idempotencyKey: `github:${task.repository}#${task.number}`,
        statusLabels: base.config.config.source.status_labels,
        now: Date.now(),
        jobID: "tf_current",
      }),
    )
    const otherStore = new ProjectStore({
      kv: base.kv,
      projectKey: "other",
      lock: new FileMutex(path.join(await temp(), "other-state.lock")),
    })
    const otherJob = await otherStore.create(
      createJob({
        projectKey: "other",
        issue: { ...task, number: task.number + 1, url: `${task.url}-other` },
        execution: { type: "agent", name: "build" },
        idempotencyKey: "github:owner/repo#other",
        statusLabels: base.config.config.source.status_labels,
        now: Date.now(),
        jobID: "tf_other",
      }),
    )
    const otherSlot = await base.capacity.acquire({ projectKey: "other", jobID: otherJob.jobID })
    expect(otherSlot).toBeDefined()
    await base.store.enqueueControl({
      id: "ctl_reset",
      action: "cancel",
      jobID: current.jobID,
      at: Date.now(),
      requestedBy: "tui",
    })
    await base.store.markRemoved({
      version: 1,
      jobID: "tf_removed",
      taskKey: "github:owner/repo#99",
      repository: "owner/repo",
      issueNumber: 99,
      labels: [],
      reason: "stale",
      removedAt: Date.now(),
    })
    await base.store.updateSettings((settings) => ({ ...settings, enabledOverride: false }), "tui")

    const preview = await base.engine.reset(true)
    expect(preview.executed).toBe(false)
    expect(preview.blocked).toEqual([])
    expect(preview.jobs).toHaveLength(1)
    expect(preview.controls).toHaveLength(1)
    expect(preview.tombstones).toHaveLength(1)
    expect(preview.settings).toBe(true)
    expect(preview.automationEnabled).toBe(false)

    const result = await base.engine.reset(false)
    expect(result.executed).toBe(true)
    expect(await base.store.list()).toHaveLength(0)
    expect(await base.store.controls()).toHaveLength(0)
    expect(await base.store.removals()).toHaveLength(0)
    expect(await base.store.hasSettings()).toBe(false)
    expect((await base.capacity.snapshot()).slots.map((slot) => slot.projectKey)).toEqual(["other"])
    expect(await otherStore.list()).toHaveLength(1)

    await base.engine.setEnabled(true)
    await base.engine.tick()
    const restarted = (await base.store.list())[0]!
    expect(restarted.taskKey).toBe(current.taskKey)
    expect(restarted.status).toBe("running")
    expect(base.executor.starts).toBe(1)
    await base.capacity.release(otherSlot!)
  })

  it("refuses a project reset while an execution is running", async () => {
    const base = await setup({ execution: "agent" })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    const preview = await base.engine.reset(true)
    expect(preview.executed).toBe(false)
    expect(preview.blocked.some((reason) => reason.includes("#12") && reason.includes("running"))).toBe(true)
    const result = await base.engine.reset(false)
    expect(result.executed).toBe(false)
    expect((await base.store.list())[0]?.jobID).toBe(job.jobID)
    expect((await base.capacity.snapshot()).used).toBe(1)
  })

  it("reports inconsistent job, capacity and control state without modifying it", async () => {
    const base = await setup({ execution: "agent", capacityLimit: 2 })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    base.executor.orphanError = new Error("Session inventory is unavailable")
    base.executor.inspect = async () => ({
      state: "blocked",
      sessionID: base.executor.sessionID,
      error: { code: "session_missing", message: "Native session no longer exists" },
    })
    await base.engine.tick()
    base.workspace.stateValue = { exists: false, clean: false, headSHA: "", dirtyFiles: [] }
    base.source.loadContextError = new Error("issue #12 is not open")
    const orphan = await base.capacity.acquire({ projectKey: "project", jobID: "orphan-job" })
    expect(orphan).toBeDefined()
    await base.store.enqueueControl({
      id: "ctl_dangling",
      action: "cancel",
      jobID: "missing-job",
      at: Date.now(),
      requestedBy: "tui",
    })
    const danglingIndex = `project/index/${stableHash("github:owner/repo#77", 40)}`
    await base.kv.set(danglingIndex, "missing-job")
    const report = await base.engine.maintenance()
    expect(report.findings.some((finding) => finding.kind === "job" && finding.id === job.jobID && finding.detail.includes("Native session is missing"))).toBe(true)
    expect(report.findings.some((finding) => finding.kind === "job" && finding.id === job.jobID && finding.detail.includes("Worktree is missing"))).toBe(true)
    expect(report.findings.some((finding) => finding.kind === "job" && finding.id === job.jobID && finding.detail.includes("GitHub issue is closed"))).toBe(true)
    expect(report.findings.some((finding) => finding.kind === "capacity" && finding.id === "orphan-job")).toBe(true)
    expect(report.findings.some((finding) => finding.kind === "index" && finding.id === danglingIndex)).toBe(true)
    expect(report.findings.some((finding) => finding.kind === "control" && finding.id === "ctl_dangling")).toBe(true)
    expect(await base.store.controls()).toHaveLength(1)
    expect((await base.capacity.snapshot()).used).toBe(2)

    await base.engine.maintenanceAction({ kind: "index", id: danglingIndex })
    await base.engine.maintenanceAction({ kind: "control", id: "ctl_dangling" })
    await base.engine.maintenanceAction({ kind: "capacity", id: "orphan-job", authorizeAmbiguous: true })
    expect(await base.store.controls()).toHaveLength(0)
    expect(await base.kv.get(danglingIndex)).toBeUndefined()
    expect((await base.capacity.snapshot()).slots.some((slot) => slot.jobID === "orphan-job")).toBe(false)
  })

  it("refuses to recover while the execution is running or cannot be inspected", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    executor.inspect = async () => ({
      state: "blocked",
      sessionID: executor.sessionID,
      error: { code: "outcome_unknown", message: "idle" },
    })
    await engine.tick()
    const jobID = (await store.list())[0]!.jobID
    executor.inspect = async () => ({ state: "running", sessionID: executor.sessionID })
    await expect(engine.recover(jobID)).rejects.toThrow(/running/u)
    expect((await store.list())[0]?.executionRef).not.toBeNull()
    expect((await capacity.snapshot()).ambiguous).toBe(1)

    executor.inspect = async () => {
      throw new Error("provider unavailable")
    }
    await expect(engine.recover(jobID)).rejects.toThrow(/could not verify/u)
    expect((await store.list())[0]?.executionRef).not.toBeNull()
    expect((await capacity.snapshot()).ambiguous).toBe(1)
  })

  it("cancels a blocked idle execution only after inactivity is proven", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    executor.cancelConfirmed = false
    executor.inspect = async () => ({
      state: "blocked",
      sessionID: executor.sessionID,
      error: { code: "outcome_unknown", message: "idle" },
    })
    await engine.tick()
    const jobID = (await store.list())[0]!.jobID
    await engine.cancel(jobID)
    const cancelled = (await store.list())[0]!
    expect(cancelled.status).toBe("cancelled")
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("releases capacity when a failure is proven pre-admission", async () => {
    const executor = new FakeExecutor("agent")
    executor.startError = new PreAdmissionError("Worktree executable policy differs before location activation")
    const { engine, store, capacity, source } = await setup({ execution: "agent", executor })
    await engine.tick()
    const job = (await store.list())[0]!
    expect(job).toMatchObject({ status: "failed", attempts: 0, preparationFailures: 1, capacity: null, executionRef: null })
    expect((await capacity.snapshot()).used).toBe(0)
    expect((await capacity.snapshot()).ambiguous).toBe(0)
    await engine.tick()
    const diagnostics = source.comments.filter(({ marker }) => marker.includes(":blocker:"))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.body).toContain("[launch_failed] Worktree executable policy differs")
    expect(diagnostics[0]?.body).toContain("Capacity reservation: none")
    expect(diagnostics[0]?.body).toContain("Next action:")
  })

  it("refreshes canonical policy only on an explicit local retry at a safe boundary", async () => {
    const policyFiles = { ".opencode/agents/build.md": `100644:${"d".repeat(40)}`, ".flowgraph/development.yaml": `100644:${"e".repeat(40)}` }
    const workspace = new class extends FakeWorkspace {
      capturePolicyFiles = vi.fn(async () => policyFiles)
      syncPolicyFiles = vi.fn(async () => {})
    }()
    const executor = new FakeExecutor("workflow")
    const start = vi.spyOn(executor, "start")
    const { engine, store } = await setup({ execution: "workflow", workspace, executor })
    const configHash = "a".repeat(64)
    executor.context = { agents: { build: "b".repeat(64) }, plugins: {}, configHash }
    executor.startError = new PreAdmissionError("Executable policy required correction")
    await engine.tick()
    const before = (await store.list())[0]!
    expect(before).toMatchObject({ status: "failed", attempts: 0, capacity: null, executionContext: { configHash } })

    const updated = { ...executor.context, agents: { build: "c".repeat(64) }, workflowHash: "new-workflow" }
    executor.context = updated
    executor.startError = undefined
    const request = await engine.requestControl({
      action: "retry", jobID: before.jobID, requestedBy: "server-command", refreshExecutionPolicy: true,
    })
    await engine.tick()
    expect(await engine.controlOutcome(request.id)).toMatchObject({ outcome: "succeeded" })
    expect(workspace.syncPolicyFiles).toHaveBeenCalledOnce()
    expect(workspace.syncPolicyFiles).toHaveBeenCalledWith(before.workspace, true, undefined, policyFiles)
    expect(workspace.syncPolicyFiles.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[1]!)
    expect(await store.get(before.jobID)).toMatchObject({
      status: "running", attempts: 1, workspace: before.workspace, executionContext: { ...updated, policyFiles },
    })
    await expect(engine.retry(before.jobID, false, false, true, true)).rejects.toThrow(/Reconcile active execution/)
    expect(workspace.syncPolicyFiles).toHaveBeenCalledOnce()
    expect(await store.get(before.jobID)).toMatchObject({ executionContext: { ...updated, policyFiles } })
  })

  it("bounds transient provider refusals independently of execution attempts", async () => {
    let now = 100_000
    const executor = new FakeExecutor("workflow")
    executor.startError = new PreAdmissionError("Flowgraph temporarily unavailable")
    const { engine, store } = await setup({ execution: "workflow", executor, now: () => now })
    for (let failure = 1; failure <= 4; failure++) {
      await engine.tick()
      expect((await store.list())[0]).toMatchObject({ attempts: 0, preparationFailures: failure, capacity: null })
      now += 10_000
    }
    expect((await store.list())[0]?.retryAt).toBeUndefined()
    await engine.tick()
    expect(executor.startInputs.map((input) => input.attempt)).toEqual([1, 1, 1, 1])
  })

  it("validates a repaired candidate through full publication and preserves the original evidence", async () => {
    const { engine, store, executor, publisher, workspace } = await setup({ execution: "agent" })
    const previous = "1".repeat(40)
    const replacement = "2".repeat(40)
    workspace.stateValue.headSHA = previous
    publisher.failure = { status: "local_only", error: "Candidate contains a probable secret" }
    await engine.tick()
    executor.state = { state: "completed", summary: "Old evidence", evidence: [{ kind: "note", value: "Only applies to the original commit" }] }
    await engine.tick()
    const blocked = (await store.list())[0]!
    expect(blocked).toMatchObject({ status: "blocked", completion: { headSHA: previous }, capacity: null })

    workspace.stateValue.headSHA = replacement
    publisher.failure = undefined
    await engine.retry(blocked.jobID)
    const reviewed = (await store.list())[0]!
    expect(reviewed).toMatchObject({
      status: "awaiting_approval", attempts: 1, executionRef: blocked.executionRef,
      gate: { remoteHeadSHA: replacement, evidence: [{ kind: "commit", value: replacement }] },
      candidateHistory: [{ completion: { headSHA: previous, summary: "Old evidence" }, publication: blocked.publication }],
    })
    expect(publisher.inputs.at(-1)).toMatchObject({ headSHA: replacement })
    expect(executor.starts).toBe(1)
  })

  it("resumes a scheduled publication retry after restart without another implementation", async () => {
    let now = Date.now()
    const executor = new FakeExecutor("workflow")
    executor.context = { agents: { diagnose: "a".repeat(64) }, plugins: {}, configHash: "b".repeat(64), workflowHash: "workflow" }
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator, now: () => now })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    base.source.links = [{ number: 4, url: "https://github.com/owner/repo/pull/4", state: "open", headSHA: base.workspace.stateValue.headSHA }]
    await base.engine.tick()
    base.executor.state = { state: "completed", summary: "Candidate ready" }
    base.publisher.failure = { status: "failed", error: "GitHub HTTP 502", retryable: true }
    await base.engine.tick()
    const blocked = (await base.store.list())[0]!
    expect(blocked).toMatchObject({ status: "blocked", completion: { failures: 1, retryAt: expect.any(Number) }, capacity: null })

    const restarted = await setup({
      execution: "workflow", validator, now: () => now, source: base.source, store: base.store,
      executor: base.executor, publisher: base.publisher, capacity: base.capacity, workspace: base.workspace,
    })
    base.publisher.failure = undefined
    await restarted.engine.tick()
    expect(base.publisher.publishes).toBe(1)
    expect(validator.starts).toBe(0)
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    now = blocked.completion!.retryAt!
    await restarted.engine.tick()
    expect((await base.store.list())[0]).toMatchObject({ status: "awaiting_approval", attempts: 1 })
    expect(base.publisher.publishes).toBe(2)
    expect(base.executor.starts).toBe(1)
  })

  it("retries a transient review notice without renewing the review or republishing the branch", async () => {
    let now = Date.now()
    const { engine, store, executor, publisher, source } = await setup({ execution: "agent", now: () => now })
    await engine.tick()
    source.upsertError = new GitHubError("GitHub HTTP 429", "rate_limit", true)
    executor.state = { state: "completed" }
    await engine.tick()
    const pending = (await store.list())[0]!
    expect(pending.gate?.noticeFailure).toMatchObject({ attempts: 1, retryAt: expect.any(Number) })
    expect(pending.gate?.commentID).toBeUndefined()
    source.upsertError = undefined
    await engine.tick()
    expect((await store.list())[0]?.gate?.commentID).toBeUndefined()
    now = pending.gate!.noticeFailure!.retryAt!
    await engine.tick()
    expect((await store.list())[0]?.gate).toMatchObject({ id: pending.gate!.id, revision: pending.gate!.revision, commentID: expect.any(Number) })
    expect(publisher.publishes).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it.each(["retry", "human_required", "invalid", "unconfirmed"])("handles the validator's %s outcome without rerunning implementation", async (action) => {
    let now = Date.now()
    const executor = new FakeExecutor("workflow")
    executor.context = { agents: { diagnose: "a".repeat(64) }, plugins: {}, configHash: "b".repeat(64), workflowHash: "workflow" }
    const validator = new FakeExecutor("agent")
    validator.sessionID = "sess_diagnosis"
    const base = await setup({ execution: "workflow", executor, validator, now: () => now })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    executor.state = { state: "completed", runID: executor.runID }
    await base.engine.tick()
    await base.engine.tick()
    const checking = (await base.store.list())[0]!
    expect(checking.blockerValidation).toMatchObject({ sessionID: "sess_diagnosis", attempts: 1 })
    expect(checking.capacity?.state).toBe("active")
    await expect(base.engine.retry(checking.jobID)).rejects.toThrow("independent validator")
    await base.engine.tick()
    expect(validator.submits).toBe(1)

    const restarted = await setup({
      execution: "workflow", executor, validator, now: () => now, source: base.source, store: base.store,
      publisher: base.publisher, capacity: base.capacity, workspace: base.workspace,
    })
    if (action === "unconfirmed") {
      now += 11_000
      await restarted.engine.tick()
      await restarted.engine.tick()
      expect(validator.cancels).toBe(1)
      expect((await base.store.get(checking.jobID))?.capacity?.state).toBe("ambiguous")
      expect(await base.capacity.snapshot()).toMatchObject({ used: 1, ambiguous: 1 })
      await expect(restarted.engine.retry(checking.jobID)).rejects.toThrow("independent validator")
      return
    }
    validator.state = {
      state: "completed",
      summary: action === "invalid" ? "Everything is fine" : JSON.stringify({ action, reason: "Publication recovered", evidence: [] }),
    }
    await restarted.engine.tick()
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed.capacity).toBeNull()
    expect(diagnosed.blockerValidation?.result?.action).toBe(action === "retry" ? "retry" : "human_required")
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)
    expect(executor.starts).toBe(1)
    if (action === "retry") {
      now = diagnosed.completion!.retryAt!
      base.source.links = [{ number: 4, url: "https://github.com/owner/repo/pull/4", state: "open", headSHA: base.workspace.stateValue.headSHA }]
      base.publisher.failure = undefined
      await restarted.engine.tick()
      expect((await base.store.list())[0]).toMatchObject({ status: "awaiting_approval", blocker: null })
      expect(executor.starts).toBe(1)
    }
  })

  it("retries a temporarily unavailable worktree deterministically without starting the validator", async () => {
    let now = Date.now()
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator, now: () => now })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.workspace.stateError = new Error("worktree storage unavailable")
    await base.engine.tick()
    const blocked = (await base.store.list())[0]!
    expect(blocked).toMatchObject({
      status: "blocked", blocker: { code: "workspace_unavailable" }, completion: { retryAt: expect.any(Number) }, capacity: null,
    })
    expect(validator.starts).toBe(0)

    now = blocked.completion!.retryAt!
    base.workspace.stateError = undefined
    base.source.links = [{ number: 4, url: "https://github.com/owner/repo/pull/4", state: "open", headSHA: "1".repeat(40) }]
    await base.engine.tick()
    expect((await base.store.list())[0]).toMatchObject({
      status: "awaiting_approval", completion: { headSHA: "1".repeat(40) },
    })
    expect(validator.starts).toBe(0)
    expect(executor.starts).toBe(1)
  })

  it("starts bounded validation after automatic workspace retries are exhausted and binds the candidate", async () => {
    let now = Date.now()
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator, now: () => now })
    base.workspace.stateValue.headSHA = "3".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.workspace.stateError = new Error("worktree unavailable")
    await base.engine.tick()
    for (let retry = 0; retry < 5; retry++) {
      const current = (await base.store.list())[0]!
      expect(current.completion?.retryAt).toBeDefined()
      now = current.completion!.retryAt!
      await base.engine.tick()
    }
    const exhausted = (await base.store.list())[0]!
    expect(exhausted).toMatchObject({ status: "blocked", blocker: { code: "workspace_unavailable" } })
    expect(exhausted.completion?.retryAt).toBeUndefined()
    expect(validator.starts).toBe(0)

    base.workspace.stateError = undefined
    await base.engine.tick()
    const checking = (await base.store.list())[0]!
    expect(checking.completion?.headSHA).toBe("3".repeat(40))
    expect(checking.blockerValidation).toMatchObject({ headSHA: "3".repeat(40), attempts: 1 })
    expect(checking.capacity?.state).toBe("active")
    expect(validator.starts).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it("validates a non-retryable GitHub state blocker from durable identity and retries publication only", async () => {
    let now = Date.now()
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator, now: () => now })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    base.source.issueStateError = new Error("GitHub API unavailable")
    base.source.loadContextError = new Error("issue content unavailable")
    executor.state = { state: "completed", runID: executor.runID }
    await base.engine.tick()
    const blocked = (await base.store.list())[0]!
    expect(blocked).toMatchObject({ status: "blocked", blocker: { code: "external_state_unavailable" }, capacity: null })
    expect(validator.starts).toBe(0)

    base.source.issueStateError = undefined
    await base.engine.tick()
    expect(validator.starts).toBe(1)
    expect((await base.store.list())[0]?.completion?.headSHA).toBe("1".repeat(40))
    validator.state = {
      state: "completed",
      summary: JSON.stringify({ action: "retry", reason: "GitHub is reachable again", evidence: ["checked the worktree"] }),
    }
    await base.engine.tick()
    expect(validator.submits).toBe(1)
    expect(validator.submitInputs[0]?.prompt).toContain("publication_precheck")
    expect(validator.submitInputs[0]?.prompt).not.toContain("Please fix it.")
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed).toMatchObject({
      blockerValidation: { result: { action: "retry", reason: "GitHub is reachable again" } },
      capacity: null, attempts: 1,
    })

    now = diagnosed.completion!.retryAt!
    base.source.links = [{ number: 4, url: "https://github.com/owner/repo/pull/4", state: "open", headSHA: "1".repeat(40) }]
    await base.engine.tick()
    expect((await base.store.list())[0]).toMatchObject({ status: "awaiting_approval", blocker: null })
    expect(executor.starts).toBe(1)
    expect(validator.starts).toBe(1)
    expect(base.workspace.prepareInputs).toHaveLength(1)
  })

  it.each([
    "Candidate contains a probable secret",
    "Candidate commit is not a fast-forward of the remote base branch; merge conflict",
  ])("refuses autonomous validation for a permanent blocker: %s", async (message) => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const kv = new CountingKV()
    const base = await setup({ execution: "workflow", executor, validator, kv })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: message }
    await base.engine.tick()
    expect((await base.store.list())[0]).toMatchObject({ status: "blocked", blocker: { code: "publication_failed" } })
    await base.engine.tick()
    const refused = (await base.store.list())[0]!
    expect(refused.blockerValidation).toBeUndefined()
    expect(refused.blocker?.action).toContain("Independent validation was refused")
    expect(refused.blocker?.action).toContain(
      message.includes("probable secret")
        ? "Rotate any confirmed credential and remove it from the entire outgoing history before retrying."
        : "Resolve the publication failure, then retry the saved candidate.",
    )
    expect(validator.starts).toBe(0)
    expect(executor.starts).toBe(1)
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    const diagnostics = base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.body).toContain("Independent validation was refused")
    expect(diagnostics[0]?.body).toContain(
      message.includes("probable secret")
        ? "Rotate any confirmed credential and remove it from the entire outgoing history before retrying."
        : "Resolve the publication failure, then retry the saved candidate.",
    )
    const writes = kv.jobWrites()
    await base.engine.tick()
    const stillRefused = (await base.store.list())[0]!
    expect(stillRefused.blocker?.action?.match(/Independent validation was refused/gu)).toHaveLength(1)
    expect(base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))).toHaveLength(1)
    expect(kv.jobWrites()).toBe(writes)
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
  })

  it("never publishes when the candidate changes during validation", async () => {
    let now = Date.now()
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator, now: () => now })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    expect(validator.starts).toBe(1)

    base.workspace.stateValue.headSHA = "2".repeat(40)
    validator.state = { state: "completed", summary: JSON.stringify({ action: "retry", reason: "Retry the saved candidate", evidence: [] }) }
    await base.engine.tick()
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed.completion?.retryAt).toBeDefined()
    const publishes = base.publisher.publishes
    now = diagnosed.completion!.retryAt!
    await base.engine.tick()
    const changed = (await base.store.list())[0]!
    expect(changed.blocker?.code).toBe("publication_head_changed")
    expect(base.publisher.publishes).toBe(publishes)
    expect(executor.starts).toBe(1)
    expect(changed.capacity).toBeNull()
  })

  it("exhausts the per-candidate validator budget and reports why recovery stopped", async () => {
    let now = Date.now()
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const kv = new CountingKV()
    const base = await setup({ execution: "workflow", executor, validator, now: () => now, kv })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    expect(validator.starts).toBe(1)
    validator.state = { state: "completed", summary: JSON.stringify({ action: "retry", reason: "Publication recovered", evidence: [] }) }
    await base.engine.tick()
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed.blockerValidation?.result?.action).toBe("retry")

    now = diagnosed.completion!.retryAt! + 2_000
    await base.engine.tick()
    expect((await base.store.list())[0]).toMatchObject({ status: "blocked", blocker: { code: "publication_failed" }, completion: { retryAt: undefined } })
    await base.engine.tick()
    const exhausted = (await base.store.list())[0]!
    expect(exhausted.blocker?.action).toContain("Independent validation budget is exhausted after 1 of 1 attempts")
    expect(exhausted.blocker?.action).toContain("Resolve the publication failure, then retry the saved candidate.")
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)
    expect(executor.starts).toBe(1)
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    const diagnostics = base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.body).toContain("budget is exhausted")
    expect(diagnostics[0]?.body).toContain("Resolve the publication failure, then retry the saved candidate.")
    expect(diagnostics[0]?.body).toContain("Independent validation: retry.")
    const writes = kv.jobWrites()
    await base.engine.tick()
    const stillExhausted = (await base.store.list())[0]!
    expect(stillExhausted.blocker?.action?.match(/Independent validation budget is exhausted/gu)).toHaveLength(1)
    expect(base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))).toHaveLength(1)
    expect(kv.jobWrites()).toBe(writes)
  })

  it("publishes one redacted human-required diagnostic and never starts another validator", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    validator.state = {
      state: "completed",
      summary: JSON.stringify({
        action: "human_required",
        reason: "Rotate token=supersecretvalue before retrying",
        evidence: ["worktree still has the saved commit"],
      }),
    }
    await base.engine.tick()
    const human = (await base.store.list())[0]!
    expect(human).toMatchObject({
      status: "blocked",
      blockerValidation: { result: { action: "human_required" } },
      completion: { headSHA: "1".repeat(40), summary: expect.any(String) },
      capacity: null,
    })
    await base.engine.tick()
    const diagnostics = base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.body).toContain("Independent validation: human_required.")
    expect(diagnostics[0]?.body).toContain("Rotate token=[redacted]")
    expect(diagnostics[0]?.body).not.toContain("supersecretvalue")
    expect(diagnostics[0]?.body).toContain("requires maintainer action")
    await base.engine.tick()
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it("downgrades a validator retry to human_required when the saved candidate changed", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    await base.engine.tick()
    const pending = (await base.store.list())[0]!
    expect(pending.blockerValidation).toMatchObject({ attempts: 1, headSHA: "1".repeat(40) })
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)

    await base.store.mutate(pending.jobID, (current) => ({
      ...current,
      completion: { ...current.completion!, headSHA: "2".repeat(40) },
    }))
    validator.state = {
      state: "completed",
      summary: JSON.stringify({ action: "retry", reason: "Retry the saved candidate", evidence: ["checked the worktree"] }),
    }
    await base.engine.tick()
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed.blockerValidation?.result).toMatchObject({
      action: "human_required",
      reason: expect.stringContaining("saved candidate changed"),
      evidence: ["checked the worktree"],
    })
    expect(diagnosed.completion?.retryAt).toBeUndefined()
    expect(diagnosed.capacity).toBeNull()
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    const publishes = base.publisher.publishes
    await base.engine.tick()
    expect(base.publisher.publishes).toBe(publishes)
    expect(validator.starts).toBe(1)
    expect(executor.starts).toBe(1)
    expect((await base.store.list())[0]?.blocker?.action).toContain("saved candidate changed")
  })

  it("downgrades a validator retry to human_required when validator capacity is ambiguous", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    await base.engine.tick()
    const pending = (await base.store.list())[0]!
    expect(pending.capacity?.state).toBe("active")
    await base.capacity.markAmbiguous({
      projectKey: "project",
      jobID: pending.jobID,
      token: pending.capacity!.token,
      generation: pending.capacity!.generation,
    })
    await base.store.mutate(pending.jobID, (current) => ({
      ...current,
      capacity: current.capacity ? { ...current.capacity, state: "ambiguous" } : null,
    }))
    validator.state = {
      state: "completed",
      summary: JSON.stringify({ action: "retry", reason: "GitHub is reachable again", evidence: [] }),
    }
    await base.engine.tick()
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed.blockerValidation?.result).toMatchObject({
      action: "human_required",
      reason: expect.stringContaining("Capacity is ambiguous"),
    })
    expect(diagnosed.completion?.retryAt).toBeUndefined()
    expect(diagnosed.capacity).toBeNull()
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0, ambiguous: 0 })
    const publishes = base.publisher.publishes
    await base.engine.tick()
    expect(base.publisher.publishes).toBe(publishes)
    expect(validator.starts).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it("downgrades a validator retry when the blocker becomes permanent during validation", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    await base.engine.tick()
    const pending = (await base.store.list())[0]!
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)

    await base.store.mutate(pending.jobID, (current) => ({
      ...current,
      blocker: {
        ...current.blocker!,
        message: "Candidate contains a probable secret",
        action: "Inspect the flagged object locally and remove it from the entire outgoing history before retrying.",
      },
    }))
    validator.state = {
      state: "completed",
      summary: JSON.stringify({ action: "retry", reason: "The commit looks publishable", evidence: [] }),
    }
    await base.engine.tick()
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed.blockerValidation?.result).toMatchObject({
      action: "human_required",
      reason: expect.stringContaining("artifact or history problem"),
    })
    expect(diagnosed.completion?.retryAt).toBeUndefined()
    expect(diagnosed.capacity).toBeNull()
    const publishes = base.publisher.publishes
    await base.engine.tick()
    expect(base.publisher.publishes).toBe(publishes)
    expect(validator.starts).toBe(1)
    expect((await base.store.list())[0]?.blocker?.action).toContain("Independent validation requires maintainer action")
    expect((await base.store.list())[0]?.blocker?.action).toContain("Recovery was refused: This blocker describes an artifact or history problem")
  })

  it("refuses to start validation when the worktree HEAD no longer matches the saved candidate", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    base.workspace.stateValue.headSHA = "2".repeat(40)
    await base.engine.tick()
    const refused = (await base.store.list())[0]!
    expect(refused.blockerValidation).toBeUndefined()
    expect(refused.blocker?.action).toContain("worktree HEAD no longer matches the saved candidate")
    expect(refused.blocker?.action).toContain("Resolve the publication failure, then retry the saved candidate.")
    expect(refused.capacity).toBeNull()
    expect(validator.starts).toBe(0)
    expect(executor.starts).toBe(1)
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    await base.engine.tick()
    const diagnostics = base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.body).toContain("worktree HEAD no longer matches the saved candidate")
    expect(diagnostics[0]?.body).toContain("Resolve the publication failure, then retry the saved candidate.")
  })

  it("reports an unavailable pinned validator agent without starting a session", async () => {
    const executor = new FakeExecutor("workflow")
    executor.context = {
      agents: { development: "a".repeat(64) },
      plugins: {},
      configHash: "b".repeat(64),
      workflowHash: "workflow",
    }
    const validator = new FakeExecutor("agent")
    const kv = new CountingKV()
    const base = await setup({ execution: "workflow", executor, validator, kv })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    const refused = (await base.store.list())[0]!
    expect(refused.blockerValidation).toBeUndefined()
    expect(refused.blocker?.action).toContain("Independent validation is unavailable")
    expect(refused.blocker?.action).toContain("Resolve the publication failure, then retry the saved candidate.")
    expect(refused.capacity).toBeNull()
    expect(validator.starts).toBe(0)
    expect(executor.starts).toBe(1)
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    const writes = kv.jobWrites()
    await base.engine.tick()
    const diagnostics = base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.body).toContain("Independent validation is unavailable")
    expect(diagnostics[0]?.body).toContain("Resolve the publication failure, then retry the saved candidate.")
    expect(kv.jobWrites()).toBe(writes)
  })

  it("backs off before a second validator attempt and resets the budget when the candidate changes", async () => {
    let now = Date.now()
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator, validatorMaxAttempts: 2, now: () => now })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    await base.engine.tick()
    validator.state = { state: "completed", summary: JSON.stringify({ action: "retry", reason: "Publication recovered", evidence: [] }) }
    await base.engine.tick()
    const diagnosed = (await base.store.list())[0]!
    expect(diagnosed.blockerValidation).toMatchObject({ attempts: 1, result: { action: "retry" } })
    const nextAttemptAt = diagnosed.blockerValidation!.nextAttemptAt!
    expect(nextAttemptAt).toBeGreaterThan(diagnosed.completion!.retryAt!)

    now = diagnosed.completion!.retryAt!
    await base.engine.tick()
    expect((await base.store.list())[0]?.completion?.retryAt).toBeUndefined()
    await base.engine.tick()
    expect(validator.starts).toBe(1)
    expect((await base.store.list())[0]?.blockerValidation).toMatchObject({ attempts: 1 })

    now = nextAttemptAt
    await base.engine.tick()
    const second = (await base.store.list())[0]!
    expect(second.blockerValidation).toMatchObject({ attempts: 2, headSHA: "1".repeat(40) })
    expect(second.capacity?.state).toBe("active")
    expect(validator.starts).toBe(2)

    await base.engine.tick()
    validator.state = { state: "completed", summary: JSON.stringify({ action: "retry", reason: "Publication recovered again", evidence: [] }) }
    await base.engine.tick()
    const secondDiagnosed = (await base.store.list())[0]!
    expect(secondDiagnosed.blockerValidation).toMatchObject({ attempts: 2, result: { action: "retry" } })
    now = secondDiagnosed.completion!.retryAt!
    await base.engine.tick()
    expect((await base.store.list())[0]?.completion?.retryAt).toBeUndefined()
    expect(validator.starts).toBe(2)

    base.workspace.stateValue.headSHA = "2".repeat(40)
    await base.store.mutate(secondDiagnosed.jobID, (current) => ({
      ...current,
      completion: { ...current.completion!, headSHA: "2".repeat(40) },
    }))
    await base.engine.tick()
    const reset = (await base.store.list())[0]!
    expect(reset.blockerValidation).toMatchObject({ attempts: 1, headSHA: "2".repeat(40) })
    expect(reset.capacity?.state).toBe("active")
    expect(validator.starts).toBe(3)
    expect(executor.starts).toBe(1)
  })

  it("does not start a validator while paused or while capacity is unavailable", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()

    await base.engine.setPaused(true)
    await base.engine.tick()
    expect(validator.starts).toBe(0)
    await base.engine.setPaused(false)
    const held = await base.capacity.acquire({ projectKey: "project", jobID: "held-by-other-work" })
    expect(held).toBeDefined()
    await base.engine.tick()
    expect(validator.starts).toBe(0)
    await base.capacity.release(held!)
    await base.engine.tick()
    expect(validator.starts).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it("reconciles a pending validator after restart without duplicating its session or prompt", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    validator.sessionID = "sess_restart_validation"
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    expect(validator.starts).toBe(1)
    await base.engine.tick()
    expect(validator.submits).toBe(1)

    const restarted = await setup({
      execution: "workflow", executor, validator, source: base.source, store: base.store,
      publisher: base.publisher, capacity: base.capacity, workspace: base.workspace,
    })
    await restarted.engine.tick()
    await restarted.engine.tick()
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)
    validator.state = { state: "completed", summary: JSON.stringify({ action: "retry", reason: "Recovered", evidence: [] }) }
    await restarted.engine.tick()
    expect((await base.store.list())[0]?.blockerValidation?.result?.action).toBe("retry")
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)
  })

  it("ignores a delayed validator completion after a newer attempt and reservation exist", async () => {
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator })
    base.workspace.stateValue.headSHA = "1".repeat(40)
    await base.engine.tick()
    executor.state = { state: "completed", runID: executor.runID }
    base.publisher.failure = { status: "failed", error: "GitHub unavailable after a retry" }
    await base.engine.tick()
    await base.engine.tick()
    const pending = (await base.store.list())[0]!
    expect(pending.blockerValidation).toMatchObject({ attempts: 1 })
    expect(pending.capacity?.state).toBe("active")
    const oldReservation = pending.capacity!

    let replacement: Awaited<ReturnType<typeof base.capacity.acquire>>
    let delayed = false
    const original = validator.inspect.bind(validator)
    validator.inspect = async (input) => {
      if (delayed) return await original(input)
      delayed = true
      // Another scheduler finishes attempt 1 and starts attempt 2 while this
      // observation is delayed between inspection and completion.
      expect(await base.capacity.release({
        projectKey: "project",
        jobID: pending.jobID,
        token: oldReservation.token,
        generation: oldReservation.generation,
      })).toBe(true)
      replacement = await base.capacity.acquire({ projectKey: "project", jobID: pending.jobID, state: "active" })
      expect(replacement).toBeDefined()
      await base.store.mutate(pending.jobID, (current) => ({
        ...current,
        capacity: replacement
          ? { token: replacement.token, generation: replacement.generation, state: replacement.state }
          : null,
        blockerValidation: {
          ...current.blockerValidation!,
          attempts: current.blockerValidation!.attempts + 1,
          sessionID: "sess_replacement",
          promptMessageID: "msg_replacement",
        },
      }))
      return { state: "completed", summary: JSON.stringify({ action: "retry", reason: "Stale diagnosis", evidence: [] }) }
    }
    await base.engine.tick()

    const after = (await base.store.get(pending.jobID))!
    expect(after.blockerValidation).toMatchObject({
      attempts: 2,
      sessionID: "sess_replacement",
      promptMessageID: "msg_replacement",
    })
    expect(after.blockerValidation?.result).toBeUndefined()
    expect(after.capacity).toEqual({ token: replacement!.token, generation: replacement!.generation, state: "active" })
    expect(after.completion?.retryAt).toBeUndefined()
    expect(after.blocker?.action).not.toContain("Stale diagnosis")
    expect(await base.capacity.snapshot()).toMatchObject({ used: 1, slots: [{ token: replacement!.token }] })
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)
    expect(executor.starts).toBe(1)

    // The newer attempt still finishes normally and releases its own reservation.
    validator.state = { state: "completed", summary: JSON.stringify({ action: "retry", reason: "Fresh diagnosis", evidence: [] }) }
    await base.engine.tick()
    const finished = (await base.store.get(pending.jobID))!
    expect(finished.blockerValidation).toMatchObject({ attempts: 2, result: { action: "retry", reason: "Fresh diagnosis" } })
    expect(finished.capacity).toBeNull()
    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    expect(validator.starts).toBe(1)
    expect(validator.submits).toBe(1)
  })

  it("reconciles an externally merged PR during saved rework without executing or publishing again", async () => {
    const base = await setup({ execution: "workflow", publication: true })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    base.executor.state = { state: "completed", runID: original.executionRef?.runID, summary: "First implementation" }
    await base.engine.tick()
    const pending = (await base.store.list())[0]!
    expect(pending.status).toBe("awaiting_approval")
    base.source.links = [{ number: 4, url: pending.gate!.pullRequestURL!, state: "merged", headSHA: pending.gate!.remoteHeadSHA }]
    base.source.issueState = "closed"
    await base.store.mutate(original.jobID, (job) => ({
      ...job,
      status: "blocked",
      gate: { ...job.gate!, status: "changes_requested" },
      completion: { summary: "New local changes", evidence: [], headSHA: "local-rework" },
      blocker: { code: "publication_failed", at: 1, message: "Candidate commit is not a fast-forward of the remote base branch" },
    }))
    const restarted = await setup({ execution: "workflow", publication: true, source: base.source, store: base.store,
      executor: base.executor, capacity: base.capacity, workspace: base.workspace, publisher: base.publisher })
    await restarted.engine.tick()
    await restarted.engine.tick()
    expect(await base.store.get(original.jobID)).toMatchObject({
      status: "completed", workspace: original.workspace, executionRef: pending.executionRef,
      gate: { status: "stale" }, completion: { headSHA: "local-rework" }, capacity: null,
      externalOutcome: { kind: "merged", message: expect.stringContaining("merged externally") },
    })
    expect(base.executor.starts).toBe(1)
    expect(base.executor.cancels).toBe(0)
    expect(base.publisher.publishes).toBe(1)
    expect(base.source.comments.find(({ marker }) => marker.includes(":result:"))?.body).toContain("merged externally")
  })

  it("blocks a closed unmerged review PR and preserves its publication candidate", async () => {
    let now = Date.now()
    const { engine, store, source, executor, publisher } = await setup({ execution: "agent", publication: true, now: () => now })
    await engine.tick()
    executor.state = { state: "completed", summary: "Committed changes" }
    await engine.tick()
    const job = (await store.list())[0]!
    expect(job.status).toBe("awaiting_approval")
    source.links = [{ number: 4, url: job.gate!.pullRequestURL!, state: "closed", headSHA: job.gate!.remoteHeadSHA }]
    now += 31_000
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({
      status: "blocked", gate: { status: "stale" }, blocker: { code: "review_artifact_changed" }, completion: { headSHA: "abc123" },
    })
    expect(publisher.publishes).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it("keeps capacity when a closed issue has a potentially active execution", async () => {
    const { engine, source, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    source.issueState = "closed"
    executor.cancelConfirmed = false
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "blocked", blocker: { code: "cancel_unconfirmed" } })
    expect((await capacity.snapshot()).ambiguous).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it("keeps ambiguous capacity when session creation was attempted", async () => {
    const executor = new FakeExecutor("agent")
    executor.startError = new Error("response lost after session creation")
    const { engine, store, capacity } = await setup({ execution: "agent", executor })
    await engine.tick()
    expect((await store.list())[0]?.status).toBe("blocked")
    expect((await capacity.snapshot()).ambiguous).toBe(1)
  })

  it("allows one explicit extra attempt without resetting the attempt counter", async () => {
    const { engine, executor, store, config, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    if (job.capacity) {
      await capacity.release({
        projectKey: "project",
        jobID: job.jobID,
        token: job.capacity.token,
        generation: job.capacity.generation,
      })
    }
    await store.mutate(job.jobID, (current) => ({
      ...current,
      status: "failed",
      capacity: null,
      executionRef: null,
      attempts: config.config.limits.max_attempts,
      blocker: null,
    }))
    await expect(engine.retry(job.jobID)).rejects.toThrow(/Attempt limit/u)
    await engine.retry(job.jobID, true)
    const queued = (await store.list())[0]!
    expect(queued.status).toBe("queued")
    expect(queued.attempts).toBe(config.config.limits.max_attempts)
    expect(queued.extraAttemptsUsed).toBe(1)
    await engine.tick()
    expect(executor.starts).toBe(2)
    expect((await store.list())[0]?.attempts).toBe(config.config.limits.max_attempts + 1)
    await store.mutate(job.jobID, (current) => ({ ...current, status: "failed", capacity: null, executionRef: null }))
    await expect(engine.retry(job.jobID, true)).rejects.toThrow(/already used/u)
  })

  it("dispatches a retried admitted job even after its ready label was consumed", async () => {
    const { engine, executor, source, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    expect(source.issues[0]?.labels).not.toContain("agent-ready")
    const job = (await store.list())[0]!
    if (job.capacity) {
      await capacity.release({
        projectKey: "project",
        jobID: job.jobID,
        token: job.capacity.token,
        generation: job.capacity.generation,
      })
    }
    await store.mutate(job.jobID, (current) => ({
      ...current,
      status: "failed",
      capacity: null,
      executionRef: null,
      blocker: null,
    }))
    await engine.retry(job.jobID)
    await engine.tick()
    expect(executor.starts).toBe(2)
    expect((await store.list())[0]?.status).toBe("running")
  })

  it("retains capacity when cancellation times out or fails", async () => {
    const first = await setup({ execution: "agent" })
    await first.engine.tick()
    first.executor.cancelConfirmed = false
    const job = (await first.store.list())[0]!
    await first.store.mutate(job.jobID, (current) => ({ ...current, startedAt: Date.now() - 7_200_000 }))
    await first.engine.tick()
    expect((await first.engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await first.capacity.snapshot()).ambiguous).toBe(1)

    const second = await setup({ execution: "agent" })
    await second.engine.tick()
    second.executor.cancelConfirmed = false
    await second.engine.cancel((await second.store.list())[0]!.jobID)
    expect((await second.engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await second.capacity.snapshot()).used).toBe(1)
  })

  it("releases capacity after confirmed cancellation", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    await engine.cancel((await store.list())[0]!.jobID)
    expect(executor.cancels).toBe(1)
    expect((await engine.snapshot()).jobs[0]?.status).toBe("cancelled")
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("inspects a timed-out execution before cancelling and reconciles its real outcome", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    await store.mutate(job.jobID, (current) => ({ ...current, startedAt: Date.now() - 7_200_000 }))
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "finished late", evidence: [] }
    await engine.tick()
    expect(executor.cancels).toBe(0)
    const after = (await store.list())[0]!
    expect(after.status).toBe("awaiting_approval")
    expect(after.cancellation).toBeNull()
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("issues one durable timeout cancellation and keeps reconciling until it lands", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    await store.mutate(job.jobID, (current) => ({ ...current, startedAt: Date.now() - 7_200_000 }))
    executor.cancelConfirmed = false
    await engine.tick()
    expect(executor.cancels).toBe(1)
    const blocked = (await store.list())[0]!
    expect(blocked.status).toBe("blocked")
    expect(blocked.cancellation?.state).toBe("requested")
    expect(blocked.cancellation?.attempt).toBe(blocked.attempts)
    expect(blocked.capacity?.state).toBe("ambiguous")
    await engine.tick()
    await engine.tick()
    // No duplicate cancellation request while the provider reconciliation window is open.
    expect(executor.cancels).toBe(1)
    executor.state = { state: "cancelled", sessionID: executor.sessionID }
    await engine.tick()
    const reconciled = (await store.list())[0]!
    expect(reconciled.status).toBe("cancelled")
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("uses the verified Flowgraph budget after a wait or node retry extension", async () => {
    const { engine, executor, store } = await setup({ execution: "workflow", publication: false })
    await engine.tick()
    const job = (await store.list())[0]!
    await store.mutate(job.jobID, (current) => ({ ...current, startedAt: Date.now() - 7_200_000 }))
    executor.state = {
      state: "running", runID: executor.runID,
      workflowExecution: { elapsedMs: 3_900_000, budgetMs: 4_200_000 },
    }
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "running", executionRef: { runID: executor.runID } })
    expect(executor.cancels).toBe(0)
    executor.state = { ...executor.state, workflowExecution: { elapsedMs: 4_250_000, budgetMs: 4_200_000 } }
    await engine.tick()
    expect(executor.cancels).toBe(1)
  })

  it("releases capacity for a verified stopped recovery checkpoint and resumes it only on request", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "workflow", publication: false })
    await engine.tick()
    const job = (await store.list())[0]!
    executor.state = {
      state: "blocked", runID: executor.runID, runRevision: 7, interruptedRevision: 7,
      resumable: true, inactive: true, error: { code: "recovery", message: "Retry requires confirmation" },
    }
    await engine.tick()
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "blocked", capacity: null, blocker: { code: "recovery" } })
    expect((await capacity.snapshot()).used).toBe(0)
    expect(executor.resumes).toBe(0)
    await engine.resumeWorkflow(job.jobID)
    expect(executor.lastResume).toEqual({ runID: executor.runID, interruptedRevision: 7 })
    expect(executor.starts).toBe(1)
  })

  it("blocks on a deleted native session after timeout and allows orphan recovery and retry", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    await store.mutate(job.jobID, (current) => ({ ...current, startedAt: Date.now() - 7_200_000, executionRef: { ...current.executionRef!, promptMessageID: undefined } }))
    executor.inspect = async () => ({
      state: "blocked",
      sessionID: "sess_deleted",
      error: { code: "session_missing", message: "Native session no longer exists" },
    })
    await engine.tick()
    const blocked = (await store.list())[0]!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("timeout_session_missing")
    expect(blocked.capacity).not.toBeNull()
    await engine.recoverOrphan(blocked.jobID)
    const recovered = (await store.list())[0]!
    expect(recovered.status).toBe("failed")
    expect(recovered.capacity).toBeNull()
    expect(recovered.cancellation).toBeNull()
    expect((await capacity.snapshot()).used).toBe(0)
    await engine.retry(recovered.jobID)
    await engine.tick()
    expect((await store.list())[0]?.status).toBe("running")
  })

  it("never treats an unavailable capacity snapshot as proof that capacity was released", async () => {
    const root = path.join(await temp(), "capacity")
    const inner = new CapacityManager(1, root)
    let unavailable = false
    const broken: CapacityPort = {
      acquire: (input) => inner.acquire(input),
      heartbeat: (slot) => inner.heartbeat(slot),
      markAmbiguous: (slot) => inner.markAmbiguous(slot),
      release: async (slot) => {
        if (unavailable) throw new Error("capacity storage unavailable")
        return inner.release(slot)
      },
      snapshot: async () => {
        if (unavailable) throw new Error("capacity storage unavailable")
        return inner.snapshot()
      },
    }
    const { engine, executor, publisher, store } = await setup({ execution: "agent", capacity: broken })
    await engine.tick()
    const job = (await store.list())[0]!
    expect(job.capacity).not.toBeNull()
    unavailable = true
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    const blocked = (await store.list())[0]!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("capacity_release_unconfirmed")
    expect(blocked.capacity?.token).toBe(job.capacity?.token)
    await engine.tick()
    expect(publisher.publishes).toBe(1)
    // The real slot still exists; nothing was silently freed.
    expect((await inner.snapshot()).used).toBe(1)
  })

  it("finishes an interrupted deletion before reconciling or dispatching the retained job", async () => {
    const { engine, executor, store, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    expect(executor.starts).toBe(1)
    // Simulate a crash after the tombstone was written but before the record was removed.
    await store.markRemoved({
      version: 1,
      jobID: job.jobID,
      taskKey: job.taskKey,
      repository: job.task.repository,
      issueNumber: job.task.issueNumber,
      labels: [],
      reason: "interrupted deletion",
      removedAt: Date.now(),
    })
    await store.mutate(job.jobID, (current) => ({
      ...current,
      status: "failed",
      executionRef: null,
      blocker: null,
    }))
    await engine.tick()
    expect(await store.list()).toHaveLength(0)
    expect(await store.findByTaskKey(job.taskKey)).toBeUndefined()
    expect((await capacity.snapshot()).used).toBe(0)
    expect(executor.starts).toBe(1)
    // The tombstone prevents the still-ready issue from being recreated.
    await engine.refresh()
    await engine.tick()
    expect(await store.list()).toHaveLength(0)
  })

  it("isolates a failing job so another job still reconciles", async () => {
    const source = new FakeSource(issue())
    source.issues.push({
      ...issue(),
      number: 13,
      title: "Second job",
      url: "https://github.com/owner/repo/issues/13",
    })
    const { engine, executor, store } = await setup({
      execution: "agent",
      publication: false,
      source,
      capacityLimit: 2,
      concurrency: 2,
    })
    await engine.tick()
    const jobs = await store.list()
    expect(jobs).toHaveLength(2)
    const [first, second] = jobs
    const mutate = store.mutate.bind(store)
    store.mutate = async (jobID, mutation) => {
      if (jobID === first!.jobID) throw new Error("unexpected state write failure")
      return await mutate(jobID, mutation)
    }
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    try {
      await engine.tick()
    } finally {
      store.mutate = mutate
    }
    const after = await store.list()
    const untouched = after.find((item) => item.jobID === first!.jobID)!
    const reconciled = after.find((item) => item.jobID === second!.jobID)!
    expect(reconciled.status).toBe("blocked")
    expect(untouched.status).toBe("running")
    expect((await engine.snapshot()).warnings.some((warning) => warning.includes("reconciliation failed"))).toBe(true)
  })

  it("explains why a queued job is waiting and which job holds capacity", async () => {
    const source = new FakeSource(issue())
    source.issues.push({
      ...issue(),
      number: 14,
      title: "Waiting job",
      url: "https://github.com/owner/repo/issues/14",
    })
    const { engine } = await setup({ execution: "agent", source })
    await engine.tick()
    const jobs = (await engine.snapshot()).jobs
    const waiting = jobs.find((job) => job.task.issueNumber === 14)!
    expect(waiting.status).toBe("queued")
    expect(waiting.queueReason).toBe("Waiting for capacity held by running issue #12")
  })

  it("persists refused and succeeded outcomes for control requests", async () => {
    const { engine, store } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    const refused = await engine.requestControl({ action: "recover", jobID: job.jobID, requestedBy: "tui" })
    await engine.tick()
    const refusedOutcome = await engine.controlOutcome(refused.id)
    expect(refusedOutcome.outcome).toBe("refused")
    expect(refusedOutcome.message).toMatch(/Execution is running/u)
    const retried = await engine.requestControl({ action: "cancel", jobID: job.jobID, requestedBy: "tui" })
    await engine.tick()
    expect((await engine.controlOutcome(retried.id)).outcome).toBe("succeeded")
  })

  it("retains capacity for lost native prompt and Flowgraph start responses", async () => {
    const nativeExecutor = new FakeExecutor("agent")
    nativeExecutor.submitError = new Error("response lost after admission")
    const native = await setup({ execution: "agent", executor: nativeExecutor })
    await native.engine.tick()
    expect((await native.engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await native.capacity.snapshot()).ambiguous).toBe(1)

    const workflowExecutor = new FakeExecutor("workflow")
    workflowExecutor.startError = new Error("response lost after admission")
    const workflow = await setup({ execution: "workflow", executor: workflowExecutor })
    await workflow.engine.tick()
    expect((await workflow.engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await workflow.capacity.snapshot()).ambiguous).toBe(1)
  })

  it("retains capacity and never automatically replays an ambiguous approval response", async () => {
    const { engine, source, executor, capacity } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    source.decisions = [
      {
        id: 95,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    executor.state = { state: "running", runID: executor.runID, runRevision: 3 }
    executor.respondError = new Error("response lost after admission")
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await engine.snapshot()).jobs[0]?.blocker?.code).toBe("decision_forward_ambiguous")
    expect((await capacity.snapshot()).ambiguous).toBe(1)
    await engine.tick()
    expect(executor.responds).toHaveLength(1)
  })

  it("reconciles an admitted decision after a crash without releasing capacity or replaying", async () => {
    const { engine, source, executor, capacity, store } = await setup({ execution: "agent" })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    const waiting = (await store.list())[0]!
    const slot = await capacity.acquire({ projectKey: "project", jobID: waiting.jobID })
    expect(slot).toBeDefined()
    const gate = waiting.gate!
    const commentID = 77
    const requestID = `msg_tf-${stableHash(`${gate.id}:${commentID}`, 32)}`
    await store.mutate(waiting.jobID, (current) => ({
      ...current,
      gate: { ...gate, status: "changes_requested" },
      capacity: { token: slot!.token, generation: slot!.generation, state: "active" },
      pendingDecision: {
        kind: "changes_requested",
        feedback: "Add a regression test.",
        gateID: gate.id,
        gateRevision: gate.revision,
        commentID,
        receivedAt: Date.now(),
        commentAuthor: "alice",
        admission: { requestID, startedAt: Date.now(), sessionID: executor.sessionID },
      },
      updatedAt: Date.now(),
    }))
    executor.state = { state: "running", sessionID: executor.sessionID, promptObserved: true }
    const restartedCapacity = new CapacityManager(1, path.join(await temp(), "capacity"))
    const restarted = await setup({ execution: "agent", source, executor, store, capacity: restartedCapacity })
    await restarted.engine.tick()
    const after = (await restarted.store.list())[0]!
    expect(after.status).toBe("running")
    expect(after.pendingDecision).toBeNull()
    expect(executor.responds).toHaveLength(0)
    const snapshot = await restartedCapacity.snapshot()
    expect(snapshot.used).toBe(1)
    expect(snapshot.ambiguous).toBe(0)
  })

  it("fails closed when an admitted decision cannot be reconciled", async () => {
    const { engine, source, executor, capacity, store } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await store.list())[0]!
    const slot = await capacity.acquire({ projectKey: "project", jobID: waiting.jobID })
    const gate = waiting.gate!
    const commentID = 78
    const requestID = `tf:${waiting.jobID}:${waiting.attempts}:decision:${stableHash(`${gate.id}:${commentID}`, 32)}`
    await store.mutate(waiting.jobID, (current) => ({
      ...current,
      gate: { ...gate, status: "approved" },
      capacity: { token: slot!.token, generation: slot!.generation, state: "active" },
      pendingDecision: {
        kind: "approved",
        feedback: "",
        gateID: gate.id,
        gateRevision: gate.revision,
        commentID,
        receivedAt: Date.now(),
        commentAuthor: "alice",
        admission: { requestID, startedAt: Date.now(), runID: executor.runID },
      },
      updatedAt: Date.now(),
    }))
    executor.state = { state: "blocked", error: { code: "outcome_unknown", message: "no provable outcome" } }
    const restarted = await setup({ execution: "workflow", source, executor, store, capacity })
    await restarted.engine.tick()
    const after = (await restarted.store.list())[0]!
    expect(after.status).toBe("blocked")
    expect(after.blocker?.code).toBe("decision_forward_ambiguous")
    expect(after.pendingDecision).not.toBeNull()
    expect(executor.responds).toHaveLength(0)
    expect((await capacity.snapshot()).ambiguous).toBe(1)
  })

  it("an ambiguous job prevents a second job from starting and survives restart", async () => {
    const firstIssue = issue()
    const secondIssue = { ...issue(), number: 13, title: "Second", url: "https://github.com/owner/repo/issues/13" }
    const source = new FakeSource(firstIssue)
    source.issues.push(secondIssue)
    const executor = new FakeExecutor("agent")
    executor.submitError = new Error("ambiguous")
    const base = await setup({ execution: "agent", source, executor })
    await base.engine.tick()
    expect(executor.starts).toBe(1)
    expect((await base.store.list()).filter((job) => job.status === "queued")).toHaveLength(1)
    const restartedExecutor = new FakeExecutor("agent")
    const restarted = await setup({
      execution: "agent",
      source,
      executor: restartedExecutor,
      store: base.store,
      capacity: base.capacity,
    })
    await restarted.engine.tick()
    expect(restartedExecutor.starts).toBe(0)
    expect((await restarted.capacity.snapshot()).used).toBe(1)
    expect((await restarted.capacity.snapshot()).ambiguous).toBe(1)
  })

  it("releases capacity when the provider proves execution inactive", async () => {
    const { engine, executor, capacity } = await setup({ execution: "agent" })
    await engine.tick()
    executor.state = { state: "failed", sessionID: executor.sessionID, error: { code: "failed", message: "terminal" } }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("failed")
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("a stale scheduler owner performs no dispatch", async () => {
    const { engine, executor, source, leaderState } = await setup({ execution: "agent" })
    leaderState.value = false
    await engine.tick()
    expect(executor.starts).toBe(0)
    expect(source.labels).toHaveLength(0)
  })

  it("Scenario B: Flowgraph human gate is published and an authorized decision is relayed to the same run", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    expect(executor.starts).toBe(1)
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the plan",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    expect(waiting.status).toBe("awaiting_approval")
    expect(waiting.feedbackIterations).toBe(0)
    expect(waiting.gate?.pullRequestURL).toContain("/pull/7")
    expect(source.comments.some((comment) => comment.body.includes("Taskfeed review requested"))).toBe(true)
    source.decisions = [
      {
        id: 51,
        author: "alice",
        body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nPlease continue the workflow's internal review path.`,
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    await engine.tick()
    expect(executor.responds.at(-1)?.kind).toBe("changes_requested")
    expect((await engine.snapshot()).jobs[0]?.status).toBe("running")
    expect((await engine.snapshot()).jobs[0]?.feedbackIterations).toBe(0)
  })

  it("publishes a completed Flowgraph run, starts final-review rework once and approves the new commit", async () => {
    const { engine, source, executor, workspace, publisher } = await setup({ execution: "workflow" })
    await engine.tick()
    executor.state = { state: "completed", runID: "run_1", runRevision: 3, summary: "Implemented the issue", evidence: [] }
    await engine.tick()
    const first = (await engine.snapshot()).jobs[0]!
    expect(first.status).toBe("awaiting_approval")
    expect(first.gate?.kind).toBe("native_review")
    expect(first.gate?.pullRequestNumber).toBe(4)
    expect(publisher.publishes).toBe(1)

    source.decisions = [{
      id: 61,
      author: "alice",
      body: `${changesCommand(first.gate!.id, first.gate!.revision).split("\n")[0]}\n\nAdd the missing timeout test.`,
      ...reviewTimestamps(first.gate!),
    }]
    await engine.tick()
    const rework = (await engine.snapshot()).jobs[0]!
    expect(rework.status).toBe("running")
    expect(executor.starts).toBe(2)
    expect(executor.responds).toEqual([])
    expect(executor.startInputs[1]?.requestID).toContain(":decision:")
    expect(executor.startInputs[1]?.objective).toContain("Add the missing timeout test.")
    expect(rework.attempts).toBe(1)
    expect(rework.feedbackIterations).toBe(1)
    expect(rework.runID).toBe("run_2")

    workspace.stateValue = { ...workspace.stateValue, headSHA: "def456" }
    executor.state = { state: "completed", runID: "run_2", runRevision: 5, summary: "Added the requested test", evidence: [] }
    source.links = [{
      number: 4, url: "https://github.com/owner/repo/pull/4", state: "open",
      headSHA: "def456", headRef: first.branch!, draft: true,
    }]
    await engine.tick()
    const revised = (await engine.snapshot()).jobs[0]!
    expect(revised.status).toBe("awaiting_approval")
    expect(revised.gate?.id).not.toBe(first.gate?.id)
    expect(revised.gate?.commitSHA).toBe("def456")
    expect(publisher.publishes).toBe(2)
    expect(publisher.inputs[1]?.existingPullRequest).toEqual({
      number: 4,
      url: "https://github.com/owner/repo/pull/4",
      headSHA: "abc123",
    })
    expect(publisher.inputs[1]?.preserveExistingPullRequestBody).toBe(true)

    source.links = [{
      number: 4,
      url: "https://github.com/owner/repo/pull/4",
      state: "open",
      headSHA: "def456",
      headRef: revised.branch!,
      draft: true,
    }]
    source.decisions.push({
      id: 62,
      author: "alice",
      body: approvalCommand(revised.gate!.id, revised.gate!.revision),
      ...reviewTimestamps(revised.gate!),
    })
    await engine.tick()
    const completed = (await engine.snapshot()).jobs[0]!
    expect(completed.status).toBe("completed")
    expect(completed.gate?.remoteHeadSHA).toBe("def456")
    expect(source.comments.some((comment) => comment.body.includes("Taskfeed completed"))).toBe(true)
  })

  it("retries publication for a completed Flowgraph run after a dirty worktree is committed manually", async () => {
    const { engine, executor, workspace, publisher, store } = await setup({ execution: "workflow" })
    await engine.tick()
    executor.state = { state: "completed", runID: "run_1", summary: "Implemented the issue", evidence: [] }
    workspace.stateValue = { ...workspace.stateValue, clean: false, dirtyFiles: ["src/fix.ts"] }
    await engine.tick()

    const blocked = (await store.list())[0]!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("dirty_worktree")
    expect(blocked.gate).toBeNull()
    expect(publisher.publishes).toBe(0)
    executor.inspectedRunIDs = []

    workspace.stateValue = { ...workspace.stateValue, clean: true, headSHA: "def456", dirtyFiles: [] }
    await engine.retry(blocked.jobID)

    const waiting = (await store.list())[0]!
    expect(executor.inspectedRunIDs).toEqual([])
    expect(executor.starts).toBe(1)
    expect(publisher.publishes).toBe(1)
    expect(publisher.inputs[0]?.headSHA).toBe("def456")
    expect(waiting.status).toBe("awaiting_approval")
    expect(waiting.gate?.kind).toBe("native_review")
    expect(waiting.gate?.pullRequestURL).toBe("https://github.com/owner/repo/pull/4")
  })

  it.each(["agent", "workflow"] as const)("retries an interrupted dirty %s job in the same workspace after restart", async (execution) => {
    let now = Date.now()
    const base = await setup({ execution, now: () => now })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    base.workspace.stateValue = { exists: true, clean: false, headSHA: "local-commit", dirtyFiles: ["untracked.txt", "modified.ts"] }
    base.executor.state = { state: "interrupted", summary: "Partial implementation preserved" }
    await base.engine.tick()
    expect((await base.store.get(original.jobID))?.executionHistory).toContainEqual(
      expect.objectContaining({ mode: original.execution.type }),
    )
    now += 1_001
    const restarted = await setup({ execution, source: base.source, store: base.store, executor: base.executor,
      capacity: base.capacity, workspace: base.workspace, publisher: base.publisher, now: () => now })
    const before = { ...base.workspace.stateValue }
    base.executor.state = { state: "running" }
    await Promise.all([restarted.engine.tick(), restarted.engine.tick()])
    expect(base.executor.starts).toBe(2)
    expect(await base.store.get(original.jobID)).toMatchObject({
      workspace: original.workspace, attempts: 2, recovery: { summary: "Partial implementation preserved" },
    })
    expect(base.workspace.stateValue).toEqual(before)
    expect(base.publisher.publishes).toBe(0)
  })

  it("does not start the blocker validator for an interrupted provider run", async () => {
    let now = Date.now()
    const executor = workflowWithValidator()
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", executor, validator, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "interrupted", summary: "Partial implementation preserved" }
    await base.engine.tick()
    expect(validator.starts).toBe(0)
    expect(validator.submits).toBe(0)

    base.executor.state = { state: "running" }
    now += 1_001
    await base.engine.tick()
    expect(base.executor.starts).toBe(2)
    expect(validator.starts).toBe(0)
    expect((await base.store.list())[0]?.attempts).toBe(2)
  })

  it("repairs a partial job creation without admitting the same issue twice", async () => {
    class LostIndexWrite extends MemoryKV {
      fail = true
      override async set(key: string, value: Parameters<MemoryKV["set"]>[1]) {
        if (key.includes("/index/") && this.fail) {
          this.fail = false
          throw new Error("interrupted before writing the issue index")
        }
        await super.set(key, value)
      }
    }
    const base = await setup({ execution: "agent", kv: new LostIndexWrite() })
    await base.engine.tick()
    const persisted = (await base.store.list())[0]!
    await base.engine.refresh()
    await base.engine.tick()
    expect(await base.store.list()).toEqual([expect.objectContaining({ jobID: persisted.jobID, attempts: 1 })])
    expect(base.executor.starts).toBe(1)
    expect(await base.store.findByTaskKey(persisted.taskKey)).toMatchObject({ jobID: persisted.jobID })
  })

  it("archives a deleted admitted native session after a complete provider inventory", async () => {
    let now = Date.now()
    const { engine, store, executor, capacity } = await setup({ execution: "agent", now: () => now })
    await engine.tick()
    const original = (await store.list())[0]!
    executor.state = { state: "blocked", error: { code: "session_missing", message: "Session deleted" } }
    await engine.tick()
    expect(await store.get(original.jobID)).toMatchObject({
      status: "failed", capacity: null, executionRef: null,
      executionHistory: [expect.objectContaining({ sessionID: original.executionRef?.sessionID })],
      workspace: original.workspace,
    })
    expect((await capacity.snapshot()).used).toBe(0)
    executor.state = { state: "running" }
    now += 1_001
    await engine.tick()
    expect(executor.starts).toBe(2)
    expect(await store.get(original.jobID)).toMatchObject({ status: "running", workspace: original.workspace, attempts: 2 })
  })

  it("reconciles an obsolete workflow reference using an exact matching run", async () => {
    const { engine, store, executor, capacity } = await setup({ execution: "workflow" })
    await engine.tick()
    const original = (await store.list())[0]!
    await store.mutate(original.jobID, (job) => ({ ...job, executionRef: { ...job.executionRef!, runID: "obsolete-run" } }))
    executor.recover = async () => ({ runID: "run_1", runRevision: 7 })
    executor.inspect = async (input) => input?.runID === "obsolete-run"
      ? { state: "blocked", error: { code: "run_missing", message: "Run was not found" } }
      : { state: "failed", runID: "run_1", runRevision: 7 }
    await engine.tick()
    expect(await store.get(original.jobID)).toMatchObject({
      status: "failed", capacity: null, executionRef: null, workspace: original.workspace,
      executionHistory: [expect.objectContaining({ runID: "obsolete-run" }), expect.objectContaining({ runID: "run_1" })],
    })
    expect((await capacity.snapshot()).used).toBe(0)
    await engine.resumeJob(original.jobID)
    await engine.tick()
    expect(executor.starts).toBe(2)
    expect((await store.get(original.jobID))?.workspace).toEqual(original.workspace)
  })

  it("persists completion across a restart and retries publication without asking the provider", async () => {
    const base = await setup({ execution: "agent" })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    base.executor.state = { state: "completed", summary: "Implementation committed" }
    const publish = base.publisher.publish.bind(base.publisher)
    base.publisher.publish = async () => ({ status: "failed", error: "GitHub unavailable after a push" })
    await base.engine.tick()
    expect(await base.store.get(original.jobID)).toMatchObject({
      status: "blocked", completion: { summary: "Implementation committed", headSHA: "abc123" },
    })
    base.executor.inspect = async () => { throw new Error("Session no longer available") }
    base.publisher.publish = publish
    const restarted = await setup({ execution: "agent", source: base.source, store: base.store, executor: base.executor,
      capacity: base.capacity, workspace: base.workspace, publisher: base.publisher })
    await restarted.engine.tick()
    await restarted.engine.retry(original.jobID)
    expect(base.executor.starts).toBe(1)
    expect(base.publisher.inputs).toEqual([expect.objectContaining({ workspace: original.workspace, headSHA: "abc123" })])
    expect(await base.store.get(original.jobID)).toMatchObject({ status: "awaiting_approval", attempts: 1 })
  })

  it.each(["agent", "workflow"] as const)("uses the configured %s execution for completing dirty work without committing it directly", async (execution) => {
    const { engine, store, executor, workspace, publisher } = await setup({ execution })
    await engine.tick()
    const original = (await store.list())[0]!
    workspace.stateValue = { exists: true, clean: false, headSHA: "abc123", dirtyFiles: ["untracked.txt"] }
    executor.state = { state: "completed", summary: "Left unfinished changes" }
    await engine.tick()
    expect(await store.get(original.jobID)).toMatchObject({ blocker: { code: "dirty_worktree" }, capacity: null })
    await engine.resumeJob(original.jobID)
    expect(await store.get(original.jobID)).toMatchObject({ status: "queued", workspace: original.workspace, attempts: 1 })
    await engine.tick()
    expect(executor.starts).toBe(2)
    expect(workspace.stateValue.dirtyFiles).toEqual(["untracked.txt"])
    expect(publisher.publishes).toBe(0)
  })

  it("can resume a dirty worktree even after publication saved a candidate", async () => {
    const { engine, store, executor, workspace, publisher } = await setup({ execution: "agent" })
    await engine.tick()
    const original = (await store.list())[0]!
    publisher.publish = async () => ({ status: "failed", error: "GitHub unavailable" })
    executor.state = { state: "completed" }
    await engine.tick()
    expect(await store.get(original.jobID)).toMatchObject({ completion: { headSHA: "abc123" } })
    workspace.stateValue = { ...workspace.stateValue, clean: false, dirtyFiles: ["untracked.txt"] }
    await expect(engine.retry(original.jobID)).rejects.toThrow(/uncommitted files/u)
    await engine.resumeJob(original.jobID)
    expect(await store.get(original.jobID)).toMatchObject({ status: "queued", workspace: original.workspace, attempts: 1 })
    expect(workspace.stateValue.dirtyFiles).toEqual(["untracked.txt"])
  })

  it("resumes execution in the same worktree after a clean candidate repair", async () => {
    const { engine, store, executor, workspace, publisher } = await setup({ execution: "agent" })
    await engine.tick()
    const original = (await store.list())[0]!
    publisher.failure = { status: "failed", error: "GitHub unavailable" }
    executor.state = { state: "completed" }
    await engine.tick()
    expect(await store.get(original.jobID)).toMatchObject({ completion: { headSHA: "abc123" } })

    workspace.stateValue.headSHA = "2".repeat(40)
    await engine.resumeJob(original.jobID)
    expect(await store.get(original.jobID)).toMatchObject({
      status: "queued", workspace: original.workspace, attempts: 1,
    })
    expect(workspace.stateValue.headSHA).toBe("2".repeat(40))
    expect(publisher.publishes).toBe(1)
  })

  it("backs off a pending local control when its outcome cannot be saved", async () => {
    let now = 100_000
    const { engine, source, store } = await setup({ execution: "agent", now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    await engine.tick()
    const job = (await store.list())[0]!
    const control = await store.enqueueControl({ id: "ctl_save_failure", action: "recover", jobID: job.jobID, at: now, requestedBy: "tui" })
    const complete = vi.spyOn(store, "completeControl").mockRejectedValueOnce(new Error("storage unavailable"))
    const reads = source.issueStateCalls

    await engine.tick()
    expect(await engine.controlOutcome(control.id)).toMatchObject({ outcome: "pending" })
    expect(source.issueStateCalls).toBe(reads + 1)
    now += 1_000
    await engine.tick()
    expect(complete).toHaveBeenCalledTimes(1)
    expect(source.issueStateCalls).toBe(reads + 1)

    now += 5_000
    await engine.tick()
    expect(complete).toHaveBeenCalledTimes(2)
    expect(await engine.controlOutcome(control.id)).toMatchObject({ outcome: "refused" })
  })

  it("backs off a GitHub control whose result comment cannot be delivered", async () => {
    let now = 100_000
    const { engine, source, store } = await setup({ execution: "agent", now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    const command = "/taskfeed status"
    const createdAt = new Date(now + 1_000).toISOString()
    source.decisions = [{ id: 501, body: command, author: "alice", createdAt, updatedAt: createdAt }]
    const read = vi.spyOn(source, "getComment")
    const report = vi.spyOn(source, "upsertComment").mockRejectedValueOnce(new GitHubError("forbidden", "forbidden"))
    now += 1_000
    await engine.tick()
    const [control] = await store.controls()
    expect(control?.status).toBe("succeeded")
    expect(control?.reported).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledTimes(1)

    now += 4_999
    await engine.tick()
    expect(report).toHaveBeenCalledTimes(1)
    now += 1
    await engine.tick()
    expect(report).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenCalledTimes(1)
    expect(await store.controls()).toMatchObject([{ status: "succeeded", reported: true }])
  })

  it("reconsiders a fresh ready event once and refuses edited or unauthorized GitHub controls", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", now: () => now })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    base.executor.state = { state: "failed", summary: "Stopped with untracked changes" }
    await base.engine.tick()
    now += 5_001
    base.source.issues[0] = { ...base.source.issues[0]!, labels: ["agent-ready", "unrelated"], enqueuedAt: now }
    const createdAt = new Date(now).toISOString()
    base.source.decisions.push(
      { id: 700, author: "mallory", createdAt, updatedAt: createdAt, body: "/taskfeed cancel" },
      { id: 701, author: "alice", createdAt, updatedAt: new Date(now + 1_001).toISOString(), body: "/taskfeed cancel" },
    )
    await base.engine.tick()
    expect(base.executor.starts).toBe(2)
    expect(base.executor.cancels).toBe(0)
    expect(base.source.issues[0]?.labels).toContain("unrelated")
    expect(base.source.comments.filter((comment) => comment.body.includes("cancel refused"))).toHaveLength(2)
    expect(base.source.comments.filter((comment) => comment.body.includes("reconsider succeeded"))).toHaveLength(1)
    expect((await base.store.list()).map((item) => item.jobID)).toEqual([job.jobID])
    now += 10_000
    const restarted = await setup({ execution: "agent", source: base.source, store: base.store, executor: base.executor,
      capacity: base.capacity, workspace: base.workspace, publisher: base.publisher, now: () => now })
    await restarted.engine.tick()
    expect(base.executor.starts).toBe(2)
    expect(base.executor.cancels).toBe(0)
    expect((await base.store.get(job.jobID))?.workspace).toEqual(job.workspace)
  })

  it("does not reconsider a completed job from a fresh ready label", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", now: () => now })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    base.executor.state = { state: "completed", sessionID: base.executor.sessionID, summary: "Implemented", evidence: [] }
    await base.engine.tick()
    const waiting = (await base.store.get(job.jobID))!
    const at = new Date(now + 5_000).toISOString()
    base.source.decisions = [{
      id: 702,
      author: "alice",
      body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
      createdAt: at,
      updatedAt: at,
    }]
    now += 5_000
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.status).toBe("completed")

    base.source.decisions = []
    now += 5_001
    base.source.issues[0] = { ...base.source.issues[0]!, labels: ["agent-ready", "unrelated"], enqueuedAt: now }
    await base.engine.tick()

    expect((await base.store.get(job.jobID))?.status).toBe("completed")
    expect(base.source.issues[0]?.labels).toContain("agent-ready")
    expect(await base.store.controls()).toHaveLength(0)
    expect(base.source.comments.some((comment) => comment.body.includes("reconsider"))).toBe(false)
  })

  it("keeps a review gate valid when only the pull request draft state changes", async () => {
    const { engine, store, executor, source } = await setup({ execution: "agent" })
    await engine.tick()
    executor.state = { state: "completed" }
    await engine.tick()
    const waiting = (await store.list())[0]!
    source.links = [{
      number: 4, url: "https://github.com/owner/repo/pull/4", state: "open",
      headSHA: "abc123", headRef: waiting.workspace!.branch, draft: false,
    }]
    await engine.tick()
    const reviewed = (await store.list())[0]!
    expect(reviewed).toMatchObject({
      status: "awaiting_approval", gate: { status: "open" }, blocker: null,
    })
    source.decisions = [{
      id: 75,
      author: "alice",
      body: approvalCommand(reviewed.gate!.id, reviewed.gate!.revision),
      ...reviewTimestamps(reviewed.gate!),
    }]
    await engine.tick()
    expect((await store.list())[0]?.status).toBe("completed")
  })

  it("preserves publication-disabled Flowgraph completion without creating a PR", async () => {
    const { engine, executor, publisher, store, source } = await setup({ execution: "workflow", publication: false })
    await engine.tick()
    executor.state = { state: "completed", runID: "run_1", summary: "Completed without Taskfeed publication", evidence: [] }
    await engine.tick()

    const job = (await store.list())[0]!
    expect(job.status).toBe("completed")
    expect(publisher.publishes).toBe(0)
    expect(job.publication).toBeNull()
    expect(source.comments.some((comment) => comment.body.includes("Taskfeed completed"))).toBe(true)
  })

  it("retries a confirmed Flowgraph rework rejection without retaining capacity", async () => {
    let now = 100_000
    const { engine, source, executor } = await setup({ execution: "workflow", now: () => now })
    await engine.tick()
    executor.state = { state: "completed", runID: "run_1", summary: "Done", evidence: [] }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    source.decisions = [{
      id: 63,
      author: "alice",
      body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nPlease revise this result.`,
      ...reviewTimestamps(waiting.gate!),
    }]
    executor.startError = new PreAdmissionError("worker rejected before admission")
    await engine.tick()
    let job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("awaiting_approval")
    expect(job.capacity).toBeNull()
    expect(job.pendingDecision?.admission).toBeUndefined()

    const read = vi.spyOn(source, "getComment")
    executor.startError = undefined
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    expect(read).not.toHaveBeenCalled()
    now += 6_000
    await engine.tick()
    job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("running")
    expect(job.capacity).not.toBeNull()
    expect(job.feedbackIterations).toBe(1)
    expect(executor.responds).toEqual([])
  })

  it("recovers admitted Flowgraph rework by request without starting a duplicate or inspecting the prior run", async () => {
    let now = 100_000
    const { engine, source, executor } = await setup({ execution: "workflow", now: () => now })
    await engine.tick()
    executor.state = { state: "completed", runID: "run_1", summary: "Done", evidence: [] }
    await engine.tick()
    executor.inspectedRunIDs = []
    const waiting = (await engine.snapshot()).jobs[0]!
    source.decisions = [{
      id: 64,
      author: "alice",
      body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nHandle the edge case.`,
      ...reviewTimestamps(waiting.gate!),
    }]
    executor.startError = new Error("response lost after Flowgraph admitted the run")
    await engine.tick()
    let job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("blocked")
    expect(job.capacity?.state).toBe("ambiguous")
    const requestID = job.pendingDecision?.admission?.requestID
    const objective = job.pendingDecision?.admission?.objective
    expect(objective).toContain("Handle the edge case.")
    expect(executor.inspectedRunIDs).toEqual([])

    const recover = executor.recover.bind(executor)
    executor.recover = async () => { throw new Error("Flowgraph temporarily unavailable during cancellation") }
    await expect(engine.cancel(job.jobID)).rejects.toThrow("admission is still uncertain")
    executor.recover = recover
    expect(executor.cancels).toBe(0)
    expect(executor.inspectedRunIDs).toEqual([])

    executor.startError = undefined
    now += 11_000
    await engine.tick()
    job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("running")
    expect(job.runID).toBe("run_2")
    expect(job.pendingDecision).toBeNull()
    expect(job.feedbackIterations).toBe(1)
    expect(executor.startInputs.at(-1)?.requestID).toBe(requestID)
    expect(executor.startInputs.at(-1)?.objective).toBe(objective)
    expect(executor.starts).toBe(2)
  })

  it("polls for a missing workflow review artifact at the configured interval", async () => {
    let now = 100_000
    const { engine, source, executor, store } = await setup({
      execution: "workflow", now: () => now, pollIntervalSeconds: 300,
    })
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human", reviewType: "commit", providerRevision: 3,
        nodeID: "review", summary: "Review the implementation", evidence: [],
      },
    }
    const linked = vi.spyOn(source, "listLinkedPullRequests")
    await engine.tick()
    expect((await store.list())[0]).toMatchObject({ status: "blocked", blocker: { code: "remote_artifact_missing" } })
    expect(linked).toHaveBeenCalledTimes(1)

    source.links = [{ number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123" }]
    now += 299_000
    await engine.tick()
    expect(linked).toHaveBeenCalledTimes(1)
    now += 1_000
    await engine.tick()
    expect(linked).toHaveBeenCalledTimes(2)
    expect((await store.list())[0]).toMatchObject({ status: "awaiting_approval" })
  })

  it("opens a fresh commit review when the linked pull request moves on the assigned branch", async () => {
    const { engine, source, executor, workspace } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerGateID: "fg_implementation_review",
        reviewType: "commit",
        providerRevision: 3,
        nodeID: "implementation-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the implementation",
        evidence: [],
      },
    }
    await engine.tick()
    const first = (await engine.snapshot()).jobs[0]!
    expect(first.status).toBe("awaiting_approval")

    workspace.stateValue = { ...workspace.stateValue, headSHA: "new-commit" }
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "new-commit", draft: true },
    ]
    await engine.tick()
    const refreshed = (await engine.snapshot()).jobs[0]!
    expect(refreshed.status).toBe("awaiting_approval")
    expect(refreshed.gate?.id).not.toBe(first.gate?.id)
    expect(refreshed.gate?.revision).toBeGreaterThan(first.gate!.revision)
    expect(refreshed.gate?.artifact).toMatchObject({ type: "commit", headSHA: "new-commit" })
    expect(source.comments.find((comment) => comment.id === refreshed.gate?.commentID)?.body).toContain(refreshed.gate?.id)
  })

  it("invalidates approval when the remote PR head changes after the gate", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the plan",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    executor.state = { state: "running", runID: executor.runID, runRevision: 3 }
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "remote-moved", draft: true },
    ]
    source.decisions = [
      {
        id: 80,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    await engine.tick()
    const blocked = (await engine.snapshot()).jobs[0]!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("review_artifact_changed")
    expect(blocked.gate?.status).toBe("stale")
    expect(executor.responds).toHaveLength(0)
  })

  it.each([
    { exists: true, clean: false, headSHA: "abc123", dirtyFiles: ["uncommitted.txt"] },
    { exists: false, clean: false, headSHA: "", dirtyFiles: [] },
    { exists: true, clean: true, headSHA: "local-advanced", dirtyFiles: [] },
  ])("approves an unchanged published commit with workspace state %j", async (localState) => {
    const { engine, source, executor, workspace } = await setup({ execution: "agent" })
    await engine.tick()
    executor.state = { state: "completed", summary: "Done" }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    expect(waiting.status).toBe("awaiting_approval")
    workspace.stateValue = localState
    source.decisions = [{
      id: 801,
      author: "alice",
      body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
      ...reviewTimestamps(waiting.gate!),
    }]
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]).toMatchObject({
      status: "completed", gate: { status: "approved", remoteHeadSHA: "abc123" },
    })
  })

  it("keeps a verified workflow decision pending until its reviewed workspace is usable", async () => {
    const { engine, source, executor, workspace } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the plan",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    executor.state = { state: "running", runID: executor.runID, runRevision: 3 }
    source.decisions = [
      {
        id: 81,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    workspace.stateValue = { exists: true, clean: true, headSHA: "local-moved", dirtyFiles: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]).toMatchObject({
      status: "blocked", gate: { status: "approved" }, blocker: { code: "decision_precheck_failed" },
    })
    expect(executor.responds).toHaveLength(0)
  })

  it("publishes and approves a content artifact without requiring a pull request", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    await engine.tick()
    const content = "Technical plan:\n1. Add the guard\n2. Add regression tests"
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        artifact: { type: "content", content, contentHash: stableHash(content, 64) },
        providerRevision: 3,
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the technical plan",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    expect(waiting.status).toBe("awaiting_approval")
    expect(waiting.gate?.artifact?.type).toBe("content")
    expect(waiting.gate?.pullRequestURL).toBeUndefined()
    expect(source.comments.some((comment) => comment.body.includes(content))).toBe(true)
    source.decisions = [
      {
        id: 90,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    await engine.tick()
    expect(executor.responds.at(-1)?.kind).toBe("approved")
    expect((await engine.snapshot()).jobs[0]?.status).toBe("running")
  })

  it("resumes the same workflow when changes are requested against a content artifact", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    await engine.tick()
    const content = "Plan requiring another pass"
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        artifact: { type: "content", content, contentHash: stableHash(content, 64) },
        providerRevision: 3,
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the plan",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    source.decisions = [
      {
        id: 92,
        author: "alice",
        body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nClarify the rollout.`,
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    await engine.tick()
    expect(executor.responds.at(-1)).toEqual({ kind: "changes_requested", feedback: "Clarify the rollout." })
    expect((await engine.snapshot()).jobs[0]?.runID).toBe(waiting.runID)
  })

  it("stales a workflow gate and restores capacity when the provider advances externally", async () => {
    const { engine, store, executor, capacity } = await setup({ execution: "workflow" })
    await engine.tick()
    const content = "Review this plan"
    executor.state = {
      state: "awaiting_approval", runID: "run_1", runRevision: 3,
      gate: {
        kind: "workflow_human", providerRevision: 3, nodeID: "plan-review",
        summary: "Review plan", evidence: [], reviewType: "content",
        artifact: { type: "content", content, contentHash: stableHash(content, 64) },
      },
    }
    await engine.tick()
    const waiting = (await store.list())[0]!
    expect(waiting.status).toBe("awaiting_approval")
    expect((await capacity.snapshot()).used).toBe(0)
    executor.state = { state: "running", runID: "run_1", runRevision: 4 }
    await engine.tick()
    expect(await store.get(waiting.jobID)).toMatchObject({
      status: "running", gate: { status: "stale" }, executionRef: { runID: "run_1", runRevision: 4 },
    })
    expect((await capacity.snapshot()).used).toBe(1)
    expect(executor.starts).toBe(1)
  })

  it("creates a fresh content gate when the provider changes the plan", async () => {
    const { engine, executor } = await setup({ execution: "workflow" })
    await engine.tick()
    const firstContent = "Plan v1"
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerGateID: "fg_review_v1",
        reviewType: "content",
        artifact: { type: "content", content: firstContent, contentHash: stableHash(firstContent, 64) },
        providerRevision: 3,
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review",
        evidence: [],
      },
    }
    await engine.tick()
    const first = (await engine.snapshot()).jobs[0]!
    const secondContent = "Plan v2"
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerGateID: "fg_review_v2",
        reviewType: "content",
        artifact: { type: "content", content: secondContent, contentHash: stableHash(secondContent, 64) },
        providerRevision: 3,
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review changed plan",
        evidence: [],
      },
    }
    await engine.tick()
    const second = (await engine.snapshot()).jobs[0]!
    expect(second.gate?.id).not.toBe(first.gate?.id)
    expect(second.gate?.providerGateID).toBe("fg_review_v2")
    expect(second.gate?.artifact).toMatchObject({ type: "content", content: secondContent })
  })

  it("keeps a content gate visible without publishing an approval command when content is missing", async () => {
    const { engine, source, executor, capacity } = await setup({ execution: "workflow" })
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerGateID: "fg_missing_content",
        reviewType: "content",
        providerRevision: 3,
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the plan",
        evidence: [],
      },
    }
    await engine.tick()
    const job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("blocked")
    expect(job.blocker?.code).toBe("review_content_missing")
    expect(job.gate).toMatchObject({ providerGateID: "fg_missing_content", reviewType: "content" })
    expect(job.gate?.artifact).toBeUndefined()
    expect(source.comments).toEqual([expect.objectContaining({ marker: expect.stringContaining(":blocker:") })])
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("does not expose a workflow commit gate for a PR on another branch", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", headRef: "other-branch", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerGateID: "fg_commit_gate",
        reviewType: "commit",
        providerRevision: 3,
        nodeID: "implementation-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the PR",
        evidence: [],
      },
    }
    await engine.tick()
    const job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("blocked")
    expect(job.blocker?.code).toBe("remote_branch_mismatch")
    expect(job.gate?.pullRequestURL).toBeUndefined()
  })

  it("invalidates a content approval when the published plan changes", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    await engine.tick()
    const content = "Original plan"
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        artifact: { type: "content", content, contentHash: stableHash(content, 64) },
        providerRevision: 3,
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review the plan",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    const artifactComment = source.comments.find((comment) => comment.marker.includes("artifact"))
    artifactComment!.body = artifactComment!.body.replace(content, "Changed plan")
    source.decisions = [
      {
        id: 91,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    executor.state = { state: "running", runID: executor.runID, runRevision: 3 }
    await engine.tick()
    expect(executor.responds).toHaveLength(0)
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await engine.snapshot()).jobs[0]?.blocker?.code).toBe("review_artifact_changed")
  })

  it("opens a Flowgraph review gate for a regular pull request", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: false },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review",
        evidence: [],
      },
    }
    await engine.tick()
    const job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("awaiting_approval")
    expect(job.blocker).toBeNull()
    expect(job.gate).toMatchObject({
      status: "open",
      pullRequestNumber: 7,
      remoteHeadSHA: "abc123",
      artifact: { type: "commit", headSHA: "abc123" },
    })
  })

  it("rechecks the remote SHA immediately before forwarding a persisted decision", async () => {
    const { engine, source, executor, capacity } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    const blocker = await capacity.acquire({ projectKey: "other", jobID: "other-job" })
    source.decisions = [
      {
        id: 82,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    executor.state = { state: "running", runID: executor.runID, runRevision: 3 }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.pendingDecision).not.toBeNull()
    expect(executor.responds).toHaveLength(0)
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "moved", draft: true },
    ]
    await capacity.release(blocker!)
    await engine.tick()
    expect(executor.responds).toHaveLength(0)
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await engine.snapshot()).jobs[0]?.blocker?.code).toBe("review_artifact_changed")
  })

  it("rejects a persisted decision whose original comment was deleted or edited", async () => {
    const { engine, source, executor, capacity } = await setup({ execution: "workflow" })
    source.links = [
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123", draft: true },
    ]
    await engine.tick()
    executor.state = {
      state: "awaiting_approval",
      runID: executor.runID,
      runRevision: 3,
      gate: {
        kind: "workflow_human",
        providerRevision: 3,
        nodeID: "review",
        outcomes: ["approved", "changes_requested"],
        summary: "Review",
        evidence: [],
      },
    }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    const blocker = await capacity.acquire({ projectKey: "other", jobID: "other-job" })
    source.decisions = [
      {
        id: 96,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        ...reviewTimestamps(waiting.gate!),
      },
    ]
    executor.state = { state: "running", runID: executor.runID, runRevision: 3 }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.pendingDecision).not.toBeNull()
    source.decisions = []
    await capacity.release(blocker!)
    await engine.tick()
    expect(executor.responds).toHaveLength(0)
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await engine.snapshot()).jobs[0]?.blocker?.code).toBe("review_artifact_changed")
  })

  it("never lets a worktree observer acquire scheduler ownership through controls", async () => {
    const { engine, executor, source, capacity } = await setup({ execution: "agent", canLead: false })
    await engine.tick()
    expect(executor.starts).toBe(0)
    expect(source.labels).toHaveLength(0)
    await expect(engine.setEnabled(true)).rejects.toThrow(/canonical checkout/)
    await expect(engine.setPaused(true)).rejects.toThrow(/canonical checkout/)
    await expect(engine.requestControl({ action: "dispatch", requestedBy: "tui" })).rejects.toThrow(/canonical checkout/)
    await expect(engine.dispatch("missing")).rejects.toThrow(/canonical checkout/)
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("resubmits a recovered session with a deterministic prompt ID when admission was not persisted", async () => {
    const { engine, executor, store } = await setup({ execution: "agent" })
    await engine.tick()
    const job = (await store.list())[0]!
    await store.mutate(job.jobID, (current) => ({
      ...current,
      executionRef: current.executionRef ? { ...current.executionRef, promptMessageID: undefined } : null,
    }))
    await engine.tick()
    expect(executor.starts).toBe(1)
    expect(executor.submits).toBe(2)
    expect((await store.list())[0]?.executionRef?.promptMessageID).toBe("msg_1")
  })

  it("Scenario D: restart observes the existing execution and never starts a duplicate", async () => {
    const base = await setup({ execution: "agent" })
    await base.engine.tick()
    expect(base.executor.starts).toBe(1)
    const restartedExecutor = new FakeExecutor("agent")
    restartedExecutor.starts = 1
    const restarted = await setup({
      execution: "agent",
      store: base.store,
      capacity: base.capacity,
      executor: restartedExecutor,
      source: base.source,
    })
    await restarted.engine.tick()
    expect(restartedExecutor.starts).toBe(1)
    expect((await restarted.engine.snapshot()).jobs[0]?.status).toBe("running")
  })

  it("Scenario E: unauthorized and stale approvals do not resume execution", async () => {
    const { engine, source, executor } = await setup({ execution: "agent" })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    const stale = {
      id: 60,
      author: "alice",
      body: approvalCommand(waiting.gate!.id, waiting.gate!.revision + 1),
      ...reviewTimestamps(waiting.gate!),
    }
    source.decisions = [stale]
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    source.decisions = [
      { ...stale, id: 61, author: "mallory" },
    ]
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    expect(executor.responds).toHaveLength(0)
  })

  it("reconciles a closed queued issue before dispatch and publishes one durable result", async () => {
    const base = await setup({ execution: "agent", capacityLimit: 1 })
    const blocker = await base.capacity.acquire({ projectKey: "other", jobID: "other-job" })
    await base.engine.tick()
    await base.engine.tick()
    const queued = (await base.store.list())[0]!
    expect(queued.status).toBe("queued")
    expect(base.executor.starts).toBe(0)

    base.source.issueState = "closed"
    await base.capacity.release(blocker!)
    await base.engine.tick()
    const cancelled = (await base.store.get(queued.jobID))!
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.externalOutcome).toMatchObject({ kind: "closed" })
    expect(cancelled.capacity).toBeNull()
    expect(cancelled.workspace).toBeNull()
    expect(base.executor.starts).toBe(0)
    expect(base.source.issues[0]!.labels).not.toContain("agent-ready")

    await base.engine.tick()
    const results = base.source.comments.filter(({ marker }) => marker.includes(":result:"))
    expect(results).toHaveLength(1)
    expect(results[0]!.body).toContain("closed")

    const restarted = await setup({
      execution: "agent", source: base.source, store: base.store, capacity: base.capacity,
      executor: base.executor, workspace: base.workspace, publisher: base.publisher,
    })
    await restarted.engine.tick()
    expect(base.source.comments.filter(({ marker }) => marker.includes(":result:"))).toHaveLength(1)
    expect((await base.store.get(queued.jobID))?.resultCommentID).toBe(results[0]!.id)
  })

  it("reconciles a closed issue during review, stales the gate and removes review labels", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", publication: true, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "completed", sessionID: base.executor.sessionID, summary: "done", evidence: [] }
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("awaiting_approval")
    expect(job.labels.applied).toContain("agent-review")

    base.source.issueState = "closed"
    now += 31_000
    await base.engine.tick()
    const closed = (await base.store.get(job.jobID))!
    expect(closed.status).toBe("cancelled")
    expect(closed.externalOutcome).toMatchObject({ kind: "closed" })
    expect(closed.gate?.status).toBe("stale")
    expect(closed.capacity).toBeNull()
    expect(base.executor.responds).toHaveLength(0)
    expect(base.source.issues[0]!.labels).not.toContain("agent-review")
    expect(base.source.issues[0]!.labels).not.toContain("agent-running")

    await base.engine.tick()
    const results = base.source.comments.filter(({ marker }) => marker.includes(":result:"))
    expect(results).toHaveLength(1)
    expect(results[0]!.body).toContain("closed")
    expect((await base.store.get(job.jobID))?.resultCommentID).toBe(results[0]!.id)
  })

  it("reconciles a missing issue locally without comment or label attempts and survives restart", async () => {
    const base = await setup({ execution: "agent", publication: true })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("running")
    expect(job.workspace).toBeDefined()
    const labels = base.source.labels.length
    const upserts = base.source.upserts

    base.source.issueState = "missing"
    await base.engine.tick()
    const missing = (await base.store.get(job.jobID))!
    expect(missing.status).toBe("cancelled")
    expect(missing.externalOutcome).toMatchObject({ kind: "missing" })
    expect(missing.capacity).toBeNull()
    expect(missing.workspace).toEqual(job.workspace)
    expect(base.source.labels.length).toBe(labels)
    expect(base.source.upserts).toBe(upserts)
    expect(base.source.comments.filter(({ marker }) => marker.includes(":result:"))).toHaveLength(0)

    const restarted = await setup({
      execution: "agent", source: base.source, store: base.store, capacity: base.capacity,
      executor: base.executor, workspace: base.workspace, publisher: base.publisher,
    })
    await restarted.engine.tick()
    await restarted.engine.tick()
    expect(base.source.upserts).toBe(upserts)
    expect((await base.engine.snapshot()).jobs[0]?.externalOutcome).toMatchObject({ kind: "missing" })
  })

  it("records a missing outcome while admission is uncertain and keeps capacity ambiguous", async () => {
    const base = await setup({ execution: "agent", capacityLimit: 1 })
    const task = issue()
    await base.store.create(createJob({
      projectKey: "project",
      issue: task,
      execution: { type: "agent", name: "build" },
      idempotencyKey: `github:${task.repository}#${task.number}`,
      statusLabels: base.config.config.source.status_labels,
      now: Date.now(),
      jobID: "tf_admission_missing",
    }))
    const slot = (await base.capacity.acquire({ projectKey: "project", jobID: "tf_admission_missing" }))!
    await base.store.mutate("tf_admission_missing", (job) => ({
      ...job,
      status: "starting",
      attempts: 1,
      launch: "admitting",
      startedAt: Date.now(),
      capacity: { token: slot.token, generation: slot.generation, state: slot.state },
    }))
    base.source.issueState = "missing"
    await base.engine.tick()

    const blocked = (await base.store.get("tf_admission_missing"))!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("external_outcome_admission_unconfirmed")
    expect(blocked.externalOutcome).toMatchObject({ kind: "missing" })
    expect(blocked.capacity?.state).toBe("ambiguous")
    expect((await base.capacity.snapshot()).ambiguous).toBe(1)
    expect((await base.engine.snapshot()).jobs[0]?.externalOutcome).toMatchObject({ kind: "missing" })
    expect(base.source.upserts).toBe(0)
    expect(base.source.labels).toHaveLength(0)

    const calls = base.source.issueStateCalls
    await base.engine.tick()
    expect(base.source.issueStateCalls).toBe(calls)
    expect(base.source.upserts).toBe(0)
    expect((await base.store.get("tf_admission_missing"))?.externalOutcome).toMatchObject({ kind: "missing" })
  })

  it("records a closed outcome when cancellation cannot be proven without an execution reference", async () => {
    const base = await setup({ execution: "agent", capacityLimit: 1 })
    const task = issue()
    await base.store.create(createJob({
      projectKey: "project",
      issue: task,
      execution: { type: "agent", name: "build" },
      idempotencyKey: `github:${task.repository}#${task.number}`,
      statusLabels: base.config.config.source.status_labels,
      now: Date.now(),
      jobID: "tf_unproven",
    }))
    const slot = (await base.capacity.acquire({ projectKey: "project", jobID: "tf_unproven" }))!
    await base.store.mutate("tf_unproven", (job) => ({
      ...job,
      status: "blocked",
      capacity: { token: slot.token, generation: slot.generation, state: slot.state },
      blocker: {
        code: "execution_ambiguous",
        message: "Taskfeed cannot prove whether the previous execution was admitted",
        at: Date.now(),
        action: "Inspect the workspace and native sessions, then explicitly retry or cancel.",
      },
    }))
    base.source.issueState = "closed"
    await base.engine.tick()

    const blocked = (await base.store.get("tf_unproven"))!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("cancel_unproven")
    expect(blocked.externalOutcome).toMatchObject({ kind: "closed" })
    expect(blocked.capacity?.state).toBe("ambiguous")
    expect((await base.capacity.snapshot()).ambiguous).toBe(1)
    expect(base.source.comments.filter(({ marker }) => marker.includes(":blocker:"))).toHaveLength(1)
  })

  it("prefers a missing issue outcome over an associated merged PR", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", publication: true, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "completed", sessionID: base.executor.sessionID, summary: "done", evidence: [] }
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("awaiting_approval")
    const upserts = base.source.upserts
    base.source.links = [{
      number: 4, url: job.gate!.pullRequestURL!, state: "merged",
      headSHA: job.gate!.remoteHeadSHA, headRef: job.workspace!.branch,
    }]
    base.source.issueState = "missing"
    now += 31_000
    await base.engine.tick()

    const missing = (await base.store.get(job.jobID))!
    expect(missing.status).toBe("cancelled")
    expect(missing.externalOutcome).toMatchObject({ kind: "missing" })
    expect(missing.externalOutcome?.kind).not.toBe("merged")
    expect(base.publisher.publishes).toBe(1)
    expect(base.source.upserts).toBe(upserts)
    await base.engine.tick()
    expect(base.source.comments.filter(({ marker }) => marker.includes(":result:"))).toHaveLength(0)
    expect(base.source.upserts).toBe(upserts)
  })

  it("converts a failed external result publication into a missing outcome and stops retrying", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", publication: true, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "completed", sessionID: base.executor.sessionID, summary: "done", evidence: [] }
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("awaiting_approval")
    base.source.issueState = "closed"
    now += 31_000
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.externalOutcome).toMatchObject({ kind: "closed" })

    base.source.issueState = "missing"
    base.source.upsertError = new Error("Not Found")
    const attempts = base.source.upserts
    await base.engine.tick()
    const missing = (await base.store.get(job.jobID))!
    expect(missing.externalOutcome).toMatchObject({ kind: "missing" })
    expect(missing.externalOutcome?.message).toContain("closed")
    expect(missing.resultCommentID).toBeUndefined()
    expect(base.source.upserts).toBe(attempts + 1)
    expect(base.source.comments.filter(({ marker }) => marker.includes(":result:"))).toHaveLength(0)

    await base.engine.tick()
    expect(base.source.upserts).toBe(attempts + 1)
    expect((await base.store.get(job.jobID))?.externalOutcome).toMatchObject({ kind: "missing" })
  })

  it("stops retrying a completed job's result comment once its issue is confirmed missing", async () => {
    let now = 100_000
    const base = await setup({ execution: "agent", publication: true, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "completed", sessionID: base.executor.sessionID, summary: "done", evidence: [] }
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("awaiting_approval")

    base.source.upsertError = new Error("GitHub unavailable")
    base.source.decisions = [{
      id: 82,
      author: "alice",
      body: approvalCommand(job.gate!.id, job.gate!.revision),
      ...reviewTimestamps(job.gate!),
    }]
    await base.engine.tick()
    const completed = (await base.store.get(job.jobID))!
    expect(completed.status).toBe("completed")
    expect(completed.externalOutcome).toBeUndefined()
    expect(completed.resultCommentID).toBeUndefined()

    base.source.issueState = "missing"
    base.source.upsertError = new Error("Not Found")
    const attempts = base.source.upserts
    now += 6_000
    await base.engine.tick()
    const missing = (await base.store.get(job.jobID))!
    expect(missing.externalOutcome).toMatchObject({ kind: "missing" })
    expect(base.source.upserts).toBe(attempts + 1)

    await base.engine.tick()
    expect(base.source.upserts).toBe(attempts + 1)
    expect((await base.store.get(job.jobID))?.externalOutcome).toMatchObject({ kind: "missing" })
  })

  it("keeps capacity until an external merge during rework is confirmed, then completes once", async () => {
    let now = Date.now()
    const base = await setup({ execution: "workflow", publication: true, now: () => now })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    base.executor.state = { state: "completed", runID: original.executionRef?.runID, runRevision: 3, summary: "First implementation", evidence: [] }
    await base.engine.tick()
    const pending = (await base.store.list())[0]!
    expect(pending.status).toBe("awaiting_approval")
    const gate = pending.gate!
    base.source.decisions = [{
      id: 71,
      author: "alice",
      body: `${changesCommand(gate.id, gate.revision).split("\n")[0]}\n\nAdd the missing timeout test.`,
      ...reviewTimestamps(gate),
    }]
    await base.engine.tick()
    const rework = (await base.store.list())[0]!
    expect(rework.status).toBe("running")
    expect(base.executor.starts).toBe(2)

    base.source.links = [{
      number: 4, url: gate.pullRequestURL!, state: "merged",
      headSHA: gate.remoteHeadSHA, headRef: rework.workspace!.branch,
    }]
    base.executor.cancelConfirmed = false
    base.executor.state = { state: "running", runID: rework.executionRef!.runID, runRevision: 1 }
    now += 31_000
    await base.engine.tick()

    const blocked = (await base.store.get(original.jobID))!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("cancel_unconfirmed")
    expect(blocked.externalOutcome).toMatchObject({ kind: "merged" })
    expect(blocked.capacity?.state).toBe("ambiguous")
    expect((await base.capacity.snapshot()).ambiguous).toBe(1)
    expect(base.executor.starts).toBe(2)
    expect(base.publisher.publishes).toBe(1)
    expect(blocked.workspace).toEqual(rework.workspace)
    expect(base.source.comments.filter(({ marker }) => marker.includes(":result:"))).toHaveLength(0)

    base.executor.cancelConfirmed = true
    base.executor.state = { state: "cancelled", runID: rework.executionRef!.runID, runRevision: 1 }
    now += 61_000
    await base.engine.tick()
    const completed = (await base.store.get(original.jobID))!
    expect(completed.status).toBe("completed")
    expect(completed.externalOutcome).toMatchObject({ kind: "merged" })
    expect(completed.capacity).toBeNull()
    expect((await base.capacity.snapshot()).ambiguous).toBe(0)
    expect(completed.gate?.status).toBe("stale")
    expect(base.publisher.publishes).toBe(1)
    expect(base.executor.starts).toBe(2)
    expect(base.source.issues[0]!.labels).not.toContain("agent-running")

    await base.engine.tick()
    const results = base.source.comments.filter(({ marker }) => marker.includes(":result:"))
    expect(results).toHaveLength(1)
    expect(results[0]!.body).toContain("merged externally")
    expect((await base.store.get(original.jobID))?.resultCommentID).toBe(results[0]!.id)
  })

  it("records an external merge after a confirmed pre-admission rework rejection without cancelling the prior run", async () => {
    let now = Date.now()
    const base = await setup({ execution: "workflow", publication: true, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "completed", runID: "run_1", summary: "Done", evidence: [] }
    await base.engine.tick()
    const waiting = (await base.store.list())[0]!
    expect(waiting.status).toBe("awaiting_approval")
    base.source.decisions = [{
      id: 72,
      author: "alice",
      body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nPlease revise this result.`,
      ...reviewTimestamps(waiting.gate!),
    }]
    base.executor.startError = new PreAdmissionError("worker rejected before admission")
    await base.engine.tick()
    const rejected = (await base.store.list())[0]!
    expect(rejected.status).toBe("awaiting_approval")
    expect(rejected.capacity).toBeNull()
    expect(rejected.pendingDecision?.admission).toBeUndefined()

    base.source.links = [{
      number: 4, url: rejected.gate!.pullRequestURL!, state: "merged",
      headSHA: rejected.gate!.remoteHeadSHA, headRef: rejected.workspace!.branch,
    }]
    now += 31_000
    await base.engine.tick()
    const merged = (await base.store.list())[0]!
    expect(merged.status).toBe("completed")
    expect(merged.externalOutcome).toMatchObject({ kind: "merged" })
    expect(merged.gate?.status).toBe("stale")
    expect(base.executor.cancels).toBe(0)
    expect(base.publisher.publishes).toBe(1)
  })

  it("invalidates the review gate when the PR head SHA changes", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", publication: true, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "completed", sessionID: base.executor.sessionID, summary: "Committed changes", evidence: [] }
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("awaiting_approval")
    base.source.links = [{ number: 4, url: job.gate!.pullRequestURL!, state: "open", headSHA: "different-sha", draft: true }]
    now += 31_000
    await base.engine.tick()
    const after = (await base.store.get(job.jobID))!
    expect(after.status).toBe("blocked")
    expect(after.blocker?.code).toBe("review_artifact_changed")
    expect(after.gate?.status).toBe("stale")
    expect(after.completion?.headSHA).toBe("abc123")
    expect(base.publisher.publishes).toBe(1)
    expect(base.source.comments.filter(({ marker }) => marker.includes(":result:"))).toHaveLength(0)
  })

  it("keeps state unchanged and retries at the normal cadence after transient GitHub failures", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", now: () => now })
    await base.engine.tick()
    const before = (await base.store.list())[0]!
    expect(before.status).toBe("running")
    base.source.issueStateError = new Error("GitHub unavailable")
    now += 31_000
    const calls = base.source.issueStateCalls
    await base.engine.tick()
    const after = (await base.store.get(before.jobID))!
    expect(after.status).toBe("running")
    expect(after.externalOutcome).toBeUndefined()
    expect(after.capacity).toEqual(before.capacity)
    expect(after.executionRef?.sessionID).toBe(before.executionRef?.sessionID)
    expect(after.executionRef?.runID).toBe(before.executionRef?.runID)
    expect(base.source.issueStateCalls).toBe(calls + 1)

    await base.engine.tick()
    expect(base.source.issueStateCalls).toBe(calls + 1)
    now += 31_000
    await base.engine.tick()
    expect(base.source.issueStateCalls).toBe(calls + 2)
  })

  it("keeps an awaiting-approval gate open when the linked PR lookup fails transiently", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", publication: true, now: () => now })
    await base.engine.tick()
    base.executor.state = { state: "completed", sessionID: base.executor.sessionID, summary: "done", evidence: [] }
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("awaiting_approval")

    base.source.getPullRequest = async () => { throw new Error("GitHub unavailable") }
    now += 31_000
    await base.engine.tick()
    const waiting = (await base.store.get(job.jobID))!
    expect(waiting.status).toBe("awaiting_approval")
    expect(waiting.gate?.status).toBe("open")
    expect(waiting.blocker).toBeNull()
    expect(base.source.comments.filter(({ marker }) => marker.includes(":result:"))).toHaveLength(0)
    expect(base.executor.responds).toHaveLength(0)
  })

  it("does not rerun a closed job on reopen and reuses its result comment on explicit retry", async () => {
    let now = Date.now()
    const base = await setup({ execution: "agent", publication: true, now: () => now })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.status).toBe("running")
    base.source.issueState = "closed"
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.status).toBe("cancelled")
    expect(base.source.issues[0]!.labels).not.toContain("agent-running")

    await base.engine.tick()
    let results = base.source.comments.filter(({ marker }) => marker.includes(":result:"))
    expect(results).toHaveLength(1)
    const commentID = results[0]!.id

    base.source.issueState = "open"
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.status).toBe("cancelled")
    expect(base.executor.starts).toBe(1)

    await base.engine.retry(job.jobID)
    const retried = (await base.store.get(job.jobID))!
    expect(retried.status).toBe("queued")
    expect(retried.externalOutcome).toBeUndefined()
    expect(retried.resultCommentID).toBeUndefined()

    now += 31_000
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.status).toBe("running")
    expect(base.executor.starts).toBe(2)

    base.source.issueState = "closed"
    now += 31_000
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.status).toBe("cancelled")
    await base.engine.tick()
    results = base.source.comments.filter(({ marker }) => marker.includes(":result:"))
    expect(results).toHaveLength(1)
    expect(results[0]!.id).toBe(commentID)
    expect(results[0]!.body).toContain("closed")
    expect((await base.store.get(job.jobID))?.resultCommentID).toBe(commentID)
  })

})
describe("adaptive GitHub polling", () => {
  it("idles at exactly the configured maximum interval", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("caps active discovery at a shorter configured maximum", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 10 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 109_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 110_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("does not accelerate routine discovery for queued or running work", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("does not accelerate unrelated discovery for an open review gate", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("caps review discovery at a shorter configured maximum", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 10 })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    now = 109_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 110_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("keeps the configured routine deadline when queued work appears", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const base = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await base.engine.tick()
    expect(source.listReadyCalls).toBe(1)
    await injectJob(base.store, base.config, { patch: { status: "queued" } })
    now = 101_000
    await base.engine.tick()
    expect(source.listReadyCalls).toBe(1)
    now = 399_999
    await base.engine.tick()
    expect(source.listReadyCalls).toBe(1)
    now = 400_000
    await base.engine.tick()
    expect(source.listReadyCalls).toBe(2)
  })

  it("does not accelerate discovery after a transition into blocked", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    await injectJob(store, config, { patch: { status: "running" } })
    now = 110_000
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("does not accelerate discovery after a transition into completed", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config } = await setup({
      execution: "workflow",
      publication: false,
      source,
      now: () => now,
      pollIntervalSeconds: 300,
    })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    await injectJob(store, config, {
      patch: { status: "running", completion: { summary: "done", evidence: [] } },
    })
    now = 110_000
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("completed")
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("does not accelerate discovery after a transition into cancelled", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    await injectJob(store, config, { patch: { status: "queued" } })
    source.issueState = "closed"
    now = 110_000
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("cancelled")
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("does not accelerate discovery after a transition into provider-paused", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config, executor } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    executor.state = { state: "paused", sessionID: executor.sessionID }
    await injectJob(store, config, {
      patch: {
        status: "running",
        workspace: fakeWorkspace(),
        executionRef: { mode: "agent", sessionID: "sess_1", promptMessageID: "msg_1", startedAt: 100_000 },
      },
    })
    now = 110_000
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("paused")
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("resumes the same workflow after a manual pause without spending another attempt", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, capacity, executor } = await setup({
      execution: "workflow", publication: false, source,
    })
    await engine.tick()
    let job = await injectPausedWorkflow(store, config, { status: "running" })
    const slot = await capacity.acquire({ projectKey: "project", jobID: job.jobID })
    expect(slot).toBeDefined()
    job = await store.mutate(job.jobID, (current) => ({
      ...current,
      capacity: { token: slot!.token, generation: slot!.generation, state: slot!.state },
    }))

    await engine.pauseWorkflow(job.jobID)
    expect(executor.pauses).toBe(1)
    await engine.tick()
    job = (await store.get(job.jobID))!
    expect(job).toMatchObject({ status: "paused", capacity: null, attempts: 1 })

    await engine.resumeWorkflow(job.jobID)
    job = (await store.get(job.jobID))!
    expect(job).toMatchObject({
      status: "running", attempts: 1,
      blocker: { code: "workflow_resume_pending" },
      executionRef: { runID: "run_1" },
    })
    expect(job.capacity).not.toBeNull()
    expect(executor.resumes).toBe(1)
    expect(executor.lastResume).toEqual({ runID: "run_1", interruptedRevision: undefined })
    expect(executor.inspectedRunIDs).toHaveLength(2)

    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "running", attempts: 1, blocker: null })
    expect(executor.starts).toBe(0)
  })

  it("passively observes a paused job after restart without capacity and reacquires it only when active", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    await base.engine.tick()
    const job = await injectPausedWorkflow(base.store, base.config)
    base.executor.state = { state: "paused", runID: "run_1", resumable: true, pauseReason: "user" }
    const restarted = await setup({
      execution: "workflow", publication: false, source, store: base.store, capacity: base.capacity,
      executor: base.executor, now: () => now,
    })

    await restarted.engine.tick()
    expect(base.executor.inspectedRunIDs).toEqual(["run_1"])
    expect((await base.store.get(job.jobID))?.status).toBe("paused")
    expect((await base.capacity.snapshot()).used).toBe(0)

    base.executor.state = { state: "running", runID: "run_1", runRevision: 2 }
    now += 59_999
    await restarted.engine.tick()
    expect(base.executor.inspectedRunIDs).toHaveLength(1)
    now += 1
    await restarted.engine.tick()
    expect(await base.store.get(job.jobID)).toMatchObject({ status: "running", attempts: 1, capacity: { state: "active" } })
    expect((await base.capacity.snapshot()).used).toBe(1)
    expect(base.executor.starts).toBe(0)
  })

  it("reconciles an externally resumed workflow instead of issuing another resume", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor, capacity } = await setup({ execution: "workflow", source })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    executor.state = { state: "running", runID: "run_1", runRevision: 4 }

    await engine.resumeWorkflow(job.jobID)

    expect(await store.get(job.jobID)).toMatchObject({ status: "running", attempts: 1, executionRef: { runRevision: 4 } })
    expect(executor.resumes).toBe(0)
    expect((await capacity.snapshot()).used).toBe(1)
  })

  it("reconciles a completed workflow without resuming or incrementing attempts", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor } = await setup({ execution: "workflow", publication: false, source })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    executor.state = { state: "completed", runID: "run_1", summary: "Already completed", evidence: [] }

    await engine.resumeWorkflow(job.jobID)

    expect(await store.get(job.jobID)).toMatchObject({ status: "completed", attempts: 1 })
    expect(executor.resumes).toBe(0)
  })

  it("reconciles an existing human gate instead of resuming past it", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor } = await setup({ execution: "workflow", source })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    const content = "Review the existing implementation"
    executor.state = {
      state: "awaiting_approval", runID: "run_1", runRevision: 3,
      gate: {
        kind: "workflow_human", providerRevision: 3, nodeID: "review",
        outcomes: ["approved", "changes_requested"], summary: "Review the implementation", evidence: [],
        artifact: { type: "content", content, contentHash: stableHash(content, 64) },
      },
    }

    await engine.resumeWorkflow(job.jobID)

    expect(await store.get(job.jobID)).toMatchObject({ status: "awaiting_approval", attempts: 1, gate: { kind: "workflow_human" } })
    expect(executor.resumes).toBe(0)
  })

  it("reconciles a human gate and preserves pending feedback instead of bypassing it", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor } = await setup({ execution: "workflow", source })
    const job = await injectPausedWorkflow(store, config)
    const decision = {
      kind: "changes_requested" as const, feedback: "Keep the existing implementation.", gateID: "gate_1",
      gateRevision: 2, commentID: 47, receivedAt: 100_000,
    }
    await store.mutate(job.jobID, (current) => ({ ...current, pendingDecision: decision }))

    await expect(engine.resumeWorkflow(job.jobID)).rejects.toThrow(/Review feedback is pending/u)
    expect((await store.get(job.jobID))?.pendingDecision).toEqual(decision)
    expect(executor.resumes).toBe(0)
  })

  it("releases newly acquired capacity after a definitive pre-admission resume rejection", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor, capacity } = await setup({ execution: "workflow", source })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    executor.state = { state: "paused", runID: "run_1", resumable: true, pauseReason: "user" }
    executor.resumeError = new PreAdmissionError("Flowgraph rejected the checkpoint")

    await expect(engine.resumeWorkflow(job.jobID)).rejects.toThrow(/Flowgraph rejected the checkpoint/u)

    expect(await store.get(job.jobID)).toMatchObject({ status: "paused", attempts: 1, capacity: null })
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("keeps capacity while an accepted resume is not yet visible and reconciles it later", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor, capacity } = await setup({ execution: "workflow", source, now: () => now })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    executor.state = { state: "paused", runID: "run_1", resumable: true, pauseReason: "user" }
    executor.resumeNextState = { state: "paused", runID: "run_1", resumable: true, pauseReason: "user" }

    await engine.resumeWorkflow(job.jobID)
    expect(await store.get(job.jobID)).toMatchObject({ status: "running", capacity: { state: "active" }, blocker: { code: "workflow_resume_pending" } })
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "running", capacity: { state: "active" } })

    executor.state = { state: "running", runID: "run_1", runRevision: 4 }
    now += 10_000
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "running", attempts: 1, blocker: null })
    expect((await capacity.snapshot()).used).toBe(1)
    expect(executor.resumes).toBe(1)
  })

  it("retains uncertain resume capacity through async progress and reconciles without replay", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor, capacity } = await setup({ execution: "workflow", source, now: () => now })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    executor.state = { state: "paused", runID: "run_1", resumable: true }
    executor.resumeError = new Error("resume response lost")

    await expect(engine.resumeWorkflow(job.jobID)).rejects.toThrow(/resume response lost/u)
    expect(await store.get(job.jobID)).toMatchObject({
      status: "blocked", attempts: 1, capacity: { state: "ambiguous" }, blocker: { code: "workflow_resume_pending" },
    })
    expect((await capacity.snapshot()).ambiguous).toBe(1)

    executor.resumeError = undefined
    executor.state = { state: "paused", runID: "run_1", resumable: true }
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "blocked", capacity: { state: "ambiguous" } })

    executor.state = { state: "running", runID: "run_1", runRevision: 5 }
    now += 10_000
    await engine.tick()
    expect(await store.get(job.jobID)).toMatchObject({ status: "running", attempts: 1, capacity: { state: "active" }, blocker: null })
    expect((await capacity.snapshot()).ambiguous).toBe(0)
    expect(executor.starts).toBe(0)
    expect(executor.resumes).toBe(1)
  })

  it("maps route pauses to a blocked outcome with no workflow resume action", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor, capacity } = await setup({ execution: "workflow", source })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    executor.state = {
      state: "blocked", runID: "run_1", resumable: false, inactive: true,
      error: { code: "workflow_route", message: "Flowgraph ended at a route pause", action: "Inspect the route outcome." },
    }

    await expect(engine.resumeWorkflow(job.jobID)).rejects.toThrow(/route pause/u)

    expect(await store.get(job.jobID)).toMatchObject({ status: "blocked", attempts: 1, capacity: null, blocker: { code: "workflow_route" } })
    expect(executor.resumes).toBe(0)
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("retries a verified inactive route in the same worktree and PR with the existing review feedback", async () => {
    const repo = await temp()
    const directory = path.join(repo, "assigned")
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
    git(repo, "init", "-q", "--initial-branch=main")
    git(repo, "config", "user.name", "Taskfeed Test")
    git(repo, "config", "user.email", "test@example.invalid")
    git(repo, "commit", "-q", "--allow-empty", "-m", "Base commit")
    const workspace = new class extends FakeWorkspace {
      override async prepare(input: Parameters<FakeWorkspace["prepare"]>[0]) {
        const prepared = await super.prepare(input)
        git(repo, "worktree", "add", "-q", "-b", prepared.branch, directory)
        return { ...prepared, directory, baseSHA: git(repo, "rev-parse", "HEAD") }
      }
      override async state() {
        return { ...await super.state(), headSHA: git(directory, "rev-parse", "HEAD") }
      }
    }()
    const { engine, source, executor, store, publisher, capacity } = await setup({ execution: "workflow", workspace })
    await engine.tick()
    const first = (await store.list())[0]!
    await writeFile(path.join(directory, "timeout.ts"), "export const timeout = 1000\n")
    git(directory, "add", "timeout.ts")
    git(directory, "commit", "-q", "-m", "Implement timeout")
    const headSHA = git(directory, "rev-parse", "HEAD")
    source.links = [{
      number: 4, url: "https://github.com/owner/repo/pull/4", state: "open", headSHA, headRef: first.workspace!.branch,
    }]
    executor.state = { state: "completed", runID: "run_1", runRevision: 3, summary: "Implemented the timeout" }
    await engine.tick()
    const review = (await store.get(first.jobID))!
    expect(review).toMatchObject({ status: "awaiting_approval", publication: { pullRequestNumber: 4, headSHA } })
    const feedback = "Keep the timeout implementation and add the missing timeout test."
    source.decisions = [{
      id: 61, author: "alice",
      body: `${changesCommand(review.gate!.id, review.gate!.revision).split("\n")[0]}\n\n${feedback}`,
      ...reviewTimestamps(review.gate!),
    }]
    await engine.tick()
    expect(await store.get(first.jobID)).toMatchObject({ status: "running", executionRef: { runID: "run_2" }, attempts: 1 })

    await writeFile(path.join(directory, "timeout.test.ts"), "// Work in progress\n")
    git(directory, "add", "timeout.test.ts")
    git(directory, "commit", "-q", "-m", "Start addressing review feedback")
    const history = git(directory, "log", "--format=%H")
    const route = {
      state: "blocked", runID: "run_2", runRevision: 5, resumable: false,
      error: { code: "workflow_route", message: "Flowgraph ended at a route pause" },
    } as const
    executor.state = route
    await engine.tick()
    expect(await store.get(first.jobID)).toMatchObject({ status: "blocked", capacity: { state: "ambiguous" } })
    executor.state = { ...route, inactive: true }
    await engine.tick()
    const blocked = (await store.get(first.jobID))!
    expect(blocked).toMatchObject({ status: "blocked", blocker: { code: "workflow_route" }, capacity: null })
    expect(blocked.executionHistory.map((ref) => ref.runID)).toEqual(["run_1"])
    await expect(engine.resumeWorkflow(first.jobID)).rejects.toThrow(/no continuation/u)

    for (const observation of [
      route,
      { state: "running", runID: "run_2", runRevision: 6 },
      { state: "blocked", error: { code: "run_missing", message: "Flowgraph run is missing" } },
      { ...route, inactive: true, runID: "another_run" },
      { ...route, inactive: true, runRevision: 4 },
    ] satisfies ExecutionObservation[]) {
      executor.state = observation
      await expect(engine.retry(first.jobID)).rejects.toThrow(/verify that the previous Flowgraph execution is inactive/u)
      expect(await store.get(first.jobID)).toEqual(blocked)
      expect(executor.inspectedRunIDs.at(-1)).toBe("run_2")
    }
    expect(executor.starts).toBe(2)

    executor.state = { ...route, inactive: true }
    const retries = await Promise.allSettled([engine.retry(first.jobID), engine.retry(first.jobID)])
    expect(retries.filter(({ status }) => status === "fulfilled")).toHaveLength(1)
    const preserved = {
      workspace: blocked.workspace, publication: review.publication, gate: blocked.gate, feedbackIterations: 1,
      executionHistory: [...blocked.executionHistory, blocked.executionRef],
    }
    expect(await store.get(first.jobID)).toMatchObject({ ...preserved, status: "queued", attempts: 1, executionRef: null })
    expect((await capacity.snapshot()).used).toBe(0)

    executor.state = { state: "running", runID: "run_3", runRevision: 1 }
    await engine.tick()
    await engine.tick()
    expect(await store.get(first.jobID)).toMatchObject({
      ...preserved, status: "running", attempts: 2, executionRef: { runID: "run_3" }, capacity: { state: "active" },
    })
    expect(executor.starts).toBe(3)
    expect(executor.resumes).toBe(0)
    expect(executor.cancels).toBe(0)
    expect(executor.startInputs.at(-1)).toMatchObject({ attempt: 2, workspace: blocked.workspace })
    const objective = executor.startInputs.at(-1)?.objective
    expect(objective).toContain("existing pull request #4")
    expect(objective).toContain("Implement only the remaining work")
    expect(objective).toContain(feedback)
    expect(publisher.publishes).toBe(1)
    expect(await source.getPullRequest("owner/repo", 4)).toMatchObject(source.links[0]!)
    expect(workspace.prepareInputs).toHaveLength(1)
    expect(workspace.cleaned).toBe(0)
    expect(git(directory, "log", "--format=%H")).toBe(history)
    expect(git(directory, "branch", "--show-current")).toBe(blocked.workspace!.branch)
    expect(git(directory, "status", "--porcelain")).toBe("")

    executor.state = { ...route, runID: "run_3", inactive: true }
    await engine.tick()
    await expect(engine.retry(first.jobID)).rejects.toThrow(/Attempt limit 2 reached/u)
    expect(await store.get(first.jobID)).toMatchObject({ status: "blocked", attempts: 2, executionRef: { runID: "run_3" } })
    expect(executor.starts).toBe(3)
  })

  it("leaves an unreserved paused job unchanged when Flowgraph is temporarily unavailable", async () => {
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, store, config, executor, capacity } = await setup({ execution: "workflow", source })
    await engine.tick()
    const job = await injectPausedWorkflow(store, config)
    executor.state = { state: "blocked", runID: "run_1", error: { code: "flowgraph_unavailable", message: "RPC unavailable" } }

    await expect(engine.resumeWorkflow(job.jobID)).rejects.toThrow(/temporarily unavailable/u)

    expect(await store.get(job.jobID)).toMatchObject({ status: "paused", attempts: 1, capacity: null })
    expect((await capacity.snapshot()).used).toBe(0)
    expect(executor.resumes).toBe(0)
  })

  it("does not accelerate discovery after a transition into failed", async () => {
    const executor = new FakeExecutor("agent")
    executor.startError = new PreAdmissionError("invalid agent configuration")
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config } = await setup({ execution: "agent", source, executor, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    await injectJob(store, config, { patch: { status: "queued" } })
    now = 110_000
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("failed")
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
    now = 699_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
    now = 700_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(3)
  })

  it("never treats indefinitely paused work as active", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await injectJob(store, config, { patch: { status: "paused" } })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
    now = 699_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
    now = 700_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(3)
  })

  it("does not keep polling fast for unchanged terminal jobs or timestamp updates", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    const job = await injectJob(store, config, { patch: { status: "completed" } })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    for (const at of [160_000, 220_000, 280_000, 340_000]) {
      now = at
      await store.mutate(job.jobID, (current) => ({
        ...current,
        updatedAt: at,
        task: { ...current.task, updatedAt: new Date(at).toISOString() },
      }))
      await engine.tick()
      expect(src.listReadyCalls).toBe(1)
    }
    now = 399_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now = 400_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("keeps routine discovery at five minutes while local monitoring continues", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src, store, config } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    const job = await injectJob(store, config, { patch: { status: "running" } })
    now = 110_000
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect(src.listReadyCalls).toBe(1)

    for (const at of [170_000, 230_000, 290_000, 350_000, 399_999]) {
      now = at
      await engine.tick()
    }
    expect(src.listReadyCalls).toBe(1)

    now = 400_000
    await store.mutate(job.jobID, (current) => ({
      ...current,
      updatedAt: now,
      task: { ...current.task, updatedAt: new Date(now).toISOString() },
    }))
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)

    now = 699_999
    await store.mutate(job.jobID, (current) => ({
      ...current,
      updatedAt: now,
      task: { ...current.task, updatedAt: new Date(now).toISOString() },
    }))
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)

    now = 700_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(3)

    now = 999_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(3)
    now = 1_000_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(4)
  })

  it("keeps the exact failure deadline when activity occurs during backoff", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    source.listReadyError = new Error("GitHub unavailable")
    const { engine, source: src, store, config } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    expect((await engine.snapshot()).scheduler.lastError).toContain("GitHub poll failed")

    await injectJob(store, config, { patch: { status: "running" } })
    now = 110_000
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect(src.listReadyCalls).toBe(1)

    now = 699_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)

    now = 700_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
    expect((await engine.snapshot()).scheduler.lastError).toContain("GitHub poll failed")

    // Recovery returns to the configured routine interval.
    source.listReadyError = undefined
    await injectJob(store, config, { issueNumber: 13, patch: { status: "queued" } })
    now = 1_899_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
    now = 1_900_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(3)
    expect((await engine.snapshot()).scheduler.lastError).toBeNull()
    now = 2_199_999
    await engine.tick()
    expect(src.listReadyCalls).toBe(3)
    now = 2_200_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(4)
  })

  it("does not discover or dispatch while disabled and resumes after enabling", async () => {
    const source = new FakeSource(issue())
    const base = await setup({ execution: "agent", source, pollIntervalSeconds: 300, capacityLimit: 1 })
    await injectJob(base.store, base.config, { patch: { status: "queued" } })
    await base.engine.setEnabled(false)
    await base.engine.tick()
    expect(base.source.listReadyCalls).toBe(0)
    expect(base.executor.starts).toBe(0)
    expect((await base.engine.snapshot()).jobs[0]?.status).toBe("queued")

    await base.engine.setEnabled(true)
    await base.engine.tick()
    expect(base.source.listReadyCalls).toBe(1)
    expect(base.executor.starts).toBe(1)
    expect((await base.engine.snapshot()).jobs[0]?.status).toBe("running")
  })

  it("does not discover or dispatch while paused and resumes after unpausing", async () => {
    const source = new FakeSource(issue())
    const base = await setup({ execution: "agent", source, pollIntervalSeconds: 300, capacityLimit: 1 })
    await injectJob(base.store, base.config, { patch: { status: "queued" } })
    await base.engine.setPaused(true)
    await base.engine.tick()
    expect(base.source.listReadyCalls).toBe(0)
    expect(base.executor.starts).toBe(0)
    expect((await base.engine.snapshot()).jobs[0]?.status).toBe("queued")

    await base.engine.setPaused(false)
    await base.engine.tick()
    expect(base.source.listReadyCalls).toBe(1)
    expect(base.executor.starts).toBe(1)
    expect((await base.engine.snapshot()).jobs[0]?.status).toBe("running")
  })
})

describe("approval polling", () => {
  it("reads approval decisions only at the configured throttle and once per tick", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({
      execution: "agent",
      source,
      now: () => now,
      pollIntervalSeconds: 300,
      decisionPollMs: 10_000,
    })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    const approvalReads = src.approvalReads
    const controlReads = src.controlReads
    const discoveries = src.listReadyCalls
    expect(approvalReads).toBe(1)

    now = 109_999
    await engine.tick()
    expect(src.approvalReads).toBe(approvalReads)
    expect(src.controlReads).toBe(controlReads)
    expect(src.listReadyCalls).toBe(discoveries)

    now = 110_000
    await engine.tick()
    expect(src.approvalReads).toBe(approvalReads + 1)
    expect(src.controlReads).toBe(controlReads)
    expect(src.listReadyCalls).toBe(discoveries)
  })

  it("uses a 60-second default approval interval when routine sync is longer", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({
      execution: "agent",
      source,
      now: () => now,
      pollIntervalSeconds: 300,
      decisionPollMs: 60_000,
    })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    const before = src.approvalReads
    now = 159_999
    await engine.tick()
    expect(src.approvalReads).toBe(before)
    now = 160_000
    await engine.tick()
    expect(src.approvalReads).toBe(before + 1)
    expect(src.listReadyCalls).toBe(1)
  })

  it("does not repeat an approval read when a slow tick outlives the throttle", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({
      execution: "agent",
      source,
      now: () => now,
      pollIntervalSeconds: 300,
      decisionPollMs: 10_000,
    })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    const before = src.approvalReads
    source.onApprovalRead = () => {
      now += 10_000
    }
    now += 10_000
    await engine.tick()
    expect(src.approvalReads).toBe(before + 1)
  })

  it("reads approval decisions once per tick with a zero throttle", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({
      execution: "agent",
      source,
      now: () => now,
      pollIntervalSeconds: 300,
      decisionPollMs: 0,
    })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    const before = src.approvalReads
    await engine.tick()
    expect(src.approvalReads).toBe(before + 1)
  })

  it("keeps approval polling while paused without discovery or dispatch", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({
      execution: "agent",
      source,
      now: () => now,
      pollIntervalSeconds: 300,
      decisionPollMs: 10_000,
    })
    await engine.tick()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")
    const approvalReads = src.approvalReads
    const discoveries = src.listReadyCalls
    const starts = executor.starts

    await engine.setPaused(true)
    now = 105_000
    await engine.tick()
    expect(src.approvalReads).toBe(approvalReads)
    now = 110_000
    await engine.tick()
    expect(src.approvalReads).toBe(approvalReads + 1)
    expect(src.listReadyCalls).toBe(discoveries)
    expect(executor.starts).toBe(starts)
  })
})

describe("adaptive polling extras", () => {
  it("manual refresh resets the discovery deadline", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    const { engine, source: src } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now += 100_000
    await engine.refresh()
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("supports workflow execution backend", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src } = await setup({ execution: "workflow", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    now += 300_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("completes a Flowgraph no-change outcome when the assigned worktree is unchanged", async () => {
    const base = await setup({ execution: "workflow", publication: true })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    base.workspace.stateValue.headSHA = job.workspace!.baseSHA
    base.executor.state = { state: "completed", workflowOutcome: "no_change", summary: "No changes needed" }

    await base.engine.tick()

    expect(await base.store.get(job.jobID)).toMatchObject({ status: "completed", completion: { workflowOutcome: "no_change" } })
    expect(base.publisher.publishes).toBe(0)
  })

  it("supports agent execution backend", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    const { engine, source: src, executor } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await engine.tick()
    expect(src.listReadyCalls).toBe(1)
    expect(executor.starts).toBe(1)
    now += 300_000
    await engine.tick()
    expect(src.listReadyCalls).toBe(2)
  })

  it("does not retry a failed label mutation on each scheduler tick", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.applyLabelsError = new Error("temporary GitHub failure")
    const { engine, source: src } = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })

    await engine.tick()
    expect(src.applyLabelsCalls).toBe(1)
    now += 1_000
    await engine.tick()
    expect(src.applyLabelsCalls).toBe(1)
  })

  it("backs off a failed blocker comment instead of retrying every second", async () => {
    let now = 100_000
    const source = new FakeSource(issue())
    source.issues = []
    source.upsertError = new Error("temporary GitHub failure")
    const base = await setup({ execution: "agent", source, now: () => now, pollIntervalSeconds: 300 })
    await injectJob(base.store, base.config, { patch: { status: "blocked", blocker: {
      code: "workspace_conflict", message: "Worktree needs attention", at: now, action: "Inspect the assigned worktree",
    } } })

    await base.engine.tick()
    expect(source.upserts).toBe(1)
    now += 1_000
    await base.engine.tick()
    expect(source.upserts).toBe(1)
  })

  it("retains a completed candidate through rate limiting and resumes publication without rerunning", async () => {
    let now = 100_000
    const validator = new FakeExecutor("agent")
    const base = await setup({ execution: "workflow", validator, now: () => now, pollIntervalSeconds: 300 })
    await base.engine.tick()
    const original = (await base.store.list())[0]!
    base.executor.state = { state: "completed", summary: "Saved implementation" }
    const retryAt = now + 60_000
    base.source.issueStateError = new GitHubError("GitHub HTTP 429", "rate_limit", true, retryAt)

    await base.engine.tick()
    const deferred = (await base.store.get(original.jobID))!
    expect(deferred).toMatchObject({
      status: "blocked",
      attempts: 1,
      feedbackIterations: 0,
      completion: { summary: "Saved implementation", retryAt },
      blocker: { code: "external_state_deferred" },
    })
    expect(base.executor.starts).toBe(1)
    expect(validator.starts).toBe(0)
    expect(base.publisher.publishes).toBe(0)

    const issueReads = base.source.issueStateCalls
    now = retryAt - 1
    await base.engine.tick()
    expect(base.source.issueStateCalls).toBe(issueReads)
    expect(base.publisher.publishes).toBe(0)

    now = retryAt
    base.source.issueStateError = undefined
    await base.engine.tick()
    expect(base.publisher.publishes).toBe(1)
    expect(base.executor.starts).toBe(1)
    expect(validator.starts).toBe(0)
  })
})

describe("priority scheduling", () => {
  it("dispatches high before normal before low, then admission time and task key", async () => {
    const now = 1_000_000
    const entries = [
      { jobID: "tf_low", number: 16, labels: ["priority-low"], createdAt: 100 },
      { jobID: "tf_normal_late", number: 15, labels: ["priority-normal"], createdAt: 300 },
      { jobID: "tf_normal_early_b", number: 14, labels: ["priority-normal"], createdAt: 200 },
      { jobID: "tf_default", number: 13, labels: [], createdAt: 200 },
      { jobID: "tf_high", number: 12, labels: ["priority-high"], createdAt: 400 },
    ]
    const source = new FakeSource(priorityIssue(entries[0]!.number, entries[0]!.labels, entries[0]!.createdAt))
    for (const entry of entries.slice(1)) {
      source.issues.push(priorityIssue(entry.number, entry.labels, entry.createdAt))
    }
    const base = await setup({
      execution: "workflow",
      publication: false,
      source,
      concurrency: entries.length,
      capacityLimit: entries.length,
      now: () => now,
    })
    for (const entry of entries) {
      const task = source.issues.find((item) => item.number === entry.number)!
      await base.store.create(
        createJob({
          projectKey: "project",
          issue: task,
          execution: { type: "workflow", name: "development" },
          idempotencyKey: `github:owner/repo#${entry.number}`,
          statusLabels: base.config.config.source.status_labels,
          now: entry.createdAt,
          jobID: entry.jobID,
        }),
      )
    }
    await base.engine.tick()
    expect(base.executor.startedJobIDs).toEqual([
      "tf_high",
      "tf_default",
      "tf_normal_early_b",
      "tf_normal_late",
      "tf_low",
    ])
  })

  it("applies a queued priority change on the next poll without changing admission order", async () => {
    let now = 1_100_000
    const normal = priorityIssue(20, ["agent-ready", "priority-normal"], now - 10)
    const changing = priorityIssue(21, ["agent-ready", "priority-low"], now - 5)
    const source = new FakeSource(normal)
    source.issues.push(changing)
    const base = await setup({
      execution: "workflow",
      publication: false,
      source,
      now: () => now,
    })
    const blocker = await base.capacity.acquire({ projectKey: "other", jobID: "other-job" })
    expect(blocker).toBeDefined()
    await base.engine.tick()
    const before = await base.store.list()
    expect(before).toHaveLength(2)
    const normalJob = before.find((job) => job.task.issueNumber === 20)!
    const changingJob = before.find((job) => job.task.issueNumber === 21)!
    expect(normalJob.priority).toBe("normal")
    expect(changingJob.priority).toBe("low")
    expect(normalJob.createdAt).toBe(changingJob.createdAt)
    expect(base.executor.starts).toBe(0)

    source.issues[1] = { ...source.issues[1]!, labels: ["agent-ready", "priority-high"] }
    await base.capacity.release(blocker!)
    now += 5_000
    await base.engine.tick()
    const after = await base.store.list()
    expect(after.find((job) => job.jobID === changingJob.jobID)?.priority).toBe("high")
    expect(after.find((job) => job.jobID === normalJob.jobID)?.createdAt).toBe(normalJob.createdAt)
    expect(base.executor.startedJobIDs).toEqual([changingJob.jobID])
    expect((await base.store.get(normalJob.jobID))?.status).toBe("queued")
  })

  it("refreshes queued priorities when capacity becomes available before the next poll", async () => {
    let now = 1_900_000
    const first = priorityIssue(70, ["agent-ready", "priority-high"], now - 10)
    const second = priorityIssue(71, ["agent-ready", "priority-normal"], now - 5)
    const source = new FakeSource(first)
    source.issues.push(second)
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    const blocker = await base.capacity.acquire({ projectKey: "other", jobID: "other-job" })
    expect(blocker).toBeDefined()

    await base.engine.tick()
    now += 1_000
    await base.engine.tick()
    const before = await base.store.list()
    expect(before).toHaveLength(2)
    const priorHigh = before.find((job) => job.task.issueNumber === 70)!
    const priorNormal = before.find((job) => job.task.issueNumber === 71)!
    expect(base.executor.starts).toBe(0)
    expect(base.source.listReadyCalls).toBe(1)

    source.issues[0] = { ...source.issues[0]!, labels: ["agent-ready", "priority-low"] }
    source.issues[1] = { ...source.issues[1]!, labels: ["agent-ready", "priority-high"] }
    await base.capacity.release(blocker!)
    now += 1_000
    await base.engine.tick()

    expect(base.source.listReadyCalls).toBe(1)
    expect(base.executor.startedJobIDs).toEqual([priorNormal.jobID])
    const after = await base.store.list()
    expect(after).toHaveLength(2)
    expect(after.find((job) => job.jobID === priorNormal.jobID)).toMatchObject({ status: "running", priority: "high" })
    expect(after.find((job) => job.jobID === priorHigh.jobID)).toMatchObject({
      status: "queued",
      priority: "low",
      attempts: 0,
    })
  })

  it("refreshes queued priorities when a running job releases capacity", async () => {
    let now = 1_950_000
    const runningTask = priorityIssue(80, ["agent-ready", "priority-high"], now - 10)
    const normalTask = priorityIssue(81, ["agent-ready", "priority-normal"], now - 5)
    const lowTask = priorityIssue(82, ["agent-ready", "priority-low"], now)
    const source = new FakeSource(runningTask)
    source.issues.push(normalTask, lowTask)
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })

    await base.engine.tick()
    const first = await base.store.list()
    const running = first.find((job) => job.task.issueNumber === 80)!
    const normal = first.find((job) => job.task.issueNumber === 81)!
    const low = first.find((job) => job.task.issueNumber === 82)!
    expect(running.status).toBe("running")
    expect(running.executionRef?.runID).toBeDefined()
    now += 1_000
    await base.engine.tick()
    expect(base.source.listReadyCalls).toBe(1)
    expect(base.executor.startedJobIDs).toEqual([running.jobID])

    source.issues[1] = { ...source.issues[1]!, labels: ["agent-ready", "priority-low"] }
    source.issues[2] = { ...source.issues[2]!, labels: ["agent-ready", "priority-high"] }
    base.executor.state = {
      state: "completed",
      runID: running.executionRef?.runID,
      sessionID: running.executionRef?.sessionID,
    }
    now += 1_000
    await base.engine.tick()

    expect(base.source.listReadyCalls).toBe(1)
    expect(base.executor.startedJobIDs).toEqual([running.jobID, low.jobID])
    const after = await base.store.list()
    expect(after.find((job) => job.jobID === low.jobID)).toMatchObject({ status: "running", priority: "high" })
    expect(after.find((job) => job.jobID === normal.jobID)).toMatchObject({
      status: "queued",
      priority: "low",
      attempts: 0,
    })
  })

  it("uses the highest conflicting priority label and explains the conflict", async () => {
    const now = 1_200_000
    const source = new FakeSource(priorityIssue(30, ["agent-ready", "priority-low", "priority-normal", "priority-high"], now))
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    await base.engine.tick()
    const job = (await base.store.list())[0]!
    expect(job.priority).toBe("high")
    const conflicts = (await base.engine.snapshot()).warnings.filter((warning) =>
      warning.includes("conflicting priority labels"),
    )
    expect(conflicts).toEqual([
      "Issue #30 has conflicting priority labels priority-high, priority-normal, priority-low; using high.",
    ])
  })

  it("does not admit priority-only or unauthorized ready issues", async () => {
    const now = 1_300_000
    const priorityOnly = priorityIssue(31, ["priority-high"], now)
    const unauthorized = { ...priorityIssue(32, ["agent-ready", "priority-high"], now), enqueuedBy: "mallory" }
    const source = new FakeSource(priorityOnly)
    source.issues.push(unauthorized)
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    await base.engine.tick()
    expect(await base.store.list()).toHaveLength(0)
    expect(base.executor.starts).toBe(0)
  })

  it("never lets priority bypass disabled or paused automation", async () => {
    const now = 1_400_000
    const disabledSource = new FakeSource(priorityIssue(40, ["priority-high"], now))
    const disabled = await setup({
      execution: "workflow",
      publication: false,
      schedulerEnabled: false,
      source: disabledSource,
      now: () => now,
    })
    const disabledJob = await disabled.store.create(priorityJob(disabled.config, disabledSource.issues[0]!, "tf_disabled", now))
    await disabled.engine.tick()
    expect((await disabled.store.get(disabledJob.jobID))?.status).toBe("queued")
    expect(disabled.executor.starts).toBe(0)

    const pausedSource = new FakeSource(priorityIssue(41, ["priority-high"], now))
    const paused = await setup({ execution: "workflow", publication: false, source: pausedSource, now: () => now })
    const pausedJob = await paused.store.create(priorityJob(paused.config, pausedSource.issues[0]!, "tf_paused", now))
    await paused.engine.setPaused(true)
    await paused.engine.tick()
    expect((await paused.store.get(pausedJob.jobID))?.status).toBe("queued")
    expect(paused.executor.starts).toBe(0)
  })

  it("does not dispatch a high-priority job beyond global capacity", async () => {
    const now = 1_500_000
    const source = new FakeSource(priorityIssue(42, ["priority-high"], now))
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    const blocker = await base.capacity.acquire({ projectKey: "other", jobID: "other-job" })
    const job = await base.store.create(priorityJob(base.config, source.issues[0]!, "tf_capacity", now))
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.status).toBe("queued")
    expect(base.executor.starts).toBe(0)
    await base.capacity.release(blocker!)
    await base.engine.tick()
    expect((await base.store.get(job.jobID))?.status).toBe("running")
    expect(base.executor.starts).toBe(1)
  })

  it("keeps high-priority work behind retry backoff and a blocked state", async () => {
    const now = 1_600_000
    const source = new FakeSource(priorityIssue(43, ["priority-high"], now))
    source.issues.push(priorityIssue(44, ["priority-high"], now))
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    const failed = await base.store.create(priorityJob(base.config, source.issues[0]!, "tf_backoff", now))
    await base.store.mutate(failed.jobID, (current) => ({
      ...current,
      status: "failed",
      attempts: 1,
      retryAt: now + 60_000,
      lastError: "retry later",
    }))
    const blocked = await base.store.create(priorityJob(base.config, source.issues[1]!, "tf_blocked", now))
    await base.store.mutate(blocked.jobID, (current) => ({
      ...current,
      status: "blocked",
      blocker: { code: "dependency_blocked", message: "waiting for an external dependency", at: now },
    }))
    await base.engine.tick()
    expect((await base.store.get(failed.jobID))?.status).toBe("failed")
    expect((await base.store.get(blocked.jobID))?.status).toBe("blocked")
    expect(base.executor.starts).toBe(0)
  })

  it("does not preempt a running lower-priority job when a higher-priority job is queued", async () => {
    const now = 1_700_000
    const source = new FakeSource(priorityIssue(50, ["agent-ready", "priority-low"], now))
    source.issues.push(priorityIssue(51, ["priority-high"], now))
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    await base.engine.tick()
    const running = (await base.store.list())[0]!
    expect(running.status).toBe("running")
    expect(running.priority).toBe("low")
    const high = await base.store.create(priorityJob(base.config, source.issues[1]!, "tf_waiting_high", now))
    await base.engine.tick()
    expect((await base.store.get(running.jobID))?.status).toBe("running")
    expect((await base.store.get(running.jobID))?.attempts).toBe(1)
    expect((await base.store.get(high.jobID))?.status).toBe("queued")
    expect(base.executor.starts).toBe(1)
  })

  it("keeps priority ordering and one job per issue across repeated polls and restart", async () => {
    let now = 1_800_000
    const high = priorityIssue(60, ["agent-ready", "priority-high"], now)
    const low = priorityIssue(61, ["agent-ready", "priority-low"], now)
    const source = new FakeSource(high)
    source.issues.push(low)
    const base = await setup({ execution: "workflow", publication: false, source, now: () => now })
    const blocker = await base.capacity.acquire({ projectKey: "other", jobID: "other-job" })
    await base.engine.tick()
    now += 5_000
    await base.engine.tick()
    const before = await base.store.list()
    expect(before).toHaveLength(2)
    const highJob = before.find((job) => job.task.issueNumber === 60)!
    const lowJob = before.find((job) => job.task.issueNumber === 61)!
    expect(highJob.priority).toBe("high")
    expect(lowJob.priority).toBe("low")
    expect(highJob.createdAt).toBe(lowJob.createdAt)

    await base.capacity.release(blocker!)
    now += 10_000
    const restarted = await setup({
      execution: "workflow",
      publication: false,
      source,
      store: base.store,
      capacity: base.capacity,
      executor: base.executor,
      workspace: base.workspace,
      publisher: base.publisher,
      now: () => now,
    })
    await restarted.engine.tick()
    expect(base.executor.startedJobIDs).toEqual([highJob.jobID])
    expect(await base.store.list()).toHaveLength(2)
    expect((await base.store.get(lowJob.jobID))?.priority).toBe("low")
  })
})


function issueWith(overrides: Partial<IssueTask>): IssueTask {
  return {
    ...issue(),
    ...overrides,
    url: overrides.url ?? `https://github.com/owner/repo/issues/${overrides.number ?? 12}`,
  }
}

function mergedPull(number: number): LinkedPullRequest {
  return { number, url: `https://github.com/owner/repo/pull/${number}`, state: "merged" }
}

describe("task dependencies", () => {
  it("refreshes prerequisites at their deadline and verifies the live ready event before starting", async () => {
    let now = 1_800_000_000_000
    const source = new FakeSource(issueWith({ body: "Depends on: #14", enqueuedAt: now - 1_000 }))
    const authorize = vi.spyOn(source, "authorizeAdmission")
    const { capacity, config, engine, executor, store, workspace } = await setup({
      execution: "agent", source, pollIntervalSeconds: 300, now: () => now,
    })
    const prepare = workspace.prepare.bind(workspace)
    vi.spyOn(workspace, "prepare").mockImplementation(async (input) => {
      // The authorized user reapplies the label while the worktree is being prepared.
      source.issues[0] = { ...source.issues[0]!, enqueuedAt: now }
      return await prepare(input)
    })
    const started = vi.spyOn(executor, "start")
    await engine.tick()
    const job = (await store.list())[0]!
    expect(job.dependencies?.blockers[0]?.issueNumber).toBe(14)
    expect(authorize).toHaveBeenCalledTimes(1)

    source.dependencyIssues.set(14, { state: "closed", stateReason: "completed", body: "" })
    now += 299_000
    await engine.tick()
    expect(started).not.toHaveBeenCalled()

    const held = await capacity.acquire({ projectKey: "other", jobID: "other-job" })
    now += 1_000
    await engine.tick()
    expect((await store.get(job.jobID))?.dependencies?.blockers).toEqual([])
    const routineReads = source.issueStateCalls
    now += 1_000
    await engine.tick()
    expect(source.issueStateCalls).toBe(routineReads)
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(started).not.toHaveBeenCalled()

    await capacity.release(held!)
    now += 1_000
    await engine.tick()
    expect(started).toHaveBeenCalledTimes(1)
    expect(source.issueStateCalls).toBeGreaterThan(routineReads)
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(authorize.mock.invocationCallOrder[1]!).toBeLessThan(started.mock.invocationCallOrder[0]!)
    expect(source.issues[0]?.labels).toContain(config.config.source.labels[0])
    expect(await store.get(job.jobID)).toMatchObject({ status: "running", admission: job.admission, labels: { ready: [] } })
    expect(executor.startInputs[0]?.task?.enqueuedAt).toBe(job.admission?.admittedAt)
  })

  it("does not start an executor if the issue closes during workspace preparation", async () => {
    const { capacity, engine, executor, source, store, workspace } = await setup({ execution: "agent" })
    const prepare = workspace.prepare.bind(workspace)
    vi.spyOn(workspace, "prepare").mockImplementation(async (input) => {
      source.issueState = "closed"
      return await prepare(input)
    })

    await engine.tick()

    expect(executor.starts).toBe(0)
    expect((await store.list())[0]).toMatchObject({
      status: "cancelled", attempts: 0, externalOutcome: { kind: "closed" }, capacity: null,
    })
    expect(await capacity.snapshot()).toMatchObject({ used: 0 })
  })

  it("bounds actual GitHub requests over an idle hour of scheduler ticks", async () => {
    const start = 1_800_000_000_000
    const pollMs = 300_000
    let now = start
    const requests: string[] = []
    const liveReadyAt = new Date(start - 2_000).toISOString()
    const client = new GitHubClient({
      cwd: "/tmp",
      repository: "owner/repo",
      runner: {
        async run(command, args) {
          const endpoint = args.find((item) => item.startsWith("repos/") || item === "user")
          if (endpoint) requests.push(endpoint)
          let response: unknown = []
          if (endpoint === "repos/owner/repo") {
            response = { full_name: "owner/repo", default_branch: "main", permissions: { push: true } }
          } else if (endpoint === "user") {
            response = { login: "taskfeed" }
          } else if (args[0] === "label") {
            response = ["agent-ready", "agent-running", "agent-review", "agent-blocked", "agent-completed"].map((name) => ({ name }))
          } else if (endpoint?.includes("/issues/21/timeline")) {
            response = [{ event: "labeled", actor: { login: "alice" }, label: { name: "agent-ready" }, created_at: liveReadyAt }]
          } else {
            const number = Number(endpoint?.match(/\/issues\/(\d+)$/u)?.[1])
            if (number) {
              response = {
                number,
                title: `Issue ${number}`,
                html_url: `https://github.com/owner/repo/issues/${number}`,
                body: number === 12 || number === 13 ? "Depends on: #14" : "",
                state: "open",
                updated_at: liveReadyAt,
                labels: number === 21 ? ["agent-ready", "agent-blocked"] : [],
              }
            }
          }
          return { command, args, exitCode: 0, stdout: JSON.stringify(response), stderr: "" }
        },
      },
    })
    const backendSource = new GitHubSource({
      client, repository: "owner/repo", logger: new MemoryLogger(), snapshotCacheMs: pollMs, now: () => now,
    })
    const base = await setup({ execution: "workflow", backendSource, pollIntervalSeconds: 300, now: () => now })
    for (const number of [12, 13, 20, 21, ...Array.from({ length: 10 }, (_, index) => 100 + index)]) {
      const task = issueWith({ number, labels: number === 21 ? ["agent-ready"] : [], enqueuedAt: start - 1_000 })
      const job = priorityJob(base.config, task, `tf_poll_${number}`, start - 1_000)
      if (number === 20 || number === 21) {
        const failed: Job = {
          ...job, status: "failed", attempts: 2, preparationFailures: 4,
          labels: { ...job.labels, applied: ["agent-blocked"] },
        }
        await base.store.create({
          ...failed,
          ...(number === 21 ? { admission: {
            repository: task.repository, issueNumber: number, issueURL: task.url, actor: "alice", admittedAt: task.enqueuedAt,
            labels: [{ name: "agent-ready", actor: "alice", at: new Date(task.enqueuedAt).toISOString() }],
          } } : {}),
          blockerCommentHash: stableHash(blockerComment(failed), 64),
        })
      } else if (number >= 100) {
        await base.store.create({ ...job, status: "completed", resultCommentID: number, labels: { ready: [], applied: ["agent-completed"] } })
      } else {
        await base.store.create(job)
      }
    }

    for (; now < start + 3_600_000; now += 1_000) await base.engine.tick()

    expect(await base.capacity.snapshot()).toMatchObject({ used: 0 })
    expect(base.executor.starts).toBe(0)
    expect((await base.store.get("tf_poll_12"))?.dependencies?.blockers[0]?.issueNumber).toBe(14)
    expect((await base.store.get("tf_poll_13"))?.dependencies?.blockers[0]?.issueNumber).toBe(14)
    const issueReads = requests.filter((endpoint) => /\/issues\/\d+$/u.test(endpoint))
    expect({ requests: requests.length, issueReads: issueReads.length }).toEqual({ requests: 112, issueReads: 85 })
    for (const number of [12, 13]) {
      expect(issueReads.filter((endpoint) => endpoint === `repos/owner/repo/issues/${number}`)).toHaveLength(24)
    }
    expect(issueReads.some((endpoint) => /\/issues\/10\d$/u.test(endpoint))).toBe(false)
    expect((await client.diagnostics()).knownApiRequests).toBe(requests.length)
  }, 30_000)

  it("keeps dependent work queued without capacity, attempts, ready-label loss or per-tick polling", async () => {
    let now = 100_000
    const source = new FakeSource(issueWith({ body: "Depends on: #14" }))
    source.dependencyIssues.set(14, { state: "open", stateReason: null, body: "" })
    const { engine, executor, store, capacity } = await setup({ execution: "agent", source, now: () => now })

    await engine.tick()
    let job = (await store.list())[0]!
    expect(job.status).toBe("queued")
    expect(job.attempts).toBe(0)
    expect(job.dependencies?.declared).toEqual([14])
    expect(job.dependencies?.blockers[0]?.issueNumber).toBe(14)
    expect(job.admission).toBeDefined()
    expect(job.labels.ready).toContain("agent-ready")
    expect(source.issues[0]?.labels).toContain("agent-ready")
    expect(executor.starts).toBe(0)
    expect(await capacity.snapshot()).toMatchObject({ used: 0, ambiguous: 0 })
    const view = (await engine.snapshot()).jobs[0]!
    expect(view.status).toBe("queued")
    expect(view.queueReason).toContain("#14")
    expect(view.queueReason).toContain("still open")

    const calls = source.dependencyCalls.filter((number) => number === 12).length
    await engine.tick()
    expect(source.dependencyCalls.filter((number) => number === 12)).toHaveLength(calls)
    now += 30_000
    await engine.tick()
    expect(source.dependencyCalls.filter((number) => number === 12).length).toBeGreaterThan(calls)
    expect((await store.list())[0]?.attempts).toBe(0)
    expect((await capacity.snapshot()).used).toBe(0)
  })

  it("dispatches only after every prerequisite is verifiably complete", async () => {
    let now = 100_000
    const source = new FakeSource(issueWith({ body: "Depends on: #14, #15" }))
    source.dependencyIssues.set(14, { state: "closed", stateReason: "completed", body: "" })
    source.dependencyIssues.set(15, { state: "open", stateReason: null, body: "" })
    source.dependencyLinks.set(14, [mergedPull(20)])
    const { engine, executor, store } = await setup({ execution: "agent", source, now: () => now })

    await engine.tick()
    expect(executor.starts).toBe(0)
    expect((await store.list())[0]?.dependencies?.blockers.map((blocker) => blocker.issueNumber)).toEqual([15])

    source.dependencyIssues.set(15, { state: "closed", stateReason: "completed", body: "" })
    source.dependencyLinks.set(15, [mergedPull(21)])
    now += 30_000
    await engine.tick()
    const dispatched = (await store.list())[0]!
    expect(dispatched.status).toBe("running")
    expect(dispatched.attempts).toBe(1)
    expect(dispatched.dependencies?.blockers).toEqual([])
    expect(executor.starts).toBe(1)
  })

  it("lets unrelated eligible work dispatch while another job waits for prerequisites", async () => {
    const source = new FakeSource(issueWith({ body: "Depends on: #14" }))
    source.issues.push(issueWith({ number: 13, title: "Independent work", body: "No dependencies." }))
    source.dependencyIssues.set(14, { state: "open", stateReason: null, body: "" })
    const { engine, executor, store, capacity } = await setup({ execution: "agent", source })

    await engine.tick()
    const jobs = await store.list()
    expect(jobs.find((job) => job.task.issueNumber === 12)?.status).toBe("queued")
    expect(jobs.find((job) => job.task.issueNumber === 13)?.status).toBe("running")
    expect(jobs.find((job) => job.task.issueNumber === 12)?.attempts).toBe(0)
    expect((await capacity.snapshot()).used).toBe(1)
    expect(executor.starts).toBe(1)
    const waiting = (await engine.snapshot()).jobs.find((job) => job.task.issueNumber === 12)!
    expect(waiting.queueReason).toContain("#14")
    expect(waiting.queueReason).not.toContain("capacity")
  })

  it("re-evaluates persisted dependencies after a restart and releases waiting work", async () => {
    let now = 100_000
    const source = new FakeSource(issueWith({ body: "Depends on: #14" }))
    source.dependencyIssues.set(14, { state: "open", stateReason: null, body: "" })
    const first = await setup({ execution: "agent", source, now: () => now })
    await first.engine.tick()
    expect((await first.store.list())[0]?.status).toBe("queued")
    expect(first.executor.starts).toBe(0)

    const restarted = await setup({
      execution: "agent",
      source,
      store: first.store,
      capacity: first.capacity,
      now: () => now,
    })
    await restarted.engine.tick()
    expect(restarted.executor.starts).toBe(0)

    source.dependencyIssues.set(14, { state: "closed", stateReason: "completed", body: "" })
    source.dependencyLinks.set(14, [mergedPull(22)])
    now += 30_000
    await restarted.engine.tick()
    expect(restarted.executor.starts).toBe(1)
    expect((await restarted.store.list())[0]?.status).toBe("running")
  })

  it("applies edited or removed declarations while the job is queued", async () => {
    let now = 100_000
    const source = new FakeSource(issueWith({ body: "Depends on: #14" }))
    source.dependencyIssues.set(14, { state: "open", stateReason: null, body: "" })
    source.dependencyIssues.set(15, { state: "open", stateReason: null, body: "" })
    const { engine, executor, store } = await setup({ execution: "agent", source, now: () => now })
    await engine.tick()
    expect(executor.starts).toBe(0)

    const editable = source.issues[0] as { body: string }
    editable.body = "Depends on: #15"
    now += 30_000
    await engine.tick()
    const edited = (await store.list())[0]!
    expect(edited.dependencies?.declared).toEqual([15])
    expect(edited.dependencies?.blockers[0]?.issueNumber).toBe(15)
    expect(executor.starts).toBe(0)

    editable.body = "Dependencies were removed."
    now += 30_000
    await engine.tick()
    expect((await store.list())[0]?.status).toBe("running")
    expect(executor.starts).toBe(1)
  })

  it("refuses an explicit dispatch with the prerequisite reason and acquires nothing", async () => {
    const source = new FakeSource(issueWith({ body: "Depends on: #14" }))
    source.dependencyIssues.set(14, { state: "open", stateReason: null, body: "" })
    const { engine, store, capacity, executor } = await setup({ execution: "agent", source })
    await engine.tick()
    const job = (await store.list())[0]!
    await expect(engine.dispatch(job.jobID)).rejects.toThrow(/Waiting for dependencies: #14/)
    expect((await store.list())[0]?.attempts).toBe(0)
    expect((await capacity.snapshot()).used).toBe(0)
    expect(executor.starts).toBe(0)
  })

  it("forces a fresh dependency read on explicit manual refresh", async () => {
    let now = 100_000
    const source = new FakeSource(issueWith({ body: "Depends on: #14" }))
    source.dependencyIssues.set(14, { state: "open", stateReason: null, body: "" })
    const { engine, executor } = await setup({ execution: "agent", source, now: () => now })
    await engine.tick()
    expect(executor.starts).toBe(0)

    source.dependencyIssues.set(14, { state: "closed", stateReason: "completed", body: "" })
    source.dependencyLinks.set(14, [mergedPull(24)])
    // Still inside the normal 30-second cache window.
    await engine.refreshNow()
    expect(executor.starts).toBe(1)
  })

  it("fails closed on a transient dependency read and recovers on fresh evidence", async () => {
    let now = 100_000
    const source = new FakeSource(issueWith({ body: "Depends on: #14" }))
    source.dependencyIssues.set(14, { state: "closed", stateReason: "completed", body: "" })
    source.dependencyLinks.set(14, [mergedPull(23)])
    source.dependencyErrors.set(14, new Error("GitHub unavailable"))
    const { engine, executor, store } = await setup({ execution: "agent", source, now: () => now })
    await engine.tick()
    const waiting = (await store.list())[0]!
    expect(waiting.status).toBe("queued")
    expect(waiting.dependencies?.blockers[0]?.reason).toContain("could not be verified")
    expect(executor.starts).toBe(0)

    source.dependencyErrors.delete(14)
    now += 30_000
    await engine.tick()
    expect((await store.list())[0]?.status).toBe("running")
    expect(executor.starts).toBe(1)
  })
})

describe("priority and dependency scheduling", () => {
  it("dispatches an eligible lower-priority job when a higher-priority job is dependency-blocked", async () => {
    const now = 1_900_000
    const dep = issueWith({ number: 30, title: "Dep", body: "dep body", labels: [], enqueuedAt: now - 20 })
    const high = { ...priorityIssue(31, ["agent-ready", "priority-high"], now - 10), body: "Depends on: #30" }
    const low = priorityIssue(32, ["agent-ready", "priority-low"], now - 5)
    const source = new FakeSource(dep)
    source.issues.push(high, low)
    const base = await setup({ execution: "workflow", publication: false, source, concurrency: 1, capacityLimit: 1, now: () => now })
    await base.store.create(priorityJob(base.config, high, "tf_high_dep", now - 10))
    await base.store.create(priorityJob(base.config, low, "tf_low_ok", now - 5))

    await base.engine.tick()

    const jobs = await base.store.list()
    const started = jobs.find((j) => j.jobID === base.executor.startedJobIDs[0])
    expect(started?.task.issueNumber).toBe(32)
    expect(jobs.find((j) => j.task.issueNumber === 31)?.status).toBe("queued")
  })
})
