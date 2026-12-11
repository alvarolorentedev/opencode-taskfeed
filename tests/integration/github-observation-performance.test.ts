import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import type { LoadedConfig } from "../../src/config/load.js"
import { createJob } from "../../src/core/state.js"
import type {
  Executor as ExecutorPort,
  PublicationInput,
  Publisher as PublisherPort,
  WorkspaceProvider,
} from "../../src/core/ports.js"
import { JobSchema, type ExecutionObservation, type IssueTask, type Job, type Workspace as WorkspaceInfo } from "../../src/core/types.js"
import { TaskfeedEngine } from "../../src/runtime/engine.js"
import type { BackendsProvider, ReadyBackends } from "../../src/runtime/backends.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { ProjectStore } from "../../src/storage/jobs.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"
import { FileMutex } from "../../src/storage/locks.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { GitHubClient, type GitHubTransport } from "../../src/sources/github/client.js"
import { jobConversation } from "../../src/runtime/review-artifacts.js"
import { blockerComment } from "../../src/core/comments.js"
import { stableHash } from "../../src/util/ids.js"
import { redact } from "../../src/util/redact.js"

const HOUR = 3_600_000
const START = 1_800_000_000_000
const POLL_MS = 300_000
const STEP_MS = 30_000
const SHA = "a".repeat(40)

/**
 * Transport counts measured by running these same workloads with this harness
 * against be0e87e (the commit before this change) for one simulated hour after
 * a warm-up tick. Cached reads are not transport requests, so these counts are
 * the observed baseline rather than an estimated cadence.
 */
const MEASURED_BASELINE = {
  production: { issues: 11, pulls: 11, timelines: 0, comments: 11, listings: 11, total: 44 },
  review: { issues: 0, pulls: 0, timelines: 0, comments: 59, listings: 11, total: 70 },
  mixed: { issues: 1782, pulls: 132, timelines: 0, comments: 66, listings: 66, total: 2046 },
} as const

const dirs: string[] = []
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "taskfeed-observation-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
})

interface IssueFixture {
  readonly number: number
  body: string
  state: "open" | "closed"
  labels: readonly string[]
}

/** Counts every REST transport request, including retries and pagination. */
class CountingTransport implements GitHubTransport {
  readonly requests: string[] = []
  readonly issues = new Map<string, Map<number, IssueFixture>>()
  readonly timelines = new Map<string, Map<number, unknown[]>>()
  readonly pullStates = new Map<string, Map<number, "open" | "closed" | "merged">>()
  readonly comments = new Map<string, Array<{ id: number; body: string; at: string; login: string; conversation: number }>>()

  issue(repository: string, number: number): IssueFixture {
    const values = this.issues.get(repository) ?? new Map<number, IssueFixture>()
    this.issues.set(repository, values)
    const existing = values.get(number)
    if (existing) return existing
    const created = { number, body: "", state: "open" as const, labels: [] as string[] }
    values.set(number, created)
    return created
  }

  timeline(repository: string, number: number, events: unknown[]): void {
    const values = this.timelines.get(repository) ?? new Map<number, unknown[]>()
    this.timelines.set(repository, values)
    values.set(number, events)
  }

  pullState(repository: string, number: number, state: "open" | "closed" | "merged"): void {
    const values = this.pullStates.get(repository) ?? new Map<number, "open" | "closed" | "merged">()
    this.pullStates.set(repository, values)
    values.set(number, state)
  }

  async request<T>(input: { method: string; endpoint: string }): Promise<{ data: T; headers: Record<string, string>; status: number }> {
    const endpoint = input.endpoint.replace(/^\/+/u, "")
    this.requests.push(`${input.method} ${endpoint.split("?")[0]}`)
    return { data: this.respond(endpoint, input.method) as T, headers: {}, status: 200 }
  }

  reads(pattern: RegExp): number {
    return this.requests.filter((request) => request.startsWith("GET ") && pattern.test(request)).length
  }

