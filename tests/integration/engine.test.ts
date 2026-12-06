import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import type { LoadedConfig } from "../../src/config/load.js"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import { PreAdmissionError } from "../../src/core/ports.js"
import type {
  CapacityPort,
  Executor,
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
import { stableHash } from "../../src/util/ids.js"

const decisionTime = new Date(Date.now() + 5_000).toISOString()
const dirs: string[] = []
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
  loadContextError?: Error
  listReadyError?: Error
  listReadyCalls = 0
  issueState: "open" | "closed" | "missing" = "open"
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
  async getIssueState() {
    this.issueStateCalls++
    if (this.issueStateError) throw this.issueStateError
    return this.issueState
  }
  async getComment(_repository: string, _issueNumber: number, commentID: number) {
    const published = this.comments.find((comment) => comment.id === commentID)
    if (published) {
      return { id: published.id, author: "taskfeed", body: published.body, createdAt: decisionTime, updatedAt: decisionTime }
    }
    return this.decisions.find((comment) => comment.id === commentID)
  }
  async getPullRequest(_repository: string, pullRequestNumber: number) {
    const link = this.links.find((item) => item.number === pullRequestNumber)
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
  async readDecisions() {
    return this.decisions
  }
  async applyLabels(input: { add: readonly string[]; remove: readonly string[] }) {
    this.labels.push({ add: [...input.add], remove: [...input.remove] })
    const issue = this.issues[0]! as IssueTask & { labels: string[] }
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
  async listLinkedPullRequests() {
    const branch = `taskfeed/issue-${this.issues[0]?.number ?? 1}-abcdef12`
    return this.links.map((link) => ({ ...link, headRef: link.headRef ?? branch }))
  }
}

class FakeExecutor implements Executor {
  readonly mode: "agent" | "workflow"
  starts = 0
  startInputs: Array<{ requestID?: string; objective?: string }> = []
  private readonly requestRuns = new Map<string, string>()
  submits = 0
  responds: Array<{ kind: string; feedback: string }> = []
  cancels = 0
  inspectedRunIDs: Array<string | undefined> = []
  cancelConfirmed = true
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
  async start(input?: { requestID?: string; objective?: string }) {
    this.starts++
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
  async submit() {
    this.submits++
    if (this.submitError) throw this.submitError
    return { promptMessageID: "msg_1" }
  }
  async inspect(input?: { runID?: string }) {
    this.inspectedRunIDs.push(input?.runID)
    return this.state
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
  async recover(): Promise<ExecutionStart | undefined> {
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
  async prepare(input: { jobID: string; issueNumber: number }): Promise<Workspace> {
    return {
      directory: `/tmp/taskfeed-fake-${input.jobID}`,
      branch: `taskfeed/issue-${input.issueNumber}-abcdef12`,
      baseSHA: "base123",
      strategy: "fake",
      createdAt: 1,
    }
  }
  async state() {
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
  constructor(enabled: boolean) {
    this.enabled = enabled
  }
  async publish(input: PublicationInput): Promise<PublicationResult> {
    this.publishes++
    this.inputs.push(input)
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
    updatedAt: decisionTime,
    enqueuedBy: "alice",
    enqueuedAt: Date.now(),
    comments: [],
    linkedPullRequests: [],
  }
}

function loaded(execution: "agent" | "workflow", publication: boolean, schedulerEnabled = true, concurrency = 1): LoadedConfig {
  const config = TaskfeedConfigSchema.parse({
    version: 1,
    source: { type: "github", repository: "owner/repo", labels: ["agent-ready"] },
    execution: { type: execution, name: execution === "agent" ? "build" : "development" },
    scheduler: { enabled: schedulerEnabled, poll_interval_seconds: 5, concurrency },
    workspace: { isolation: "worktree" },
    limits: { max_attempts: 2, max_feedback_iterations: 2, execution_timeout_seconds: 3600, retry_backoff_seconds: 1 },
    approvals: { authorized_users: ["alice"], enqueue_users: ["alice"] },
    publication: { enabled: publication, remote: "origin", branch_prefix: "taskfeed/" },
  })
  return {
    status: "valid",
    path: "/tmp/.taskfeed.yaml",
    canonicalDirectory: "/tmp/taskfeed-canonical",
    contentHash: `hash-${execution}-${publication}`,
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
  source?: FakeSource
  executor?: FakeExecutor
  store?: ProjectStore
  kv?: MemoryKV
  capacity?: CapacityPort
  capacityLimit?: number
  now?: () => number
  workspace?: FakeWorkspace
  publisher?: FakePublisher
  leader?: { value: boolean }
  canLead?: boolean
}) {
  const source = input.source ?? new FakeSource(issue())
  const executor = input.executor ?? new FakeExecutor(input.execution)
  const workspace = input.workspace ?? new FakeWorkspace()
  const publisher = input.publisher ?? new FakePublisher(input.publication ?? true)
  const config = loaded(input.execution, input.publication ?? true, input.schedulerEnabled ?? true, input.concurrency ?? 1)
  const backend: ReadyBackends = {
    config,
    source,
    executors: { agent: executor, workflow: executor } as never,
    workspace,
    publisher,
    defaultBranch: "main",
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
    decisionPollMs: 0,
  })
  return { engine, source, executor, workspace, publisher, store, kv, capacity, leaderState, config }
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
    const { executionHistory: _history, extraAttemptsUsed: _extra, ...legacy } = original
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
    const { executionHistory: _history, extraAttemptsUsed: _extra, ...legacy } = original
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
    expect(job.status).toBe("failed")
    expect(job.capacity).toBeNull()
    expect((await capacity.snapshot()).used).toBe(0)
    expect((await capacity.snapshot()).ambiguous).toBe(0)
    await engine.tick()
    const diagnostics = source.comments.filter(({ marker }) => marker.includes(":blocker:"))
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.body).toContain("[launch_failed] Worktree executable policy differs")
    expect(diagnostics[0]?.body).toContain("Capacity reservation: none")
    expect(diagnostics[0]?.body).toContain("Next action:")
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
    const broken: CapacityPort = {
      acquire: (input) => inner.acquire(input),
      heartbeat: (slot) => inner.heartbeat(slot),
      markAmbiguous: (slot) => inner.markAmbiguous(slot),
      release: async () => {
        throw new Error("capacity storage unavailable")
      },
      snapshot: async () => {
        throw new Error("capacity storage unavailable")
      },
    }
    const { engine, executor, store } = await setup({ execution: "agent", capacity: broken })
    await engine.tick()
    const job = (await store.list())[0]!
    expect(job.capacity).not.toBeNull()
    executor.state = { state: "completed", sessionID: executor.sessionID, summary: "done", evidence: [] }
    await engine.tick()
    const blocked = (await store.list())[0]!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("capacity_release_unconfirmed")
    expect(blocked.capacity?.token).toBe(job.capacity?.token)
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
    expect(publisher.inputs[0]?.scanFromBase).toBe(true)

    source.decisions = [{
      id: 61,
      author: "alice",
      body: `${changesCommand(first.gate!.id, first.gate!.revision).split("\n")[0]}\n\nAdd the missing timeout test.`,
      createdAt: decisionTime,
      updatedAt: decisionTime,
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
      createdAt: decisionTime,
      updatedAt: decisionTime,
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

  it("invalidates a PR converted out of draft before a decision arrives", async () => {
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
    expect(await store.get(waiting.jobID)).toMatchObject({
      status: "blocked", gate: { status: "stale" }, blocker: { code: "review_artifact_changed" },
    })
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
    const { engine, source, executor } = await setup({ execution: "workflow" })
    await engine.tick()
    executor.state = { state: "completed", runID: "run_1", summary: "Done", evidence: [] }
    await engine.tick()
    const waiting = (await engine.snapshot()).jobs[0]!
    source.decisions = [{
      id: 63,
      author: "alice",
      body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nPlease revise this result.`,
      createdAt: decisionTime,
      updatedAt: decisionTime,
    }]
    executor.startError = new PreAdmissionError("worker rejected before admission")
    await engine.tick()
    let job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("awaiting_approval")
    expect(job.capacity).toBeNull()
    expect(job.pendingDecision?.admission).toBeUndefined()

    executor.startError = undefined
    await engine.tick()
    job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("running")
    expect(job.capacity).not.toBeNull()
    expect(job.feedbackIterations).toBe(1)
    expect(executor.responds).toEqual([])
  })

  it("reconciles an uncertain Flowgraph rework using the same request without inspecting the prior run", async () => {
    const { engine, source, executor } = await setup({ execution: "workflow" })
    await engine.tick()
    executor.state = { state: "completed", runID: "run_1", summary: "Done", evidence: [] }
    await engine.tick()
    executor.inspectedRunIDs = []
    const waiting = (await engine.snapshot()).jobs[0]!
    source.decisions = [{
      id: 64,
      author: "alice",
      body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nHandle the edge case.`,
      createdAt: decisionTime,
      updatedAt: decisionTime,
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

    await expect(engine.cancel(job.jobID)).rejects.toThrow("admission is still uncertain")
    expect(executor.cancels).toBe(0)
    expect(executor.inspectedRunIDs).toEqual([])

    executor.startError = undefined
    await engine.tick()
    job = (await engine.snapshot()).jobs[0]!
    expect(job.status).toBe("running")
    expect(job.runID).toBe("run_2")
    expect(job.pendingDecision).toBeNull()
    expect(job.feedbackIterations).toBe(1)
    expect(executor.startInputs.at(-1)?.requestID).toBe(requestID)
    expect(executor.startInputs.at(-1)?.objective).toBe(objective)
  })

  it("opens a fresh commit review when the linked draft PR moves on the assigned branch", async () => {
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
      },
    ]
    await engine.tick()
    const blocked = (await engine.snapshot()).jobs[0]!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("review_artifact_changed")
    expect(blocked.gate?.status).toBe("stale")
    expect(executor.responds).toHaveLength(0)
  })

  it("invalidates approval when the PR closes or the worktree HEAD changes", async () => {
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
      },
    ]
    workspace.stateValue = { exists: true, clean: true, headSHA: "local-moved", dirtyFiles: [] }
    await engine.tick()
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
      },
    ]
    executor.state = { state: "running", runID: executor.runID, runRevision: 3 }
    await engine.tick()
    expect(executor.responds).toHaveLength(0)
    expect((await engine.snapshot()).jobs[0]?.status).toBe("blocked")
    expect((await engine.snapshot()).jobs[0]?.blocker?.code).toBe("review_artifact_changed")
  })

  it("refuses a Flowgraph review artifact that is not a draft", async () => {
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
    expect(job.status).toBe("blocked")
    expect(job.blocker?.code).toBe("remote_artifact_not_draft")
    expect(job.gate).toBeNull()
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
        createdAt: decisionTime,
        updatedAt: decisionTime,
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
      createdAt: decisionTime,
      updatedAt: decisionTime,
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
    const base = await setup({ execution: "agent", publication: true })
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
      createdAt: decisionTime,
      updatedAt: decisionTime,
    }]
    await base.engine.tick()
    const completed = (await base.store.get(job.jobID))!
    expect(completed.status).toBe("completed")
    expect(completed.externalOutcome).toBeUndefined()
    expect(completed.resultCommentID).toBeUndefined()

    base.source.issueState = "missing"
    base.source.upsertError = new Error("Not Found")
    const attempts = base.source.upserts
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
      createdAt: decisionTime,
      updatedAt: decisionTime,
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
      createdAt: decisionTime,
      updatedAt: decisionTime,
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
