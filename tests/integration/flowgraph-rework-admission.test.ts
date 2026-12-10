import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import type {
  DeliveryPort,
  Executor,
  PublicationInput,
  Publisher,
  WorkSource,
  WorkspaceProvider,
} from "../../src/core/ports.js"
import type {
  DecisionComment,
  ExecutionObservation,
  IssueContext,
  IssueState,
  IssueSummary,
  LinkedPullRequest,
  PullRequestInfo,
  PublishedComment,
  RemoteSourceStatus,
  Workspace,
} from "../../src/core/types.js"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { createJob } from "../../src/core/state.js"
import { JobSchema } from "../../src/core/types.js"
import type { LoadedConfig } from "../../src/config/load.js"
import { WorkerFlowgraphClient, FlowgraphWorker } from "../../src/executors/flowgraph/worker.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import { TaskfeedEngine } from "../../src/runtime/engine.js"
import type { BackendsProvider, ReadyBackends } from "../../src/runtime/backends.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { ProjectStore, schedulerGenerationKey } from "../../src/storage/jobs.js"
import { stableHash } from "../../src/util/ids.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"

const repository = "owner/repo"
const projectKey = "project"
const canonical = "/tmp/canonical"
const directory = "/tmp/taskfeed-worktree-1"
const baseSHA = "a".repeat(40)
const candidateSHA = "b".repeat(40)
const issueNumber = 1
const labels = { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" }
const trusted = {
  agents: { build: stableHash("build", 64) },
  plugins: { flowgraph: stableHash("flowgraph", 64) },
  configHash: stableHash("config", 64),
}

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

class FakeSource implements WorkSource {
  readonly repository = repository
  decisions: DecisionComment[] = []
  comments = new Map<number, DecisionComment>()
  pulls = new Map<number, PullRequestInfo>()
  async validate() { return { repository, defaultBranch: "main" } }
  async ensureLabels() {}
  async listReady(): Promise<{ issues: IssueSummary[]; skipped: [] }> {
    return { issues: [], skipped: [] }
  }
  async authorizeAdmission(summary: IssueSummary) {
    return { repository, issueNumber: summary.number, issueURL: summary.url, actor: "alice", admittedAt: Date.now(), labels: [] }
  }
  async loadContext(): Promise<IssueContext> {
    return {
      repository, number: issueNumber, title: "Test issue", url: `https://github.com/${repository}/issues/${issueNumber}`,
      body: "Implement it.", labels: ["agent-ready"], updatedAt: new Date().toISOString(), comments: [], linkedPullRequests: [], bodyHash: "hash",
    }
  }
  async getIssueState(): Promise<IssueState> { return { state: "open", labels: ["agent-ready"] } }
  async readDecisions(): Promise<readonly DecisionComment[]> { return this.decisions }
  async getComment(_repository: string, _issueNumber: number, commentID: number) { return this.comments.get(commentID) }
  async applyLabels() {}
  async upsertComment(input: { marker: string; body: string; commentID?: number }): Promise<PublishedComment> {
    const id = input.commentID ?? 500
    this.comments.set(id, { id, author: "taskfeed", body: input.body, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
    return { commentID: id }
  }
  async getDependencyIssue(_repository: string, number: number) { return { repository, number, state: "open" as const, stateReason: null, body: "" } }
  async listLinkedPullRequests(): Promise<readonly LinkedPullRequest[]> { return [] }
  async getPullRequest(_repository: string, number: number): Promise<PullRequestInfo | undefined> { return this.pulls.get(number) }
  async remoteStatus(): Promise<RemoteSourceStatus> {
    return { available: true, diagnostics: { host: "github.com", cliInvocations: 0, knownApiRequests: 0, estimatedApiRequests: 0, unmeasuredApiInvocations: 0, resources: {}, repositories: {}, recentFailures: [] } }
  }
}

class FakeWorkspace implements WorkspaceProvider {
  head = candidateSHA
  async prepare(): Promise<Workspace> {
    return { directory, branch: "taskfeed/issue-1", baseBranch: "main", baseSHA, strategy: "git", createdAt: 1 }
  }
  async state() { return { exists: true, clean: true, headSHA: this.head, dirtyFiles: [] } }
  async initialize() { return this.head }
  async sameTree(first: string, second: string) { return first === second }
  async candidateSHA() { return this.head }
  async cleanup() {}
}

class FakePublisher implements Publisher {
  readonly enabled = true
  async setPullRequestOpen() { return undefined }
  async publish(input: PublicationInput) {
    return {
      status: "published" as const,
      branch: input.branch,
      pullRequestNumber: 1,
      pullRequestURL: `https://github.com/${repository}/pull/1`,
      headSHA: input.headSHA,
    }
  }
}

class FakeDelivery implements DeliveryPort {
  async inspect() { return { kind: "ready" as const } }
  async merge() {}
}

interface RunRecord {
  runID: string
  requestID: string
  project: { directory: string; canonical: string }
  workflowID: string
  status: string
  revision: number
  runSessionID: string
  steps: Array<{ stepID: string; sessionID: string; status: string; outcome: string }>
}

class FakeGraph {
  readonly starts: Array<{ workflowID: string; objective: string; requestID: string }> = []
  readonly runs: RunRecord[] = []
  rejectStart?: unknown
  workflowHash = "workflow-hash"
  policy = trusted
  private nextRun = 1

  async capabilities() {
    return { plugin: { name: "flowgraph", version: "test" }, rpc: { id: "flowgraph", version: 1 } }
  }
  async listWorkflows() {
    return {
      workflows: [{ id: "development", valid: true, hash: this.workflowHash, errors: [], warnings: [] }],
      directory,
    }
  }
  async listRuns() {
    // Flowgraph 1.3.2 summaries omit requestID; recovery must consult details.
    return {
      runs: this.runs.map((run) => ({
        runID: run.runID,
        project: run.project,
        workflowID: run.workflowID,
        status: run.status,
        revision: run.revision,
        runSessionID: run.runSessionID,
        steps: run.steps,
        objective: "",
      })),
    }
  }
  seedRun(input: { runID: string; workflowID: string; requestID: string }) {
    const run: RunRecord = {
      runID: input.runID,
      requestID: input.requestID,
      project: { directory, canonical },
      workflowID: input.workflowID,
      status: "running",
      revision: 7,
      runSessionID: "ses_existing",
      steps: [],
    }
    this.runs.push(run)
    return run
  }
  async startRun(input: { workflowID: string; objective: string; requestID: string }) {
    this.starts.push(input)
    if (this.rejectStart !== undefined) throw this.rejectStart
    const existing = this.runs.find((run) => run.requestID === input.requestID)
    if (existing) return { runID: existing.runID, status: existing.status, revision: existing.revision }
    const run: RunRecord = {
      runID: `run_${this.nextRun++}`,
      requestID: input.requestID,
      project: { directory, canonical },
      workflowID: input.workflowID,
      status: "running",
      revision: 1,
      runSessionID: "ses_root",
      steps: [],
    }
    this.runs.push(run)
    return { runID: run.runID, status: run.status, revision: run.revision }
  }
  async getRun(input: { runID: string }) {
    const run = this.runs.find((item) => item.runID === input.runID)
    if (!run) throw Object.assign(new Error("run not found"), { _tag: "RpcError", type: "not_found" })
    return { run: { ...run }, currentSteps: [], pendingPermissions: [] }
  }
  async getRunStep(input: { runID: string; stepID: string }) {
    return { stepID: input.stepID, result: { outcome: "done", summary: "done", evidence: [] } }
  }
  async resumeRun() { throw new Error("not used") }
  async cancelRun() { throw new Error("not used") }
}

function loadedConfig(): LoadedConfig {
  const config = TaskfeedConfigSchema.parse({
    version: 3,
    source: { repository, labels: ["agent-ready"] },
    execution: { type: "workflow", name: "development" },
    workspace: { base_branch: "main" },
    scheduler: { enabled: true, poll_interval_seconds: 5, concurrency: 1 },
    approvals: { mode: "human", authorized_users: ["alice"], enqueue_users: ["alice"] },
    publication: { enabled: true, branch_prefix: "taskfeed/" },
    delivery: { mode: "manual" },
  })
  return {
    status: "valid", path: "/tmp/.taskfeed.yaml", canonicalDirectory: canonical, contentHash: "config",
    repository, config, enqueueUsers: ["alice"],
  }
}

async function harness() {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-flowgraph-rework-"))
  dirs.push(root)
  const kv = new MemoryKV()
  const source = new FakeSource()
  const workspace = new FakeWorkspace()
  const graph = new FakeGraph()
  const graphClient = {
    capabilities: () => graph.capabilities(),
    listWorkflows: () => graph.listWorkflows(),
    listRuns: () => graph.listRuns(),
    startRun: (input: { workflowID: string; objective: string; requestID: string }) => graph.startRun(input),
    getRun: (input: { runID: string }) => graph.getRun(input),
    getRunStep: (input: { runID: string; stepID: string }) => graph.getRunStep(input),
    resumeRun: () => graph.resumeRun(),
    cancelRun: () => graph.cancelRun(),
  }
  const publisher = new FakePublisher()
  const delivery = new FakeDelivery()
  const loaded = loadedConfig()
  const capacity = new CapacityManager(1, path.join(root, "capacity"))
  const store = new ProjectStore({ kv, projectKey })
  const logger = new MemoryLogger()
  const clock = { now: Date.now() }
  await store.setSchedulerGeneration("gen1")
  const worker = new FlowgraphWorker({
    kv,
    projectKey,
    directory,
    claimRoot: root,
    capacity,
    client: graphClient as never,
    schedulerLease: async (generation) => generation === "gen1",
    trust: async () => graph.policy,
    logger,
  })
  await worker.start()
  const client = new WorkerFlowgraphClient({
    kv,
    projectKey,
    canonicalDirectory: canonical,
    localClient: graphClient as never,
    logger,
    generation: () => "gen1",
    timeoutMs: 10_000,
    readyTimeoutMs: 10_000,
    now: () => clock.now,
  })
  const workflow = new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureSession() {}, async ensureLocation() {}, async getSession() { return undefined } } as never,
    trust: { async snapshot() { return graph.policy } },
    logger,
    verificationTimeoutMs: 2_000,
  })
  const backends: ReadyBackends = {
    config: loaded, source, workspace, publisher, delivery,
    executors: { agent: workflow as unknown as Executor, workflow },
  }
  const provider: BackendsProvider = { async get() { return { kind: "ready", configState: loaded, backends } } }
  const engine = new TaskfeedEngine({
    projectID: "project", canonicalDirectory: canonical, projectKey, store, capacity,
    leader: { async isLeader() { return true }, async heartbeat() { return true } },
    provider, logger, decisionPollMs: 0, now: () => clock.now,
  })
  const advance = (ms: number) => { clock.now += ms }
  return { engine, source, workspace, graph, store, capacity, advance, worker, clock, logger }
}