  counts(): { issues: number; pulls: number; timelines: number; comments: number; listings: number; total: number } {
    return {
      issues: this.reads(/\/issues\/\d+$/u),
      pulls: this.reads(/\/pulls\/\d+$/u),
      timelines: this.reads(/\/issues\/\d+\/timeline$/u),
      comments: this.reads(/\/issues\/comments/u),
      listings: this.reads(/\/issues$/u),
      total: this.requests.length,
    }
  }

  clear(): void {
    this.requests.length = 0
  }

  private respond(endpoint: string, method: string): unknown {
    const owner = /^repos\/([^/]+\/[^/]+)/u.exec(endpoint)?.[1]
    if (!owner) return { login: "taskfeed" }
    const base = `repos/${owner}`
    if (endpoint === base) return { full_name: owner, default_branch: "main", permissions: { push: true } }
    if (endpoint.startsWith(`${base}/labels`)) return []
    if (endpoint.startsWith(`${base}/issues/comments/`)) {
      const id = Number(endpoint.slice(`${base}/issues/comments/`.length))
      const value = (this.comments.get(owner) ?? []).find((item) => item.id === id)
      if (!value) return undefined
      return {
        id: value.id,
        user: { login: value.login },
        body: value.body,
        issue_url: `https://api.github.com/repos/${owner}/issues/${value.conversation}`,
        created_at: value.at,
        updated_at: value.at,
      }
    }
    if (endpoint.startsWith(`${base}/issues/comments`)) {
      return (this.comments.get(owner) ?? []).map((value) => ({
        id: value.id,
        user: { login: value.login },
        body: value.body,
        issue_url: `https://api.github.com/repos/${owner}/issues/${value.conversation}`,
        created_at: value.at,
        updated_at: value.at,
      }))
    }
    if (endpoint.startsWith(`${base}/issues?`)) return []
    const pull = new RegExp(`^${base}/pulls/(\\d+)$`, "u").exec(endpoint)
    if (pull) {
      const number = Number(pull[1])
      const state = this.pullStates.get(owner)?.get(number) ?? "open"
      return {
        number,
        html_url: `https://github.com/${owner}/pull/${number}`,
        state: state === "open" ? "open" : "closed",
        ...(state === "merged" ? { merged_at: new Date(START).toISOString() } : {}),
        head: { sha: SHA, ref: "taskfeed/issue-1", repo: { full_name: owner } },
        base: { ref: "main", repo: { full_name: owner } },
        draft: false,
      }
    }
    if (method !== "GET") return { id: 700, html_url: `https://github.com/${owner}/issues/1` }
    const issue = new RegExp(`^${base}/issues/(\\d+)$`, "u").exec(endpoint)
    if (issue) {
      const value = this.issue(owner, Number(issue[1]))
      return {
        number: value.number,
        title: `Issue ${value.number}`,
        html_url: `https://github.com/${owner}/issues/${value.number}`,
        body: value.body,
        state: value.state,
        updated_at: new Date(START).toISOString(),
        labels: value.labels.map((name) => ({ name })),
      }
    }
    const timeline = new RegExp(`^${base}/issues/(\\d+)/timeline$`, "u").exec(endpoint)
    if (timeline) return this.timelines.get(owner)?.get(Number(timeline[1])) ?? []
    if (new RegExp(`^${base}/issues/\\d+/comments`, "u").test(endpoint)) return []
    return []
  }
}

class FakeExecutor implements ExecutorPort {
  readonly mode = "agent" as const
  observation: ExecutionObservation = { state: "running" }
  async validate() { return undefined }
  async start() { return { sessionID: "s", promptMessageID: "m" } }
  async inspect(): Promise<ExecutionObservation> { return this.observation }
  async continue() { return { sessionID: "s", promptMessageID: "m" } }
  async cancel() { return { confirmed: true } }
  async recover() { return { kind: "unknown" as const, message: "none" } }
}

class FakeWorkspace implements WorkspaceProvider {
  async prepare(input: { jobID: string; issueNumber: number }): Promise<WorkspaceInfo> {
    return { directory: `/tmp/w-${input.jobID}`, branch: `taskfeed/issue-${input.issueNumber}`, baseBranch: "main", baseSHA: SHA, strategy: "git" as const, createdAt: 1 }
  }
  async state() { return { exists: true, clean: true, headSHA: SHA, dirtyFiles: [] } }
  async initialize() { return undefined }
  async sameTree() { return true }
  async cleanup() {}
}

