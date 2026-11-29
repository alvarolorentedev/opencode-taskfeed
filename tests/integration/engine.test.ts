import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import type { LoadedConfig } from "../../src/config/load.js"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import type {
  CapacityPort,
  Executor,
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
  Workspace,
} from "../../src/core/types.js"
import { TaskfeedEngine } from "../../src/runtime/engine.js"
import type { BackendsProvider, ReadyBackends } from "../../src/runtime/backends.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { MemoryKV, ProjectStore } from "../../src/storage/jobs.js"
import { FileMutex } from "../../src/storage/locks.js"
import { MemoryLogger } from "../../src/util/logger.js"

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
  private nextComment = 100
  constructor(issue: IssueTask) {
    this.issues = [issue]
  }
  async validate() {
    return { defaultBranch: "main", repository: this.repository }
  }
  async ensureLabels() {}
  async listReady(input: { triggerLabels: readonly string[]; enqueueUsers: readonly string[] }) {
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
  async loadIssue(summary: IssueSummary) {
    const issue = this.issues.find((item) => item.number === summary.number)
    if (!issue) throw new Error("missing issue")
    return { ...issue, linkedPullRequests: this.links }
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
    const existing = this.comments.find((comment) => comment.marker === input.marker)
    if (existing) {
      existing.body = input.body
      return { commentID: existing.id }
    }
    const item = { marker: input.marker, body: input.body, id: this.nextComment++ }
    this.comments.push(item)
    return { commentID: item.id }
  }
  async listLinkedPullRequests() {
    return this.links
  }
}

class FakeExecutor implements Executor {
  readonly mode: "agent" | "workflow"
  starts = 0
  submits = 0
  responds: Array<{ kind: string; feedback: string }> = []
  cancels = 0
  state: ExecutionObservation = { state: "running" }
  sessionID = "sess_1"
  runID = "run_1"
  constructor(mode: "agent" | "workflow") {
    this.mode = mode
  }
  async validate() {}
  async start() {
    this.starts++
    return this.mode === "agent" ? { sessionID: this.sessionID } : { runID: this.runID, runRevision: 1 }
  }
  async submit() {
    this.submits++
    return { promptMessageID: "msg_1" }
  }
  async inspect() {
    return this.state
  }
  async respond(input: { decision: { kind: string; feedback: string } }) {
    this.responds.push({ kind: input.decision.kind, feedback: input.decision.feedback })
    this.state = { state: "running", sessionID: this.sessionID, runID: this.runID, runRevision: 2 }
    return this.mode === "agent"
      ? { sessionID: this.sessionID, promptMessageID: "msg_2" }
      : { runID: this.runID, runRevision: 2 }
  }
  async cancel() {
    this.cancels++
    return { confirmed: true, observation: { state: "cancelled" as const } }
  }
  async recover() {
    return this.starts > 0 ? { sessionID: this.sessionID } : undefined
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
  constructor(enabled: boolean) {
    this.enabled = enabled
  }
  async publish(input: PublicationInput) {
    this.publishes++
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
    updatedAt: new Date().toISOString(),
    enqueuedBy: "alice",
    enqueuedAt: Date.now(),
    comments: [],
    linkedPullRequests: [],
  }
}

function loaded(execution: "agent" | "workflow", publication: boolean): LoadedConfig {
  const config = TaskfeedConfigSchema.parse({
    version: 1,
    source: { type: "github", repository: "owner/repo", labels: ["agent-ready"] },
    execution: { type: execution, name: execution === "agent" ? "build" : "development" },
    scheduler: { enabled: true, poll_interval_seconds: 5, concurrency: 1 },
    workspace: { isolation: "worktree" },
    limits: { max_attempts: 2, max_feedback_iterations: 2, execution_timeout_seconds: 3600, retry_backoff_seconds: 1 },
    approvals: { authorized_users: ["alice"], enqueue_users: ["alice"] },
    publication: { enabled: publication, remote: "origin", branch_prefix: "taskfeed/" },
  })
  return {
    status: "valid",
    path: "/tmp/.taskfeed/config.yaml",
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
  source?: FakeSource
  executor?: FakeExecutor
  store?: ProjectStore
  capacity?: CapacityPort
  workspace?: FakeWorkspace
  publisher?: FakePublisher
  leader?: { value: boolean }
}) {
  const source = input.source ?? new FakeSource(issue())
  const executor = input.executor ?? new FakeExecutor(input.execution)
  const workspace = input.workspace ?? new FakeWorkspace()
  const publisher = input.publisher ?? new FakePublisher(input.publication ?? true)
  const config = loaded(input.execution, input.publication ?? true)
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
  const store = input.store ?? new ProjectStore({
    kv: new MemoryKV(),
    projectKey: "project",
    lock: new FileMutex(path.join(await temp(), "state.lock")),
  })
  const capacity = input.capacity ?? new CapacityManager(1, path.join(await temp(), "capacity"))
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
    now: () => Date.now(),
    decisionPollMs: 0,
  })
  return { engine, source, executor, workspace, publisher, store, capacity, leaderState, config }
}

describe("scheduler and approval flows", () => {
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
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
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
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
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
      { number: 7, url: "https://github.com/owner/repo/pull/7", state: "open", headSHA: "abc123" },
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
    expect(waiting.gate?.pullRequestURL).toContain("/pull/7")
    expect(source.comments.some((comment) => comment.body.includes("Taskfeed review requested"))).toBe(true)
    source.decisions = [
      {
        id: 51,
        author: "alice",
        body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]
    await engine.tick()
    expect(executor.responds.at(-1)?.kind).toBe("approved")
    expect((await engine.snapshot()).jobs[0]?.status).toBe("running")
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
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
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
})