async function waitFor(
  harnessValue: Awaited<ReturnType<typeof harness>>,
  predicate: (job: Awaited<ReturnType<typeof harnessValue.engine.snapshot>>["jobs"][number]) => boolean,
  attempts = 30,
) {
  let job = (await harnessValue.engine.snapshot()).jobs[0]
  for (let index = 0; index < attempts; index++) {
    harnessValue.advance(6_000)
    await harnessValue.engine.tick()
    job = (await harnessValue.engine.snapshot()).jobs[0]
    if (job && predicate(job)) return job
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  if (!job) throw new Error("job was never created")
  return job
}

function pullRequest(): PullRequestInfo {
  return {
    number: 1,
    url: `https://github.com/${repository}/pull/1`,
    state: "open",
    draft: false,
    headSHA: candidateSHA,
    headRef: "taskfeed/issue-1",
    baseRef: "main",
    baseRepository: repository,
    headRepository: repository,
  }
}

async function seedAwaitingApproval(h: Awaited<ReturnType<typeof harness>>, decision: "changes_requested" | "approved") {
  const now = h.clock.now
  const gate = {
    id: "gate_1",
    createdAt: now - 1_000,
    revision: 1,
    commitSHA: candidateSHA,
    remoteHeadSHA: candidateSHA,
    pullRequestNumber: 1,
    pullRequestURL: `https://github.com/${repository}/pull/1`,
    commentID: 900,
    commentConversationNumber: 1,
    status: "open" as const,
  }
  const issue = {
    repository, number: issueNumber, title: "Test issue", url: `https://github.com/${repository}/issues/${issueNumber}`,
    body: "Implement it.", bodyHash: "hash", labels: ["agent-ready"], updatedAt: new Date().toISOString(),
    enqueuedBy: "alice", enqueuedAt: now, comments: [], linkedPullRequests: [],
  }
  const base = createJob({
    projectKey, issue, execution: { type: "workflow", name: "development" }, idempotencyKey: "idem",
    statusLabels: labels, now, jobID: "tf_flowgraph_rework",
  })
  const job = JobSchema.parse({
    ...base,
    status: "awaiting_approval",
    attempts: 1,
    executionContext: { ...trusted, workflowHash: "workflow-hash" },
    workspace: { directory, branch: "taskfeed/issue-1", baseBranch: "main", baseSHA, strategy: "git", createdAt: 1 },
    executionRef: { mode: "workflow", runID: "run_primary", runRevision: 1, startedAt: now },
    gate,
    publication: { status: "published", branch: "taskfeed/issue-1", pullRequestNumber: 1, pullRequestURL: gate.pullRequestURL, headSHA: candidateSHA },
  })
  await h.store.create(job)
  h.source.pulls.set(1, pullRequest())
  const body = decision === "changes_requested" ? changesCommand(gate.id, gate.revision) : approvalCommand(gate.id, gate.revision)
  const comment: DecisionComment = {
    id: 501,
    author: "alice",
    body,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  }
  h.source.decisions = [comment]
  h.source.comments.set(comment.id, comment)
  return { job, comment }
}

describe("Flowgraph rework admission through the worktree worker", () => {
  it("adopts canonical workflow and plugin updates at rework and retry boundaries", async () => {
    const h = await harness()
    const { job } = await seedAwaitingApproval(h, "changes_requested")
    try {
      h.graph.workflowHash = "review-workflow"
      h.graph.policy = { ...trusted, plugins: { flowgraph: stableHash("review plugin", 64) } }
      await waitFor(h, (candidate) => candidate.status === "running")
      const rework = await h.store.get(job.jobID)
      expect(rework).toMatchObject({
        attempts: 1, feedbackIterations: 1, workspace: job.workspace!, publication: job.publication!,
        executionHistory: [job.executionRef!],
        executionContext: { ...h.graph.policy, workflowHash: "review-workflow" },
      })
      expect(h.graph.starts[0]?.objective).toContain("Feedback explaining the required changes")

      h.graph.workflowHash = "retry-workflow"
      h.graph.policy = { ...trusted, plugins: { flowgraph: stableHash("retry plugin", 64) } }
      await h.engine.tick()
      expect((await h.store.get(job.jobID))?.executionContext).toEqual(rework?.executionContext)
      h.graph.runs[0]!.status = "failed"
      await waitFor(h, (candidate) => candidate.status === "failed")
      await h.engine.retry(job.jobID)
      await waitFor(h, (candidate) => candidate.status === "running" && candidate.attempts === 2)
      expect(await h.store.get(job.jobID)).toMatchObject({
        attempts: 2, feedbackIterations: 1, workspace: job.workspace!, publication: job.publication!,
        executionHistory: [job.executionRef!, expect.objectContaining({ runID: rework?.executionRef?.runID })],
        executionContext: { ...h.graph.policy, workflowHash: "retry-workflow" },
      })
      expect(h.graph.starts[1]?.objective).toContain("Feedback explaining the required changes")
    } finally {
      await h.worker.stop()
    }
  })

  it("releases capacity when the worker confirms a pre-admission rejection", async () => {
    const h = await harness()
    const { job } = await seedAwaitingApproval(h, "changes_requested")
    h.graph.rejectStart = { _tag: "RpcError", type: "invalid_workflow", message: "workflow is invalid" }
    try {
      const blocked = await waitFor(h, (candidate) => candidate.blocker?.code === "rework_rejected")
      expect(blocked.status).toBe("blocked")
      expect(blocked.blocker?.code).toBe("rework_rejected")
      expect(blocked.capacity).toBeNull()
      expect(blocked.pendingDecision?.feedback).toContain("Feedback explaining the required changes")
      expect((await h.capacity.snapshot()).used).toBe(0)
      expect(h.graph.starts).toHaveLength(1)

      h.graph.rejectStart = undefined
      const running = await waitFor(h, (candidate) => candidate.status === "running" && candidate.capacity?.state === "active")
      expect(running.status).toBe("running")
      expect(h.graph.starts).toHaveLength(2)
      expect(h.graph.starts[1]?.requestID).toBe(h.graph.starts[0]?.requestID)
      expect((await h.store.get(job.jobID))?.gate?.status).toBe("changes_requested")
    } finally {
      await h.worker.stop()
    }
  })

  it("recovers an existing ambiguous rework with its original feedback and pull request", async () => {
    const h = await harness()
    const { job, comment } = await seedAwaitingApproval(h, "changes_requested")
    const slot = await h.capacity.acquire({ projectKey, jobID: job.jobID })
    if (!slot) throw new Error("capacity unavailable")
    await h.capacity.markAmbiguous({ projectKey, jobID: job.jobID, token: slot.token, generation: slot.generation })
    const requestID = "tf:tf_flowgraph_rework:1:decision:existing"
    await h.store.mutate(job.jobID, (current) => ({
      ...current,
      status: "blocked",
      capacity: { token: slot.token, generation: slot.generation, state: "ambiguous" },
      gate: current.gate ? { ...current.gate, status: "changes_requested" } : null,
      pendingDecision: {
        source: "human",
        kind: "changes_requested",
        feedback: "Keep the original feedback",
        gateID: current.gate!.id,
        gateRevision: current.gate!.revision,
        commentID: comment.id,
        receivedAt: h.clock.now,
        commentAuthor: comment.author,
        commentBodyHash: stableHash(comment.body, 64),
        reviewedSHA: candidateSHA,
        admission: { requestID, startedAt: h.clock.now },
      },
      blocker: { code: "rework_admission_unknown", message: "uncertain admission", at: h.clock.now },
    }))
    try {
      const running = await waitFor(h, (candidate) => candidate.status === "running" && candidate.capacity?.state === "active")
      if (running.status !== "running") console.log("recovery state", JSON.stringify({
        job: running,
        snapshotWarnings: (await h.engine.snapshot()).warnings,
        logs: h.logger.entries,
      }, null, 2))
      expect(running.status).toBe("running")
      expect(running.runID).toBe("run_1")
      expect(running.gate?.pullRequestNumber).toBe(1)
      expect(running.gate?.status).toBe("changes_requested")
      expect(running.feedbackIterations).toBe(1)
      expect(running.pendingDecision).toBeNull()
      expect(h.graph.starts).toHaveLength(1)
      expect(h.graph.starts[0]?.requestID).not.toBe(requestID)
      const stored = await h.store.get(job.jobID)
      expect(stored?.candidateHistory ?? []).toEqual([])
    } finally {
      await h.worker.stop()
    }
  })

  it("adopts an already admitted rework without starting a duplicate execution", async () => {
    const h = await harness()
    const { job, comment } = await seedAwaitingApproval(h, "changes_requested")
    const requestID = "tf:tf_flowgraph_rework:1:decision:admitted"
    h.graph.seedRun({ runID: "run_admitted", workflowID: "development", requestID })
    const slot = await h.capacity.acquire({ projectKey, jobID: job.jobID })
    if (!slot) throw new Error("capacity unavailable")
    await h.capacity.markAmbiguous({ projectKey, jobID: job.jobID, token: slot.token, generation: slot.generation })
    await h.store.mutate(job.jobID, (current) => ({
      ...current,
      status: "blocked",
      capacity: { token: slot.token, generation: slot.generation, state: "ambiguous" },
      gate: current.gate ? { ...current.gate, status: "changes_requested" } : null,
      pendingDecision: {
        source: "human",
        kind: "changes_requested",
        feedback: "Existing admitted feedback",
        gateID: current.gate!.id,
        gateRevision: current.gate!.revision,
        commentID: comment.id,
        receivedAt: h.clock.now,
        commentAuthor: comment.author,
        commentBodyHash: stableHash(comment.body, 64),
        reviewedSHA: candidateSHA,
        admission: { requestID, startedAt: h.clock.now },
      },
      blocker: { code: "rework_admission_unknown", message: "uncertain admission", at: h.clock.now },
    }))
    try {
      const running = await waitFor(h, (candidate) => candidate.status === "running" && candidate.capacity?.state === "active")
      expect(running.runID).toBe("run_admitted")
      expect(running.feedbackIterations).toBe(1)
      expect(running.pendingDecision).toBeNull()
      expect(running.gate?.pullRequestNumber).toBe(1)
      expect(h.graph.starts).toHaveLength(0)
    } finally {
      await h.worker.stop()
    }
  })
})