class FakePublisher implements PublisherPort {
  readonly enabled = false
  async setPullRequestOpen() { return undefined }
  async publish(_input: PublicationInput) { return { status: "disabled" as const } }
}

function loaded(repository: string): LoadedConfig {
  const config = TaskfeedConfigSchema.parse({
    version: 3,
    source: { repository, labels: ["agent-ready"] },
    execution: { type: "agent", name: "build" },
    scheduler: { enabled: true, poll_interval_seconds: POLL_MS / 1_000, concurrency: 1 },
    approvals: { mode: "human", authorized_users: ["alice"], enqueue_users: ["alice"] },
    publication: { enabled: false },
  })
  return { status: "valid", path: "/tmp/.taskfeed.yaml", canonicalDirectory: "/tmp/canonical", contentHash: `config-${repository}`, repository, config, enqueueUsers: ["alice"] }
}

interface Harness {
  engine: TaskfeedEngine
  store: ProjectStore
  transport: CountingTransport
  source: GitHubSource
  executor: FakeExecutor
  backends: ReadyBackends
  advance(to: number): void
}

async function harness(repository = "owner/repo", transport = new CountingTransport()): Promise<Harness> {
  const config = loaded(repository)
  const store = new ProjectStore({ kv: new MemoryKV(), projectKey: `project-${repository}`, lock: new FileMutex(path.join(await temp(), "state.lock")) })
  let now = START
  const source = new GitHubSource({
    client: new GitHubClient({ runner: null as never, cwd: "/tmp", repository, transport }),
    repository,
    logger: new MemoryLogger(),
    snapshotCacheMs: POLL_MS,
    now: () => now,
  })
  const executor = new FakeExecutor()
  const backend: ReadyBackends = {
    config,
    source,
    executors: { agent: executor, workflow: executor } as never,
    workspace: new FakeWorkspace(),
    publisher: new FakePublisher(),
  }
  const provider: BackendsProvider = { async get() { return { kind: "ready", configState: config, backends: backend } } }
  const engine = new TaskfeedEngine({
    projectID: `id-${repository}`,
    canonicalDirectory: "/tmp/canonical",
    projectKey: `project-${repository}`,
    store,
    capacity: new CapacityManager(32, path.join(await temp(), "capacity")),
    leader: { async isLeader() { return true }, async heartbeat() { return true } },
    provider,
    logger: new MemoryLogger(),
    decisionPollMs: POLL_MS,
    now: () => now,
  })
  return { engine, store, transport, source, executor, backends: backend, advance: (to) => { now = to } }
}

function task(repository: string, number: number): IssueTask {
  return {
    repository,
    number,
    url: `https://github.com/${repository}/issues/${number}`,
    title: `Issue ${number}`,
    bodyHash: `hash-${number}`,
    body: "",
    labels: [],
    updatedAt: new Date(START).toISOString(),
    comments: [],
    linkedPullRequests: [],
    enqueuedBy: "alice",
    enqueuedAt: START,
  }
}

