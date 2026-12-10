import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import type { LoadedConfig } from "../../src/config/load.js"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import type { Executor as ExecutorPort, PublicationInput, Publisher as PublisherPort, WorkspaceProvider } from "../../src/core/ports.js"
import type { ExecutionObservation, Workspace as WorkspaceInfo } from "../../src/core/types.js"
import { TaskfeedEngine } from "../../src/runtime/engine.js"
import type { BackendsProvider, ReadyBackends } from "../../src/runtime/backends.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { ProjectStore } from "../../src/storage/jobs.js"
import { MemoryKV } from "../helpers/memory.js"
import { FileMutex } from "../../src/storage/locks.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { GitHubClient } from "../../src/sources/github/client.js"
import { MemoryLogger } from "../helpers/memory.js"
import { StatefulGitHub } from "../helpers/stateful-github.js"
import { ghTransport } from "../helpers/github-transport.js"

const dirs: string[] = []
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "taskfeed-enqueue-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

class FakeExecutor implements ExecutorPort {
  readonly mode = "agent" as const
  starts = 0
  submits = 0
  responds: string[] = []
  state: ExecutionObservation = { state: "running" }
  async validate() {
    return undefined
  }
  async start() {
    this.starts++
    this.state = { state: "running", sessionID: "sess_1" }
    return { sessionID: "sess_1", promptMessageID: "msg_1" }
  }
  async inspect() {
    return this.state
  }
  async continue() {
    this.responds.push("continue")
    this.state = { state: "running", sessionID: "sess_1" }
    return { sessionID: "sess_1", promptMessageID: "msg_2" }
  }
  async cancel() {
    return { confirmed: true }
  }
  async recover() {
    return this.starts > 0
      ? { kind: "found" as const, handle: { sessionID: "sess_1", promptMessageID: "msg_1" } }
      : { kind: "unknown" as const, message: "no session" }
  }
}

class FakeWorkspace implements WorkspaceProvider {
  head = "b".repeat(40)
  async prepare(input: { jobID: string; issueNumber: number }): Promise<WorkspaceInfo> {
    return {
      directory: `/tmp/worktree-${input.jobID}`,
      branch: `taskfeed/issue-${input.issueNumber}`,
      baseBranch: "main",
      baseSHA: "b".repeat(40),
      strategy: "git",
      createdAt: 1,
    }
  }
  async state() {
    return { exists: true, clean: true, headSHA: this.head, dirtyFiles: [] }
  }
  async initialize() { return (this.head = "c".repeat(40)) }
  async sameTree(first: string, second: string) { return first === second || (first === "b".repeat(40) && second === "c".repeat(40)) }
  async cleanup() {}
}

class FakePublisher implements PublisherPort {
  readonly enabled = true
  constructor(private readonly github: StatefulGitHub) {}
  async setPullRequestOpen() { return undefined }
  async publish(input: PublicationInput) {
    this.github.pulls = [{
      number: 9, html_url: "https://github.com/owner/repo/pull/9", state: "open", draft: input.initialize === true,
      head: { ref: input.branch, sha: input.headSHA, repo: { full_name: "owner/repo" } },
      base: { ref: "main", repo: { full_name: "owner/repo" } },
    }]
    return {
      status: "published" as const,
      branch: input.branch,
      pullRequestNumber: 9,
      pullRequestURL: "https://github.com/owner/repo/pull/9",
      headSHA: input.headSHA,
    }
  }
}

function loaded(): LoadedConfig {
  const config = TaskfeedConfigSchema.parse({
    version: 3,
    source: { repository: "owner/repo", labels: ["agent-ready"] },
    execution: { type: "agent", name: "build" },
    scheduler: { enabled: true, poll_interval_seconds: 5, concurrency: 1 },
    approvals: { mode: "human", authorized_users: ["alice"], enqueue_users: ["alice"] },
    publication: { enabled: true },
  })
  return {
    status: "valid",
    path: "/tmp/.taskfeed.yaml",
    canonicalDirectory: "/tmp/canonical",
    contentHash: "config",
    repository: "owner/repo",
    config,
    enqueueUsers: ["alice"],
  }
}

async function setup(input: {
  github: StatefulGitHub
  executor?: FakeExecutor
  store?: ProjectStore
  capacity?: CapacityManager
  now?: () => number
}) {
  const source = new GitHubSource({
    client: new GitHubClient({ runner: input.github, cwd: "/tmp", transport: ghTransport(input.github) }),
    repository: "owner/repo",
    logger: new MemoryLogger(),
    ...(input.now ? { now: input.now } : {}),
  })
  const executor = input.executor ?? new FakeExecutor()
  const workspace = new FakeWorkspace()
  const publisher = new FakePublisher(input.github)
  const config = loaded()
  const backend: ReadyBackends = {
    config,
    source,
    executors: { agent: executor, workflow: executor } as never,
    workspace,
    publisher,
  }
  const provider: BackendsProvider = {
    async get() {
      return { kind: "ready", configState: config, backends: backend }
    },
  }
  const store =
    input.store ??
    new ProjectStore({
      kv: new MemoryKV(),
      projectKey: "project",
      lock: new FileMutex(path.join(await temp(), "state.lock")),
    })
  const capacity = input.capacity ?? new CapacityManager(1, path.join(await temp(), "capacity"))
  const engine = new TaskfeedEngine({
    projectID: "project-id",
    canonicalDirectory: "/tmp/canonical",
    projectKey: "project",
    store,
    capacity,
    leader: { async isLeader() { return true }, async heartbeat() { return true } },
    provider,
    logger: new MemoryLogger(),
    decisionPollMs: 0,
    ...(input.now ? { now: input.now } : {}),
  })
  return { engine, source, executor, workspace, store, capacity, github: input.github }
}

