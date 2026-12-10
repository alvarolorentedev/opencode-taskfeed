import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import type {
  CapacityPort,
  ConversationTarget,
  DeliveryObservation,
  DeliveryPort,
  Executor,
  PublicationInput,
  Publisher,
  WorkSource,
  WorkspaceProvider,
} from "../../src/core/ports.js"
import type {
  DecisionComment,
  ExecutionContext,
  ExecutionObservation,
  IssueContext,
  IssueState,
  IssueSummary,
  IssueTask,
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
import { TaskfeedEngine } from "../../src/runtime/engine.js"
import type { BackendsProvider, ReadyBackends } from "../../src/runtime/backends.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { ProjectStore } from "../../src/storage/jobs.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"
import { stableHash } from "../../src/util/ids.js"

const repository = "owner/repo"
const baseSHA = "a".repeat(40)
const candidateSHA = "b".repeat(40)
const initialSHA = "0".repeat(40)
const issueNumber = 1
const pullNumber = 9
const pullURL = `https://github.com/${repository}/pull/${pullNumber}`

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

class FakeSource implements WorkSource {
  readonly repository = repository
  labels: string[] = []
  appliedLabels = new Map<number, Set<string>>()
  decisions: DecisionComment[] = []
  comments = new Map<number, DecisionComment>()
  pulls = new Map<number, PullRequestInfo>()
  locations = new Map<number, number>()
  published: Array<ConversationTarget & { marker: string; body: string }> = []
  commentReads: Array<{ number: number; id: number }> = []
  addComment(number: number, comment: DecisionComment) {
    this.decisions.push(comment)
    this.comments.set(comment.id, comment)
    this.locations.set(comment.id, number)
  }
  async validate() { return { repository, defaultBranch: "main" } }
  async ensureLabels(labels: readonly string[]) { this.labels = [...labels] }
  async listReady(): Promise<{ issues: IssueSummary[]; skipped: [] }> {
    return { issues: [{ repository, number: issueNumber, title: "Test issue", url: `https://github.com/${repository}/issues/${issueNumber}`, updatedAt: new Date().toISOString(), labels: ["agent-ready"] }], skipped: [] }
  }
  async authorizeAdmission(summary: IssueSummary) {
    return { repository, issueNumber: summary.number, issueURL: summary.url, actor: "alice", admittedAt: Date.now(), labels: [] }
  }
  async loadContext(summary: IssueSummary): Promise<IssueContext> {
    return {
      repository, number: summary.number, title: summary.title, url: summary.url,
      body: "Implement it.", labels: ["agent-ready"], updatedAt: new Date().toISOString(), comments: [], linkedPullRequests: [], bodyHash: "hash",
    }
  }
  async getIssueState(): Promise<IssueState> { return { state: "open", labels: ["agent-ready"] } }
  async readDecisions(target: ConversationTarget): Promise<readonly DecisionComment[]> {
    return this.decisions.filter((comment) => (this.locations.get(comment.id) ?? pullNumber) === target.conversationNumber)
  }
  async getComment(_repository: string, number: number, id: number) {
    this.commentReads.push({ number, id })
    return (this.locations.get(id) ?? pullNumber) === number ? this.comments.get(id) : undefined
  }
  async applyLabels(input: { issueNumber: number; add: readonly string[]; remove: readonly string[] }) {
    const labels = this.appliedLabels.get(input.issueNumber) ?? new Set()
    for (const label of input.remove) labels.delete(label)
    for (const label of input.add) labels.add(label)
    this.appliedLabels.set(input.issueNumber, labels)
  }
  async upsertComment(input: ConversationTarget & { marker: string; body: string }): Promise<PublishedComment> {
    this.published.push(input)
    return { commentID: 1_000 + this.published.length }
  }
  async getDependencyIssue(_repository: string, number: number) { return { repository, number, state: "open" as const, stateReason: null, body: "" } }
  async listLinkedPullRequests(): Promise<readonly LinkedPullRequest[]> { return [] }
  async getPullRequest(_repository: string, number: number): Promise<PullRequestInfo | undefined> { return this.pulls.get(number) }
  async remoteStatus(): Promise<RemoteSourceStatus> { return { available: true, diagnostics: { host: "github.com", cliInvocations: 0, knownApiRequests: 0, estimatedApiRequests: 0, unmeasuredApiInvocations: 0, resources: {}, repositories: {}, recentFailures: [] } } }
}

class FakeWorkspace implements WorkspaceProvider {
  head = baseSHA
  cleanups = 0
  async prepare(input: { issueNumber: number; title?: string; jobID?: string }): Promise<Workspace> {
    return { directory: `/tmp/taskfeed-worktree-${input.issueNumber}`, branch: `taskfeed/issue-${input.issueNumber}`, baseBranch: "main", baseSHA, strategy: "git", createdAt: 1 }
  }
  async state() { return { exists: true, clean: true, headSHA: this.head, dirtyFiles: [] } }
  async initialize() {
    if (this.head === baseSHA) this.head = initialSHA
    return this.head === initialSHA ? this.head : undefined
  }
  async sameTree(first: string, second: string) {
    return first === second || (first === baseSHA && second === initialSHA)
  }
  async candidateSHA() { return this.head }
  async cleanup() { this.cleanups++ }
}

class FakeExecutor implements Executor {
  readonly mode = "agent" as const
  starts = 0
  continues = 0
  state: ExecutionObservation = { state: "running" }
  states = new Map<string, ExecutionObservation>()
  context: ExecutionContext = { configHash: "c".repeat(64), agents: { build: "d".repeat(64), integrator: "e".repeat(64) }, plugins: {} }
  approvalCandidate = candidateSHA
  integrationState?: ExecutionObservation
  integrationAvailable = true
  cancelConfirmed = true
  validated: Array<{ name: string; directory: string; expected?: ExecutionContext }> = []
  startedContexts: Array<ExecutionContext | undefined> = []
  beforeValidate?: () => Promise<void>
  async validate(input: { name: string; directory: string; expected?: ExecutionContext }) {
    await this.beforeValidate?.()
    this.validated.push(input)
    if (input.directory === "/tmp/canonical") throw new Error("the canonical checkout is not an execution baseline")
    if (input.name === "integrator" && !this.integrationAvailable) throw new Error("integration agent is not available yet")
    return input.expected ?? this.context
  }
  async start(input: { jobID: string; readOnly?: boolean; context?: ExecutionContext }) {
    this.starts++
    this.startedContexts.push(input.context)
    if (input.jobID.endsWith("-approval")) {
      this.states.set(input.jobID, this.integrationState ?? {
        state: "completed",
        summary: JSON.stringify({ headSHA: this.approvalCandidate, decision: "approve", rationale: "Verified the exact candidate." }),
        evidence: [],
      })
    } else if (input.jobID.endsWith("-integration")) {
      this.states.set(input.jobID, { state: "completed", summary: "Integration verified", evidence: [] })
    }
    return { sessionID: `session-${input.jobID}`, promptMessageID: `prompt-${this.starts}` }
  }
  async inspect(input: { jobID: string }) { return this.states.get(input.jobID) ?? this.state }
  async continue(input: { jobID: string }) {
    this.continues++
    return { sessionID: `session-${input.jobID}`, promptMessageID: `rework-${this.continues}` }
  }
  async cancel() { return { confirmed: this.cancelConfirmed } }
  async recover(input: { jobID: string }) {
    const state = this.states.get(input.jobID)
    return this.starts > 0 || state
      ? { kind: "found" as const, handle: { sessionID: `session-${input.jobID}`, promptMessageID: `prompt-${this.starts}` } }
      : { kind: "unknown" as const, message: "No matching session" }
  }
}

class FakePublisher implements Publisher {
  readonly enabled = true
  published = 0
  initialized = 0
  beforePublish?: () => Promise<void>
  constructor(private readonly source: FakeSource) {}
  async publish(input: PublicationInput) {
    if (input.initialize) this.initialized++
    else {
      await this.beforePublish?.()
      this.published++
    }
    this.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: input.initialize === true,
      headSHA: input.headSHA, headRef: input.branch, baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    return { status: "published" as const, branch: input.branch, pullRequestNumber: pullNumber, pullRequestURL: pullURL, headSHA: input.headSHA }
  }
  async setPullRequestOpen(input: Pick<PublicationInput, "branch" | "headSHA">, open: boolean) {
    const pull = this.source.pulls.get(pullNumber)
    if (!pull) return
    this.source.pulls.set(pullNumber, { ...pull, state: open ? "open" : "closed" })
    return { status: "published" as const, branch: input.branch, pullRequestNumber: pullNumber, pullRequestURL: pullURL, headSHA: input.headSHA }
  }
}

class FakeDelivery implements DeliveryPort {
  observation: DeliveryObservation = { kind: "ready" }
  merges = 0
  async inspect(): Promise<DeliveryObservation> { return this.observation }
  async merge() { this.merges++ }
}

function loadedConfig(autonomous = false, autonomousMerge = false): LoadedConfig {
  const config = TaskfeedConfigSchema.parse({
    version: 3,
    source: { repository, labels: ["agent-ready"] },
    execution: { type: "agent", name: "build" },
    workspace: { base_branch: "main" },
    scheduler: { enabled: true, poll_interval_seconds: 5, concurrency: 1 },
    approvals: { mode: autonomous ? "autonomous" : "human", authorized_users: autonomous ? [] : ["alice"], enqueue_users: ["alice"] },
    publication: { enabled: true, branch_prefix: "taskfeed/" },
    delivery: autonomousMerge ? { mode: "autonomous", integration_agent: "integrator" } : autonomous ? { mode: "manual", integration_agent: "integrator" } : { mode: "manual" },
  })
  return {
    status: "valid", path: "/tmp/.taskfeed.yaml", canonicalDirectory: "/tmp/canonical", contentHash: "config",
    repository, config, enqueueUsers: ["alice"],
  }
}

async function harness(autonomous = false, autonomousMerge = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-v08-"))
  dirs.push(root)
  const source = new FakeSource()
  const workspace = new FakeWorkspace()
  const executor = new FakeExecutor()
  const publisher = new FakePublisher(source)
  const delivery = new FakeDelivery()
  const loaded = loadedConfig(autonomous, autonomousMerge)
  const backends: ReadyBackends = {
    config: loaded, source, workspace, publisher, delivery,
    executors: { agent: executor, workflow: executor },
  }
  const provider: BackendsProvider = { async get() { return { kind: "ready", configState: loaded, backends } } }
  const capacity = new CapacityManager(2, path.join(root, "capacity"))
  const store = new ProjectStore({ kv: new MemoryKV(), projectKey: "project" })
  const clock = { now: Date.now() }
  let ownsScheduler = true
  const restart = () => new TaskfeedEngine({
    projectID: "project", canonicalDirectory: "/tmp/canonical", projectKey: "project", store, capacity,
    leader: { async isLeader() { return ownsScheduler }, async heartbeat() { return ownsScheduler } },
    provider, logger: new MemoryLogger(), decisionPollMs: 0, now: () => clock.now,
  })
  const advance = (ms: number) => { clock.now += ms }
  const ownScheduler = (owns: boolean) => { ownsScheduler = owns }
  return { engine: restart(), restart, source, workspace, executor, publisher, delivery, store, capacity, loaded, advance, ownScheduler }
}

async function waitFor(
  harnessValue: Awaited<ReturnType<typeof harness>>,
  predicate: (job: Awaited<ReturnType<typeof harnessValue.engine.snapshot>>["jobs"][number]) => boolean,
  attempts = 20,
): Promise<Awaited<ReturnType<typeof harnessValue.engine.snapshot>>["jobs"][number]> {
  let job = (await harnessValue.engine.snapshot()).jobs[0]
  for (let index = 0; index < attempts; index++) {
    harnessValue.advance(6_000)
    await harnessValue.engine.tick()
    const snapshot = await harnessValue.engine.snapshot()
    job = snapshot.jobs[0]
    if (job && predicate(job)) return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  if (!job) throw new Error("job was never created")
  return job
}

async function failRunningJob(h: Awaited<ReturnType<typeof harness>>) {
  await waitFor(h, (candidate) => candidate.status === "running")
  h.executor.state = {
    state: "failed",
    summary: "Temporary provider failure",
    error: { code: "agent_failed", message: "Temporary provider failure" },
  }
  return await waitFor(h, (candidate) => candidate.status === "failed")
}

async function seedRunningRework(h: Awaited<ReturnType<typeof harness>>) {
  h.source.listReady = async () => ({ issues: [], skipped: [] })
  const issue = {
    repository, number: 8, title: "Rework outcome", url: `https://github.com/${repository}/issues/8`,
    body: "body", bodyHash: "hash", labels: ["agent-ready"], updatedAt: new Date().toISOString(),
    enqueuedBy: "alice", enqueuedAt: Date.now(), comments: [], linkedPullRequests: [],
  }
  const base = createJob({
    projectKey: "project", issue, execution: { type: "agent", name: "build" }, idempotencyKey: "rework-outcome",
    statusLabels: { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
    now: Date.now(), jobID: "tf_rework_outcome",
  })
  const workspace = { directory: "/tmp/taskfeed-worktree-8", branch: "taskfeed/issue-8", baseBranch: "main", baseSHA, strategy: "git", createdAt: 1 }
  const job = JobSchema.parse({
    ...base,
    status: "running",
    attempts: 1,
    workspace,
    executionRef: { mode: "agent", runID: "run_rework", startedAt: Date.now() },
    gate: {
      id: "gate_rework", createdAt: 1, revision: 1, commitSHA: candidateSHA, remoteHeadSHA: candidateSHA,
      pullRequestNumber: pullNumber, pullRequestURL: pullURL, status: "changes_requested",
    },
    pendingDecision: null,
    reworkDecision: {
      source: "human", kind: "changes_requested", feedback: "Keep the review feedback", gateID: "gate_rework",
      gateRevision: 1, commentID: 1, receivedAt: 1,
    },
  })
  const slot = await h.capacity.acquire({ projectKey: "project", jobID: job.jobID })
  if (!slot) throw new Error("capacity unavailable")
  await h.store.create({ ...job, capacity: { token: slot.token, generation: slot.generation, state: "active" } })
  return job
}

describe("v0.8 lifecycle", () => {
  it("recovers a saved draft before provider admission and reopens it after confirmed cancellation", async () => {
    const h = await harness()
    h.executor.beforeValidate = async () => {
      h.ownScheduler(false)
      throw new Error("scheduler interrupted before provider admission")
    }
    await h.engine.tick()
    const [saved] = await h.store.list()
    expect(saved).toMatchObject({
      status: "starting", launch: "preparing", attempts: 0,
      publication: { status: "pending", pullRequestNumber: pullNumber, headSHA: initialSHA },
    })
    expect(h.executor.starts).toBe(0)
    expect(h.source.pulls.get(pullNumber)).toMatchObject({ state: "open", draft: true, headSHA: initialSHA })

    h.executor.beforeValidate = undefined
    h.ownScheduler(true)
    h.engine = h.restart()
    const running = await waitFor(h, (job) => job.status === "running")
    expect(running).toMatchObject({ jobID: saved!.jobID, pullRequestNumber: pullNumber, attempts: 1 })
    expect(h.publisher.initialized).toBe(1)
    expect(h.executor.starts).toBe(1)

    await h.engine.cancel(running.jobID)
    expect(h.source.pulls.get(pullNumber)?.state).toBe("closed")
    expect(h.source.appliedLabels.get(pullNumber)).toEqual(new Set())
    expect((await h.capacity.snapshot()).used).toBe(0)
    await h.engine.retry(running.jobID)
    const retried = await waitFor(h, (job) => job.status === "running" && job.attempts === 2)
    expect(retried).toMatchObject({ jobID: running.jobID, pullRequestNumber: pullNumber, branch: running.branch, workspaceDirectory: running.workspaceDirectory })
    expect(h.publisher.initialized).toBe(1)
    expect(h.source.pulls.get(pullNumber)).toMatchObject({ state: "open", draft: true })
  })

  it("uses the PR for controls and review, ignoring issue decisions and unrelated PRs", async () => {
    const h = await harness()
    const running = await waitFor(h, (job) => job.status === "running")
    h.source.listReady = async () => ({ issues: [], skipped: [] })
    expect(h.source.published).toEqual([])
    expect(h.source.appliedLabels.get(issueNumber)).toEqual(new Set())
    expect(h.source.appliedLabels.get(pullNumber)).toEqual(new Set(["agent-running"]))
    h.publisher.beforePublish = async () => expect((await h.capacity.snapshot()).used).toBe(0)
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", sessionID: "final-session", summary: "Implemented", evidence: [{ kind: "command", value: "tests passed" }] }
    const waiting = await waitFor(h, (job) => job.status === "awaiting_approval")
    expect(waiting.sessionID).toBe("final-session")
    expect(h.source.appliedLabels.get(pullNumber)).toEqual(new Set(["agent-review"]))
    const gate = waiting.gate!
    const at = new Date(gate.createdAt + 1_000).toISOString()
    const comment = (number: number, id: number, body: string, author = "alice") => {
      h.source.addComment(number, { id, author, body, createdAt: at, updatedAt: at })
    }
    expect(h.source.published).toEqual([
      expect.objectContaining({ conversationNumber: pullNumber, marker: expect.stringContaining("taskfeed:gate"), body: expect.stringContaining("tests passed") }),
    ])

    const approve = approvalCommand(gate.id, gate.revision)
    comment(issueNumber, 601, approve)
    comment(pullNumber + 1, 602, approve)
    comment(pullNumber, 603, approve, "mallory")
    comment(pullNumber, 604, "Looks good to me!")
    comment(pullNumber + 1, 605, "/taskfeed cancel")
    comment(pullNumber, 606, "/taskfeed cancel", "mallory")
    for (const [index, command] of ["status", "recover", "resume", "retry"].entries()) {
      comment(pullNumber, 607 + index, `/taskfeed ${command}`)
    }
    h.advance(6_000)
    await h.engine.tick()
    expect((await h.store.get(running.jobID))?.status).toBe("awaiting_approval")
    const controls = await h.store.controls()
    expect(controls.map((control) => [control.action, control.status])).toEqual([
      ["cancel", "refused"], ["status", "succeeded"], ["recover", "refused"], ["resume_job", "succeeded"], ["retry", "refused"],
    ])
    expect(controls.every((control) => control.remote?.kind === "comment" && control.remote.conversationNumber === pullNumber)).toBe(true)
    expect(h.source.published.every((notice) => notice.conversationNumber === pullNumber)).toBe(true)
    const replies = h.source.published.length
    h.advance(6_000)
    await h.restart().tick()
    expect(h.source.published).toHaveLength(replies)

    comment(pullNumber, 611, "/taskfeed cancel")
    h.advance(6_000)
    await h.engine.tick()
    expect((await h.store.get(running.jobID))?.status).toBe("cancelled")
    expect(h.source.published.at(-1)).toMatchObject({ conversationNumber: pullNumber, body: expect.stringContaining("cancel succeeded") })
    expect(h.executor.starts).toBe(1)
  })

  it("replaces an open issue gate for the same candidate and rejects its old commands after restart", async () => {
    const h = await harness()
    await waitFor(h, (job) => job.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    const waiting = await waitFor(h, (job) => job.status === "awaiting_approval")
    const legacy = { ...waiting.gate!, id: "legacy_gate", commentID: 901, commentConversationNumber: undefined }
    await h.store.mutate(waiting.jobID, (job) => ({ ...job, gate: legacy }))
    h.source.published = []
    const at = new Date(legacy.createdAt + 1_000).toISOString()
    const body = approvalCommand(legacy.id, legacy.revision)
    h.source.addComment(issueNumber, { id: 700, author: "alice", body, createdAt: at, updatedAt: at })
    h.source.addComment(pullNumber, { id: 701, author: "alice", body, createdAt: at, updatedAt: at })
    h.advance(6_000)
    await h.restart().tick()
    const updated = (await h.store.get(waiting.jobID))!
    expect(updated.status).toBe("awaiting_approval")
    expect(updated.gate).toMatchObject({ revision: legacy.revision + 1, commitSHA: candidateSHA, commentConversationNumber: pullNumber })
    expect(updated.gate?.id).not.toBe(legacy.id)
    expect(h.source.published).toHaveLength(1)
    expect(h.source.published[0]).toMatchObject({ conversationNumber: pullNumber, body: expect.stringContaining(approvalCommand(updated.gate!.id, updated.gate!.revision)) })

    const decidedAt = new Date(updated.gate!.createdAt + 1_000).toISOString()
    h.source.addComment(pullNumber, { id: 702, author: "alice", body: approvalCommand(updated.gate!.id, updated.gate!.revision), createdAt: decidedAt, updatedAt: decidedAt })
    h.advance(6_000)
    await h.restart().tick()
    expect((await h.store.get(waiting.jobID))?.gate).toMatchObject({ status: "approved", decisionCommentID: 702, decisionCommentConversationNumber: pullNumber })
    expect(h.source.published.filter((notice) => notice.marker.includes("taskfeed:gate"))).toHaveLength(1)
    expect(h.publisher.published).toBe(1)
  })

  it("recovers feedback already admitted on the original issue after restart", async () => {
    const h = await harness()
    await waitFor(h, (job) => job.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    const waiting = await waitFor(h, (job) => job.status === "awaiting_approval")
    const gate = { ...waiting.gate!, commentConversationNumber: undefined, status: "changes_requested" as const }
    const body = changesCommand(gate.id, gate.revision)
    const at = new Date(gate.createdAt + 1_000).toISOString()
    h.source.addComment(issueNumber, { id: 703, author: "alice", body, createdAt: at, updatedAt: at })
    await h.store.mutate(waiting.jobID, (job) => ({
      ...job,
      gate,
      pendingDecision: {
        source: "human", kind: "changes_requested", feedback: "Preserve the existing feedback",
        gateID: gate.id, gateRevision: gate.revision, commentID: 703, receivedAt: gate.createdAt + 1_000,
        commentAuthor: "alice", commentBodyHash: stableHash(body, 64), reviewedSHA: candidateSHA,
      },
    }))
    h.executor.state = { state: "running" }
    h.advance(6_000)
    await h.restart().tick()
    expect(h.source.commentReads).toContainEqual({ number: issueNumber, id: 703 })
    expect(h.source.commentReads).not.toContainEqual({ number: pullNumber, id: 703 })
    expect((await h.store.get(waiting.jobID))?.reworkDecision?.feedback).toBe("Preserve the existing feedback")
    expect(h.executor.continues).toBe(1)
  })

  it("runs discover → publish → human approval → manual merge → complete", async () => {
    const h = await harness()
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-1", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    let job = await waitFor(h, (candidate) => candidate.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    job = await waitFor(h, (candidate) => candidate.status === "awaiting_approval")
    expect(h.executor.starts).toBe(1)
    expect(h.publisher.published).toBe(1)
    expect(job.gate?.status).toBe("open")
    expect(job.publication?.pullRequestNumber).toBe(pullNumber)

    const gate = job.gate!
    const at = new Date(gate.createdAt + 1_000).toISOString()
    h.source.decisions = [{
      id: 501, author: "alice", body: approvalCommand(gate.id, gate.revision), createdAt: at, updatedAt: at,
    }]
    h.source.comments.set(501, h.source.decisions[0]!)
    job = await waitFor(h, (candidate) => candidate.status === "integrating")
    expect(job.gate?.status).toBe("approved")

    h.delivery.observation = { kind: "merged", sha: candidateSHA, at: Date.now() }
    job = await waitFor(h, (candidate) => candidate.status === "completed")
    expect(job.externalOutcome?.kind).toBe("merged")
    expect(job.capacity).toBeNull()
    expect(h.workspace.cleanups).toBe(1)
  })

  it("blocks a timed-out approval agent without releasing unconfirmed capacity", async () => {
    const h = await harness(true)
    h.loaded.config.limits.execution_timeout_seconds = 60
    h.executor.integrationState = { state: "running" }
    h.executor.cancelConfirmed = false
    await waitFor(h, (candidate) => candidate.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    const awaiting = await waitFor(h, (candidate) => candidate.status === "awaiting_approval")
    let job = (await h.store.get(awaiting.jobID))!
    for (let index = 0; index < 10 && job.integration?.status !== "running"; index++) {
      h.advance(6_000)
      await h.engine.tick()
      job = (await h.store.get(awaiting.jobID))!
    }
    expect(job.integration?.status).toBe("running")
    h.advance(61_000)
    await h.engine.tick()
    const blocked = (await h.store.get(job.jobID))!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("integration_timeout_unconfirmed")
    expect(blocked.capacity).not.toBeNull()
  })

  it("keeps capacity while the provider is waiting and resumes automatically", async () => {
    const h = await harness()
    h.executor.state = { state: "waiting", error: { code: "flowgraph_human", message: "Respond in Flowgraph" } }
    const job = await waitFor(h, (candidate) => candidate.waiting != null)
    expect(job.status).toBe("running")
    expect(job.capacity).not.toBeNull()
    expect(job.blocker).toBeNull()
  })

  it.each([true, false])("closes the empty draft when execution leaves its tree unchanged (provider noChanges: %s)", async (noChanges) => {
    const h = await harness()
    h.executor.state = { state: "completed", summary: "No changes required", evidence: [], noChanges }
    const job = await waitFor(h, (candidate) => candidate.status === "completed")
    expect(job.publication).toMatchObject({ status: "pending", pullRequestNumber: pullNumber, closedByTaskfeed: true })
    expect(h.source.pulls.get(pullNumber)?.state).toBe("closed")
    expect(h.source.appliedLabels.get(issueNumber)).toEqual(new Set(["agent-completed"]))
    expect(h.source.appliedLabels.get(pullNumber)).toEqual(new Set())
    expect(h.publisher.published).toBe(0)
  })

  it("blocks an unknown admission instead of starting a replacement execution", async () => {
    const h = await harness()
    const issue = {
      repository, number: 7, title: "Uncertain", url: `https://github.com/${repository}/issues/7`,
      body: "body", bodyHash: "hash", labels: ["agent-ready"], updatedAt: new Date().toISOString(),
      enqueuedBy: "alice", enqueuedAt: Date.now(), comments: [], linkedPullRequests: [],
    }
    const job = createJob({
      projectKey: "project", issue, execution: { type: "agent", name: "build" }, idempotencyKey: "uncertain",
      statusLabels: { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
      now: Date.now(), jobID: "tf_uncertain",
    })
    const slot = await h.capacity.acquire({ projectKey: "project", jobID: job.jobID, state: "active" })
    if (!slot) throw new Error("capacity unavailable")
    const workspace = await h.workspace.prepare({ issueNumber: 7, title: "Uncertain", jobID: job.jobID })
    await h.store.create({
      ...job,
      status: "starting",
      launch: "admitting",
      launchAttempt: 1,
      attempts: 0,
      workspace,
      capacity: { token: slot.token, generation: slot.generation, state: "active" },
    })
    h.executor.starts = 0
    await h.engine.tick()
    const blocked = (await h.engine.snapshot()).jobs.find((item) => item.jobID === job.jobID)!
    expect(blocked.status).toBe("blocked")
    expect(blocked.blocker?.code).toBe("admission_unknown")
    expect(blocked.capacity?.state).toBe("ambiguous")
    expect(h.executor.starts).toBe(0)
  })

  it("integrates and merges an approved candidate under autonomous delivery", async () => {
    const h = await harness(false, true)
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-1", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    let job = await waitFor(h, (candidate) => candidate.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    job = await waitFor(h, (candidate) => candidate.status === "awaiting_approval")
    const gate = job.gate!
    const at = new Date(gate.createdAt + 1_000).toISOString()
    h.source.decisions = [{ id: 502, author: "alice", body: approvalCommand(gate.id, gate.revision), createdAt: at, updatedAt: at }]
    h.source.comments.set(502, h.source.decisions[0]!)
    job = await waitFor(h, (candidate) => candidate.status === "integrating")
    for (let index = 0; index < 6 && h.delivery.merges === 0; index++) {
      h.advance(6_000)
      await h.engine.tick()
    }
    expect(h.delivery.merges).toBe(1)
    h.delivery.observation = { kind: "merged", sha: candidateSHA, at: Date.now() }
    job = await waitFor(h, (candidate) => candidate.status === "completed")
    expect(job.externalOutcome?.kind).toBe("merged")
  })

  it("uses the integration agent for autonomous approval and keeps the merge manual", async () => {
    const h = await harness(true)
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-1", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    let job = await waitFor(h, (candidate) => candidate.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    job = await waitFor(h, (candidate) => candidate.status === "integrating")
    expect(job.gate?.status).toBe("approved")
    expect(job.gate?.decidedBy).toBe("agent:integrator")
    expect(h.executor.starts).toBeGreaterThanOrEqual(2)
    expect(h.delivery.merges).toBe(0)
  })

  it("validates execution at the prepared worktree instead of the canonical checkout", async () => {
    const h = await harness()
    const job = await waitFor(h, (candidate) => candidate.status === "running")
    expect(h.executor.validated[0]).toMatchObject({
      name: "build",
      directory: "/tmp/taskfeed-worktree-1",
    })
    expect(h.executor.startedContexts[0]).toEqual(h.executor.context)
    expect(job.capacity).not.toBeNull()
  })

  it("retries an existing worktree with its pinned context after the latest configuration changes", async () => {
    const h = await harness()
    const running = await waitFor(h, (candidate) => candidate.status === "running")
    const pinned = h.executor.context
    h.executor.state = { state: "failed", evidence: [], error: { code: "agent_failed", message: "failed" } }
    await waitFor(h, (candidate) => candidate.status === "failed")
    h.executor.context = {
      ...pinned,
      configHash: "f".repeat(64),
      agents: { ...pinned.agents, build: "9".repeat(64) },
    }
    await h.engine.retry(running.jobID)
    await waitFor(h, (candidate) => candidate.status === "running" && candidate.attempts === 2)
    expect(h.executor.validated.at(-1)?.expected).toEqual(pinned)
    expect(h.executor.startedContexts.at(-1)).toEqual(pinned)
    expect((await h.store.get(running.jobID))?.executionContext).toEqual(pinned)
  })

  it("resolves the integration agent at delivery rather than execution admission", async () => {
    const h = await harness(true)
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-1", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    await waitFor(h, (candidate) => candidate.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    await waitFor(h, (candidate) => candidate.status === "awaiting_approval")
    expect(h.executor.validated.some((input) => input.name === "integrator")).toBe(false)
    await waitFor(h, (candidate) => candidate.status === "integrating")
    expect(h.executor.validated.find((input) => input.name === "integrator")).toMatchObject({
      directory: "/tmp/taskfeed-worktree-1",
    })
  })

  it("blocks an inactive provider blocker, releases capacity and preserves rework feedback", async () => {
    const h = await harness()
    const job = await seedRunningRework(h)
    h.executor.state = {
      state: "blocked",
      inactive: true,
      summary: "No shell or file-write tools in the implementer session",
      executionOutcome: {
        status: "paused",
        node: "implementer",
        outcome: "blocked",
        reason: "No shell or file-write tools in the implementer session",
      },
      error: {
        code: "workflow_blocked",
        message: "No shell or file-write tools in the implementer session",
        action: "Resolve the provider blocker, then retry.",
      },
    }
    await h.engine.tick()
    const blocked = (await h.store.get(job.jobID))!
    expect(blocked.status).toBe("blocked")
    expect(blocked.capacity).toBeNull()
    expect((await h.capacity.snapshot()).used).toBe(0)
    expect(blocked.pendingDecision?.feedback).toBe("Keep the review feedback")
    expect(blocked.gate?.status).toBe("changes_requested")
    expect(blocked.executionOutcome).toMatchObject({
      status: "paused", node: "implementer", outcome: "blocked",
      reason: "No shell or file-write tools in the implementer session",
    })
    expect(blocked.blocker).toMatchObject({
      code: "workflow_blocked",
      message: "No shell or file-write tools in the implementer session",
    })
  })

  it("fails a retryable provider outcome and preserves rework feedback through retry", async () => {
    const h = await harness()
    const job = await seedRunningRework(h)
    h.executor.state = {
      state: "failed",
      summary: "Temporary provider failure",
      executionOutcome: { status: "paused", node: "implementer", outcome: "retryable", reason: "Temporary provider failure" },
      error: { code: "workflow_retryable", message: "Temporary provider failure" },
    }
    await h.engine.tick()
    const failed = (await h.store.get(job.jobID))!
    expect(failed.status).toBe("failed")
    expect(failed.capacity).toBeNull()
    expect(failed.retryAt).toBeGreaterThan(Date.now())
    expect(failed.pendingDecision?.feedback).toBe("Keep the review feedback")
    expect(failed.gate?.status).toBe("changes_requested")
    expect(failed.executionOutcome).toMatchObject({ outcome: "retryable", reason: "Temporary provider failure" })

    await h.engine.retry(job.jobID)
    const queued = (await h.store.get(job.jobID))!
    expect(queued.status).toBe("queued")
    expect(queued.reworkDecision?.feedback).toBe("Keep the review feedback")
    expect(queued.gate?.status).toBe("changes_requested")
    const at = new Date().toISOString()
    h.source.addComment(job.task.issueNumber, { id: 1, author: "alice", body: "Keep the review feedback", createdAt: at, updatedAt: at })
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: job.workspace!.branch, baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    h.workspace.head = candidateSHA
    h.executor.state = { state: "running" }
    const retried = await waitFor(h, (value) => value.status === "running" && value.attempts === 2)
    expect(retried).toMatchObject({ status: "running", pullRequestNumber: pullNumber, workspaceDirectory: job.workspace!.directory })
    expect(h.executor.starts).toBe(1)
    expect(h.publisher.initialized).toBe(0)
  })

  it("keeps repeated recovery of a failed job idempotent", async () => {
    const h = await harness()
    const failed = await failRunningJob(h)
    const stored = (await h.store.get(failed.jobID))!
    expect(stored.status).toBe("failed")
    expect(stored.executionRef).toBeNull()
    expect(stored.capacity).toBeNull()
    const attempts = stored.attempts
    const eventCount = stored.events.length
    const historyCount = stored.executionHistory.length

    await h.engine.recover(failed.jobID)
    await h.engine.recover(failed.jobID)

    const recovered = (await h.store.get(failed.jobID))!
    expect(recovered.status).toBe("failed")
    expect(recovered.attempts).toBe(attempts)
    expect(recovered.blocker).toEqual(stored.blocker)
    expect(recovered.lastError).toBe(stored.lastError)
    expect(recovered.recovery).toEqual(stored.recovery)
    expect(recovered.executionRef).toBeNull()
    expect(recovered.capacity).toBeNull()
    expect(recovered.executionHistory).toHaveLength(historyCount)
    expect(recovered.events).toHaveLength(eventCount)
    expect(recovered.workspace).toEqual(stored.workspace)
    expect((await h.capacity.snapshot()).used).toBe(0)
    expect(h.workspace.cleanups).toBe(0)

    await h.engine.retry(failed.jobID)
    const queued = (await h.store.get(failed.jobID))!
    expect(queued.status).toBe("queued")
    expect(queued.attempts).toBe(attempts)
    expect(queued.workspace).toEqual(stored.workspace)
  })

  it("keeps recovery of a timeout-failed job idempotent", async () => {
    const h = await harness()
    h.loaded.config.limits.execution_timeout_seconds = 60
    const running = await waitFor(h, (candidate) => candidate.status === "running")
    h.advance(61_000)
    await h.engine.tick()
    const stored = (await h.store.get(running.jobID))!
    expect(stored.status).toBe("failed")
    expect(stored.executionRef).not.toBeNull()
    const eventCount = stored.events.length

    h.executor.state = { state: "failed", error: { code: "agent_failed", message: "Provider reported failure" } }
    await h.engine.recover(stored.jobID)
    await h.engine.recover(stored.jobID)

    const recovered = (await h.store.get(stored.jobID))!
    expect(recovered.status).toBe("failed")
    expect(recovered.blocker).toEqual(stored.blocker)
    expect(recovered.lastError).toBe(stored.lastError)
    expect(recovered.executionRef).toBeNull()
    expect(recovered.executionHistory).toHaveLength(stored.executionHistory.length + 1)
    expect(recovered.events).toHaveLength(eventCount)
  })

  it("resumes a failed job after repeated recovery", async () => {
    const h = await harness()
    const failed = await failRunningJob(h)
    const stored = (await h.store.get(failed.jobID))!

    await h.engine.recover(failed.jobID)
    await h.engine.recover(failed.jobID)
    await h.engine.resumeJob(failed.jobID)

    const resumed = (await h.store.get(failed.jobID))!
    expect(resumed.status).toBe("queued")
    expect(resumed.attempts).toBe(stored.attempts)
    expect(resumed.workspace).toEqual(stored.workspace)
  })

  it("reworks with the pinned context after configuration changes", async () => {
    const h = await harness()
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-1", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    await waitFor(h, (candidate) => candidate.status === "running")
    h.workspace.head = candidateSHA
    h.executor.state = { state: "completed", summary: "Implemented", evidence: [] }
    let job = await waitFor(h, (candidate) => candidate.status === "awaiting_approval")
    const pinned = h.executor.context
    h.executor.context = {
      ...pinned,
      configHash: "f".repeat(64),
      agents: { ...pinned.agents, build: "9".repeat(64) },
    }
    const gate = job.gate!
    const at = new Date(gate.createdAt + 1_000).toISOString()
    h.source.decisions = [{
      id: 503, author: "alice", body: changesCommand(gate.id, gate.revision), createdAt: at, updatedAt: at,
    }]
    h.source.comments.set(503, h.source.decisions[0]!)
    job = await waitFor(h, (candidate) => h.executor.continues === 1 && candidate.status === "running")
    expect(h.executor.validated.at(-1)?.expected).toEqual(pinned)
    expect((await h.store.get(job.jobID))?.executionContext).toEqual(pinned)
  })

  it("reopens review after a no-change continuation instead of retaining capacity", async () => {
    const h = await harness()
    const seeded = await seedRunningRework(h)
    h.workspace.head = candidateSHA
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-8", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    await h.store.mutate(seeded.jobID, (current) => ({
      ...current,
      gate: current.gate ? { ...current.gate, commentID: 900 } : null,
    }))
    const evidence = [{ kind: "command" as const, value: "focused validation => passed" }]
    h.executor.state = { state: "completed", summary: "Validation only", evidence, noChanges: true }

    h.advance(6_000)
    await h.engine.tick()

    const job = (await h.store.get(seeded.jobID))!
    expect(job.status).toBe("awaiting_approval")
    expect(job.capacity).toBeNull()
    expect((await h.capacity.snapshot()).used).toBe(0)
    expect(job.gate?.id).not.toBe("gate_rework")
    expect(job.gate?.status).toBe("open")
    expect(job.gate?.commitSHA).toBe(candidateSHA)
    expect(job.gate?.remoteHeadSHA).toBe(candidateSHA)
    expect(job.gate?.pullRequestNumber).toBe(pullNumber)
    expect(job.gate?.evidence).toEqual(evidence)
    expect(job.gate?.commentID).not.toBe(900)
    expect(job.publication?.pullRequestNumber).toBe(pullNumber)
    expect(job.workspace).toEqual(seeded.workspace)
    expect(job.reworkDecision).toBeUndefined()
    expect(h.executor.continues).toBe(0)
    expect(h.executor.starts).toBe(0)
  })

  it("returns an approved no-change execution to delivery without losing its gate", async () => {
    const h = await harness()
    const seeded = await seedRunningRework(h)
    h.workspace.head = candidateSHA
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-8", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    await h.store.mutate(seeded.jobID, (current) => ({
      ...current,
      gate: current.gate ? { ...current.gate, status: "approved" } : null,
    }))
    h.executor.state = { state: "completed", summary: "Validation only", evidence: [], noChanges: true }

    h.advance(6_000)
    await h.engine.tick()

    const job = (await h.store.get(seeded.jobID))!
    expect(job.status).toBe("awaiting_approval")
    expect(job.capacity).toBeNull()
    expect(job.gate?.id).toBe("gate_rework")
    expect(job.gate?.status).toBe("approved")
  })

  it("recovers a saved no-change continuation without rerunning it", async () => {
    const h = await harness()
    const seeded = await seedRunningRework(h)
    h.workspace.head = candidateSHA
    h.source.pulls.set(pullNumber, {
      number: pullNumber, url: pullURL, state: "open", draft: false,
      headSHA: candidateSHA, headRef: "taskfeed/issue-8", baseRef: "main", baseRepository: repository, headRepository: repository,
    })
    h.executor.state = { state: "running" }
    h.advance(6_000)
    await h.engine.tick()
    await h.store.mutate(seeded.jobID, (current) => ({
      ...current,
      completion: {
        noChanges: true,
        summary: "Validation only",
        evidence: [{ kind: "command", value: "focused validation => passed" }],
        headSHA: candidateSHA,
      },
    }))

    await h.engine.recover(seeded.jobID)

    const job = (await h.store.get(seeded.jobID))!
    expect(job.status).toBe("awaiting_approval")
    expect(job.capacity).toBeNull()
    expect(job.gate?.status).toBe("open")
    expect(job.gate?.evidence).toEqual([{ kind: "command", value: "focused validation => passed" }])
    expect(h.executor.continues).toBe(0)
    expect(h.executor.starts).toBe(0)
  })
})