function job(repository: string, number: number, status: Job["status"], patch: Partial<Job> = {}): Job {
  const base = createJob({
    projectKey: `project-${repository}`,
    issue: task(repository, number),
    execution: { type: "agent", name: "build" },
    idempotencyKey: `key-${repository}-${number}`,
    statusLabels: { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
    now: START,
    jobID: `job-${repository}-${number}`,
  })
  return JobSchema.parse({ ...base, status, ...patch })
}

function readyEvent(event: "labeled" | "unlabeled", login = "alice"): unknown {
  return {
    id: 1,
    event,
    actor: { login },
    label: { name: "agent-ready" },
    created_at: new Date(START).toISOString(),
  }
}

function settledBlockerHash(value: Job): string {
  const target = jobConversation(value)
  const body = target.pullRequestURL
    ? redact(blockerComment(value))
    : "Taskfeed needs maintainer intervention to continue. See the Taskfeed dashboard for the blocker and recovery instructions."
  return stableHash(`${target.conversationNumber}\0${body}`, 64)
}

interface Workload {
  readonly running: number
  readonly blocked: number
  readonly failedPull: number
  readonly awaiting: number
  readonly queuedDependency: number
  readonly settled: number
}

function fixture(repository: string, workload: Workload, world: Harness): Job[] {
  const transport = world.transport
  const jobs: Job[] = []
  let number = 1
  const workspace = (value: number) => ({
    directory: `/tmp/w-${value}`, branch: `taskfeed/issue-${value}`, baseBranch: "main",
    baseSHA: SHA, strategy: "git" as const, createdAt: 1,
  })
  const pullNumber = (value: number) => 900 + value
  const pullURL = (value: number) => `https://github.com/${repository}/pull/${pullNumber(value)}`
  const add = (status: Job["status"], patch: Partial<Job> = {}) => {
    const value = number++
    transport.issue(repository, value)
    const created = job(repository, value, status, { workspace: workspace(value), ...patch })
    if (created.blocker) created.blockerCommentHash = settledBlockerHash(created)
    jobs.push(created)
    return value
  }
  for (let index = 0; index < workload.running; index++) {
    add("running", {
      attempts: 1,
      executionRef: { mode: "agent", sessionID: "s", runID: "r", startedAt: START },
      labels: { ready: [], applied: ["agent-running"] },
    })
  }
  for (let index = 0; index < workload.blocked; index++) {
    add("blocked", {
      blocker: { code: "provider_error", message: "needs intervention", at: START },
      labels: { ready: [], applied: ["agent-blocked"] },
    })
  }
  for (let index = 0; index < workload.failedPull; index++) {
    const value = number
    add("failed", {
      blocker: { code: "agent_failed", message: "failed", at: START },
      labels: { ready: [], applied: ["agent-blocked"], pullApplied: ["agent-blocked"] },
      gate: {
        id: `gate-${value}`, createdAt: START, revision: 1, commitSHA: SHA, remoteHeadSHA: SHA,
        pullRequestNumber: pullNumber(value), pullRequestURL: pullURL(value), status: "open",
        commentConversationNumber: pullNumber(value),
      },
      publication: {
        status: "published", branch: `taskfeed/issue-${value}`, baseBranch: "main",
        pullRequestNumber: pullNumber(value), pullRequestURL: pullURL(value), headSHA: SHA,
      },
    })
  }
  for (let index = 0; index < workload.awaiting; index++) {
    const value = number
    add("awaiting_approval", {
      labels: { ready: [], applied: ["agent-review"], pullApplied: ["agent-review"] },
      gate: {
        id: `gate-${value}`, createdAt: START, revision: 1, commitSHA: SHA, remoteHeadSHA: SHA,
        pullRequestNumber: pullNumber(value), pullRequestURL: pullURL(value), status: "open",
        commentConversationNumber: pullNumber(value), commentID: 1,
      },
      publication: {
        status: "published", branch: `taskfeed/issue-${value}`, baseBranch: "main",
        pullRequestNumber: pullNumber(value), pullRequestURL: pullURL(value), headSHA: SHA,
      },
    })
  }
  transport.issue(repository, 900).body = ""
  for (let index = 0; index < workload.queuedDependency; index++) {
    const value = add("queued", { labels: { ready: [], applied: [] } })
    transport.issue(repository, value).body = "Depends on: #900"
  }
  for (let index = 0; index < workload.settled; index++) {
    const value = number++
    transport.issue(repository, value)
    const status = index % 2 === 0 ? "completed" as const : "cancelled" as const
    jobs.push(job(repository, value, status, {
      labels: { ready: [], applied: status === "completed" ? ["agent-completed"] : [] },
      ...(status === "completed" ? { resultCommentID: 1 } : {}),
    }))
  }
  return jobs
}

async function seed(world: Harness, jobs: readonly Job[]): Promise<void> {
  for (const value of jobs) await world.store.create(value)
}

async function tickForOneHour(world: Harness, stepMs = STEP_MS): Promise<void> {
  for (let elapsed = 0; elapsed < HOUR; elapsed += stepMs) {
    world.advance(START + elapsed)
    await world.engine.tick()
  }
}

describe("GitHub observation budget", () => {
  it("shares queued issue and dependency reads within a poll window", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 0, awaiting: 0, queuedDependency: 20, settled: 0,
    }, world))
    await tickForOneHour(world)

    // Twelve poll windows: one shared issue read per queued task plus the
    // shared prerequisite, instead of separately re-reading the task body.
    expect(world.transport.reads(/\/issues\/\d+$/u)).toBeLessThanOrEqual(260)
    expect(world.transport.reads(/\/pulls\/\d+/u)).toBe(0)
  })

  it("performs no per-job issue or pull reads for settled terminal jobs", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 0, awaiting: 0, queuedDependency: 0, settled: 100,
    }, world))
    await tickForOneHour(world)

    expect(world.transport.reads(/\/issues\/\d+$/u)).toBe(0)
    expect(world.transport.reads(/\/pulls\/\d+/u)).toBe(0)
  })

  it("bounds routine reads for a failed job with a pull request", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 1, awaiting: 0, queuedDependency: 0, settled: 0,
    }, world))
    await world.engine.tick()
    world.transport.clear()
    await tickForOneHour(world)

    const counts = world.transport.counts()
    // One issue and one pull read per poll window keep external merge and
    // closure observable; no other per-job reads remain.
    expect(counts.issues).toBeLessThanOrEqual(Math.ceil(HOUR / POLL_MS))
    expect(counts.pulls).toBeLessThanOrEqual(Math.ceil(HOUR / POLL_MS))
    expect(counts.total).toBe(counts.issues + counts.pulls + counts.comments + counts.listings)
    expect(counts.comments + counts.listings).toBeLessThanOrEqual(2 * Math.ceil(HOUR / POLL_MS))
  })

  it("detects an external merge of a failed job's associated pull request", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 1, awaiting: 0, queuedDependency: 0, settled: 0,
    }, world))
    await world.engine.tick()
    world.transport.pullState("owner/repo", 901, "merged")
    world.advance(START + POLL_MS)
    await world.engine.tick()

    const [value] = await world.store.list()
    expect(value?.status).toBe("completed")
    expect(value?.externalOutcome?.kind).toBe("merged")
  })

  it("detects an external issue closure for a failed job with a pull request", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 1, awaiting: 0, queuedDependency: 0, settled: 0,
    }, world))
    await world.engine.tick()
    world.transport.issue("owner/repo", 1).state = "closed"
    world.advance(START + POLL_MS)
    await world.engine.tick()

    const [value] = await world.store.list()
    expect(value?.status).toBe("cancelled")
    expect(value?.externalOutcome?.kind).toBe("closed")
  })

  it("settles a failed pre-gate draft when its issue is closed externally", async () => {
    const world = await harness()
    const value = job("owner/repo", 1, "failed", {
      blocker: { code: "agent_failed", message: "failed", at: START },
      labels: { ready: [], applied: ["agent-blocked"], pullApplied: ["agent-blocked"] },
      workspace: {
        directory: "/tmp/w-1", branch: "taskfeed/issue-1", baseBranch: "main",
        baseSHA: SHA, strategy: "git" as const, createdAt: 1,
      },
      publication: {
        status: "pending", branch: "taskfeed/issue-1", baseBranch: "main",
        pullRequestNumber: 901, pullRequestURL: "https://github.com/owner/repo/pull/901", headSHA: SHA,
      },
    })
    value.blockerCommentHash = settledBlockerHash(value)
    world.transport.issue("owner/repo", 1)
    await seed(world, [value])
    await world.engine.tick()
    expect(world.transport.reads(/\/issues\/1$/u)).toBe(1)
    expect(world.transport.reads(/\/pulls\/901$/u)).toBe(0)

    world.transport.issue("owner/repo", 1).state = "closed"
    world.advance(START + POLL_MS)
    await world.engine.tick()

    const settled = await world.store.get(value.jobID)
    expect(settled?.status).toBe("cancelled")
    expect(settled?.externalOutcome?.kind).toBe("closed")
  })

  it("holds the production-like settled mix at bounded requests", async () => {
    const world = await harness()
    const workspace = (value: number) => ({
      directory: `/tmp/w-${value}`, branch: `taskfeed/issue-${value}`, baseBranch: "main",
      baseSHA: SHA, strategy: "git" as const, createdAt: 1,
    })
    const pull = (value: number) => ({
      pullRequestNumber: 900 + value,
      pullRequestURL: `https://github.com/owner/repo/pull/${900 + value}`,
    })
    const failed = job("owner/repo", 1, "failed", {
      blocker: { code: "agent_failed", message: "failed", at: START },
      labels: { ready: [], applied: ["agent-blocked"], pullApplied: ["agent-blocked"] },
      workspace: workspace(1),
      gate: {
        id: "gate-1", createdAt: START, revision: 1, commitSHA: SHA, remoteHeadSHA: SHA,
        status: "open", commentConversationNumber: 901, ...pull(1),
      },
      publication: {
        status: "published", branch: "taskfeed/issue-1", baseBranch: "main", headSHA: SHA, ...pull(1),
      },
    })
    failed.blockerCommentHash = settledBlockerHash(failed)
    const cancelled = [2, 3].map((value) => job("owner/repo", value, "cancelled", {
      labels: { ready: [], applied: [] }, workspace: workspace(value),
    }))
    const completed = job("owner/repo", 4, "completed", {
      labels: { ready: [], applied: ["agent-completed"] }, resultCommentID: 1, workspace: workspace(4),
    })
    for (const value of [failed, ...cancelled, completed]) world.transport.issue("owner/repo", value.task.issueNumber)
    await seed(world, [failed, ...cancelled, completed])
    await world.engine.tick()
    world.transport.clear()
    await tickForOneHour(world)

    const counts = world.transport.counts()
    // Measured with this harness against be0e87e: the pre-change baseline is
    // 44 requests (11 issues, 11 pulls, 11 comment scans, 11 ready listings).
    // The settled cancelled and completed jobs contribute no per-job reads;
    // the failed job retains the pull observation that detects an external
    // merge or issue closure.
    expect(counts).toEqual(MEASURED_BASELINE.production)
    expect(world.transport.reads(/\/issues\/[234]$/u)).toBe(0)
    expect(world.transport.reads(/\/pulls\/(?!901$)\d+$/u)).toBe(0)
  })

  it("keeps explicit controls observable for a settled failure", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 1, awaiting: 0, queuedDependency: 0, settled: 0,
    }, world))
    world.transport.comments.set("owner/repo", [{
      id: 651, body: "/taskfeed status", login: "alice", at: new Date(START).toISOString(), conversation: 901,
    }])
    await world.engine.tick()
    expect((await world.store.controls()).map((control) => control.action)).toContain("status")
  })

  it("does not reuse a cached timeline when authorizing admission", async () => {
    const world = await harness()
    const repository = "owner/repo"
    world.transport.issue(repository, 1).labels = ["agent-ready"]
    world.transport.timeline(repository, 1, [readyEvent("labeled")])
    const summary = {
      repository,
      number: 1,
      title: "Issue 1",
      url: `https://github.com/${repository}/issues/1`,
      updatedAt: new Date(START).toISOString(),
      labels: ["agent-ready"],
    }
    world.source.beginObservation()
    try {
      // Prime the shared observational timeline with an authorized history.
      await world.source.listLinkedPullRequests(repository, 1)
      expect(world.transport.reads(/\/issues\/1\/timeline$/u)).toBe(1)

      // The live timeline now revokes the ready label; admission must not
      // decide from the observation cached earlier in the same tick.
      world.transport.timeline(repository, 1, [readyEvent("unlabeled")])
      world.transport.clear()
      await expect(world.source.authorizeAdmission(summary, {
        triggerLabels: ["agent-ready"],
        enqueueUsers: ["alice"],
      })).rejects.toThrow(/not authorized for enqueue/u)
      expect(world.transport.reads(/\/issues\/1\/timeline$/u)).toBe(1)
    } finally {
      world.source.endObservation()
    }
  })

  it("re-reads settled jobs on an explicit refresh", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 1, awaiting: 0, queuedDependency: 0, settled: 0,
    }, world))
    await world.engine.tick()
    world.transport.clear()
    await world.engine.refreshNow()
    expect(world.transport.reads(/\/issues\/\d+$/u)).toBe(1)
    expect(world.transport.reads(/\/pulls\/\d+/u)).toBe(1)
  })

  it("still stops a running execution when its issue is closed externally", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 1, blocked: 0, failedPull: 0, awaiting: 0, queuedDependency: 0, settled: 0,
    }, world))
    await world.engine.tick()
    expect(world.transport.reads(/\/issues\/\d+$/u)).toBe(1)
    world.transport.issue("owner/repo", 1).state = "closed"
    world.advance(START + POLL_MS)
    await world.engine.tick()
    const [value] = await world.store.list()
    expect(value?.status).toBe("cancelled")
    expect(value?.externalOutcome?.kind).toBe("closed")
  })

  it("re-reads issue and pull state immediately before publication", async () => {
    const world = await harness()
    world.transport.issue("owner/repo", 1)
    const value = job("owner/repo", 1, "running", {
      attempts: 1,
      executionRef: { mode: "agent", sessionID: "s", runID: "r", startedAt: START },
      labels: { ready: [], applied: ["agent-blocked"], pullApplied: ["agent-blocked"] },
      workspace: {
        directory: "/tmp/w-1", branch: "taskfeed/issue-1", baseBranch: "main",
        baseSHA: SHA, strategy: "git", createdAt: 1,
      },
      gate: {
        id: "gate-1", createdAt: START, revision: 1, commitSHA: SHA, remoteHeadSHA: SHA,
        pullRequestNumber: 901, pullRequestURL: "https://github.com/owner/repo/pull/901", status: "open",
        commentConversationNumber: 901,
      },
      publication: {
        status: "published", branch: "taskfeed/issue-1", baseBranch: "main",
        pullRequestNumber: 901, pullRequestURL: "https://github.com/owner/repo/pull/901", headSHA: SHA,
      },
    })
    await world.store.create(value)
    world.executor.observation = { state: "completed", summary: "Implemented", evidence: [] }
    await world.engine.tick()

    // One read from the routine external poll, then an exact re-read from the
    // publication guard: the cached observation must not decide publication.
    expect(world.transport.reads(/\/issues\/1$/u)).toBe(2)
    // The guard re-reads the pull; a later blocker artifact check may read again.
    expect(world.transport.reads(/\/pulls\/901$/u)).toBeGreaterThanOrEqual(2)
  })

  it("re-reads the pull request when accepting an agent approval", async () => {
    const world = await harness()
    const value = job("owner/repo", 1, "awaiting_approval", {
      labels: { ready: [], applied: ["agent-review"], pullApplied: ["agent-review"] },
      workspace: {
        directory: "/tmp/w-1", branch: "taskfeed/issue-1", baseBranch: "main",
        baseSHA: SHA, strategy: "git", createdAt: 1,
      },
      gate: {
        id: "gate-1", createdAt: START, revision: 1, commitSHA: SHA, remoteHeadSHA: SHA,
        pullRequestNumber: 901, pullRequestURL: "https://github.com/owner/repo/pull/901", status: "open",
        commentConversationNumber: 901,
      },
      publication: {
        status: "published", branch: "taskfeed/issue-1", baseBranch: "main",
        pullRequestNumber: 901, pullRequestURL: "https://github.com/owner/repo/pull/901", headSHA: SHA,
      },
      integration: {
        agent: "integrator", purpose: "approval", candidateSHA: SHA, requestID: "approval-1",
        executionRef: { mode: "agent", sessionID: "s", startedAt: START },
        status: "running", startedAt: START, updatedAt: START,
      },
    })
    await world.store.create(value)
    world.source.beginObservation()
    try {
      await world.source.getPullRequest("owner/repo", 901)
      world.transport.clear()
      const finish = (world.engine as unknown as {
        finishApprovalRun(job: Job, observation: ExecutionObservation, backend: ReadyBackends): Promise<void>
      }).finishApprovalRun.bind(world.engine)
      await finish(value, {
        state: "completed",
        summary: JSON.stringify({ headSHA: SHA, decision: "approve", rationale: "Verified the exact candidate." }),
      }, world.backends)
      expect(world.transport.reads(/\/pulls\/901$/u)).toBe(1)
      expect((await world.store.get(value.jobID))?.status).toBe("integrating")
    } finally {
      world.source.endObservation()
    }
  })

  it("bounds review polling without per-ticket issue or pull reads", async () => {
    const world = await harness()
    await seed(world, fixture("owner/repo", {
      running: 0, blocked: 0, failedPull: 0, awaiting: 2, queuedDependency: 0, settled: 0,
    }, world))
    await world.engine.tick()
    world.transport.clear()
    await tickForOneHour(world, 15_000)

    const counts = world.transport.counts()
    expect(counts).toEqual(MEASURED_BASELINE.review)
    expect(world.transport.reads(/\/issues\/\d+$/u)).toBe(0)
    expect(world.transport.reads(/\/pulls\/\d+/u)).toBe(0)
    // Approval and control discovery share one repository-wide scan; the
    // 60-second decision cap bounds the scan without touching each ticket.
    expect(counts.comments).toBeLessThanOrEqual(80)
  })

  it("cuts measured baseline reads on six repositories while keeping execution liveness checks", async () => {
    const transport = new CountingTransport()
    const workload: Workload = {
      running: 6, blocked: 6, failedPull: 2, awaiting: 0, queuedDependency: 6, settled: 0,
    }
    const repositories = 6
    const worlds: Harness[] = []
    for (let index = 0; index < repositories; index++) {
      const repository = `owner/repo-${index}`
      const world = await harness(repository, transport)
      await seed(world, fixture(repository, workload, world))
      worlds.push(world)
    }
    for (const world of worlds) await world.engine.tick()
    transport.clear()
    for (const world of worlds) await tickForOneHour(world, 60_000)

    const counts = transport.counts()
    // Issue reads fall from the measured 1,782 to 990, a 44% reduction.
    // The remaining reads are mandatory: a liveness issue read for each
    // running execution, a dispatch/dependency check for each queued job,
    // and the failed-PR observation. Together with unchanged discovery and
    // pull traffic that is 1,254 requests, 39% below the measured baseline.
    // Reaching 50% would require dropping one of those correctness checks.
    expect(counts.issues).toBeLessThanOrEqual(990)
    expect(counts.pulls).toBeLessThanOrEqual(MEASURED_BASELINE.mixed.pulls)
    expect(counts.comments).toBeLessThanOrEqual(MEASURED_BASELINE.mixed.comments)
    expect(counts.listings).toBeLessThanOrEqual(MEASURED_BASELINE.mixed.listings)
    expect(counts.total).toBeLessThanOrEqual(1254)
    expect(1 - counts.total / MEASURED_BASELINE.mixed.total).toBeGreaterThanOrEqual(0.38)

    const withSettled = new CountingTransport()
    const settledWorld = await harness("owner/settled", withSettled)
    await seed(settledWorld, fixture("owner/settled", { ...workload, settled: 100 }, settledWorld))
    await settledWorld.engine.tick()
    withSettled.clear()
    await tickForOneHour(settledWorld, 60_000)

    const withoutSettled = new CountingTransport()
    const plainWorld = await harness("owner/plain", withoutSettled)
    await seed(plainWorld, fixture("owner/plain", workload, plainWorld))
    await plainWorld.engine.tick()
    withoutSettled.clear()
    await tickForOneHour(plainWorld, 60_000)

    expect(withSettled.counts()).toEqual(withoutSettled.counts())
  })
})