describe("enqueue authorization lifecycle", () => {
  it("executes authorized work after Taskfeed consumes the ready label", async () => {
    const github = new StatefulGitHub()
    github.label("alice")
    const context = await setup({ github })
    await context.engine.tick()
    expect(context.executor.starts).toBe(1)
    expect(github.issue.labels.some((label) => label.name === "agent-ready")).toBe(false)
    expect((await context.engine.snapshot()).jobs[0]?.status).toBe("running")
  })

  it("prevents admission when the ready label is removed immediately before authorization", async () => {
    const github = new StatefulGitHub()
    github.label("alice")
    github.onIssueRead = (read) => {
      if (read === 2) github.unlabel("alice")
    }
    const context = await setup({ github })
    await context.engine.tick()
    expect(context.executor.starts).toBe(0)
    expect((await context.store.list())).toHaveLength(0)
  })

  it("rejects unauthorized reapplication and unauthorized new work", async () => {
    const github = new StatefulGitHub()
    github.label("alice")
    github.unlabel("alice")
    github.label("mallory")
    const context = await setup({ github })
    await context.engine.tick()
    expect(context.executor.starts).toBe(0)
    expect((await context.store.list())).toHaveLength(0)
  })

  it("resumes changes-requested work and restart recovery without the consumed ready label", async () => {
    let now = Date.now()
    const github = new StatefulGitHub()
    github.label("alice")
    github.pulls.push({
      number: 9,
      html_url: "https://github.com/owner/repo/pull/9",
      state: "open",
      draft: true,
      head: { ref: "taskfeed/issue-1", sha: "a".repeat(40), repo: { full_name: "owner/repo" } },
      base: { ref: "main", repo: { full_name: "owner/repo" } },
    })
    const context = await setup({ github, now: () => now })
    await context.engine.tick()
    expect(github.issue.labels.some((label) => label.name === "agent-ready")).toBe(false)
    context.workspace.head = "a".repeat(40)
    context.executor.state = { state: "completed", sessionID: "sess_1", summary: "done", evidence: [] }
    await context.engine.tick()
    const waiting = (await context.engine.snapshot()).jobs[0]!
    expect(waiting.status).toBe("awaiting_approval")
    const at = new Date().toISOString()
    github.comments.push({
      id: 600,
      user: { login: "alice" },
      body: `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nAdd a test.`,
      created_at: at,
      updated_at: at,
      issue_url: "https://api.github.com/repos/owner/repo/issues/9",
    })
    now += 6_000
    await context.engine.tick()
    expect(context.executor.responds.at(-1)).toBe("continue")
    expect((await context.engine.snapshot()).jobs[0]?.status).toBe("running")

    const restartedExecutor = new FakeExecutor()
    restartedExecutor.starts = 1
    const restarted = await setup({
      github,
      now: () => now,
      executor: restartedExecutor,
      store: context.store,
      capacity: context.capacity,
    })
    await restarted.engine.tick()
    expect(restartedExecutor.starts).toBe(1)
    expect((await restarted.engine.snapshot()).jobs[0]?.status).toBe("running")
    expect(github.issue.labels.some((label) => label.name === "agent-ready")).toBe(false)
  })

  it("keeps approval bound to the exact comment after label consumption", async () => {
    let now = Date.now()
    const github = new StatefulGitHub()
    github.label("alice")
    github.pulls.push({
      number: 9,
      html_url: "https://github.com/owner/repo/pull/9",
      state: "open",
      draft: true,
      head: { ref: "taskfeed/issue-1", sha: "a".repeat(40), repo: { full_name: "owner/repo" } },
      base: { ref: "main", repo: { full_name: "owner/repo" } },
    })
    const context = await setup({ github, now: () => now })
    await context.engine.tick()
    context.workspace.head = "a".repeat(40)
    context.executor.state = { state: "completed", sessionID: "sess_1", summary: "done", evidence: [] }
    await context.engine.tick()
    const waiting = (await context.engine.snapshot()).jobs[0]!
    const at = new Date().toISOString()
    github.comments.push({
      id: 601,
      user: { login: "alice" },
      body: approvalCommand(waiting.gate!.id, waiting.gate!.revision),
      created_at: at,
      updated_at: at,
      issue_url: "https://api.github.com/repos/owner/repo/issues/9",
    })
    now += 6_000
    await context.engine.tick()
    expect((await context.engine.snapshot()).jobs[0]?.status).toBe("integrating")
    expect((await context.engine.snapshot()).jobs[0]?.gate?.status).toBe("approved")
  })
})
