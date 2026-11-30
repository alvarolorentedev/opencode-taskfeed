import { describe, expect, it } from "vitest"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import type { TrustedContextSnapshot } from "../../src/executors/native/bridge.js"
import type { IssueTask, Workspace } from "../../src/core/types.js"
import { MemoryLogger } from "../../src/util/logger.js"

const canonical = "/tmp/canonical"
const worktree = "/tmp/worktree"
const task: IssueTask = {
  repository: "owner/repo",
  number: 1,
  title: "Fix it",
  url: "https://github.com/owner/repo/issues/1",
  body: "body",
  bodyHash: "hash",
  labels: ["agent-ready"],
  updatedAt: new Date().toISOString(),
  enqueuedBy: "alice",
  enqueuedAt: Date.now(),
  comments: [],
  linkedPullRequests: [],
}
const workspace: Workspace = {
  directory: worktree,
  branch: "taskfeed/issue-1",
  baseSHA: "base",
  strategy: "git",
  createdAt: 1,
}
const trusted: TrustedContextSnapshot = { agents: { build: "agent" }, plugins: { taskfeed: "plugin" } }

function client(input: { hash?: string; sessionDirectory?: string } = {}) {
  const calls: string[] = []
  const detail = {
    run: {
      runID: "run_1",
      workflowID: "wf",
      status: "running",
      revision: 1,
      runSessionID: "sess_1",
      steps: [],
    },
    pendingPermissions: [],
  }
  return {
    calls,
    async capabilities() {
      return { plugin: { name: "flowgraph", version: "1" }, rpc: { id: "flowgraph", version: 1 } }
    },
    async listWorkflows(_input?: unknown, options?: { location?: { directory?: string } }) {
      const hash = options?.location?.directory === canonical ? "hash" : input.hash ?? "hash"
      return {
        directory: options?.location?.directory ?? worktree,
        workflows: [{ id: "wf", valid: true, hash, errors: [], warnings: [] }],
      }
    },
    async startRun() {
      calls.push("startRun")
      return { runID: "run_1", status: "running", revision: 1 }
    },
    async getRun() {
      return detail
    },
    async getRunStep() {
      return { stepID: "step", result: {} }
    },
    async respondRun() {
      calls.push("respondRun")
      return { run: { ...detail.run, revision: 2 } }
    },
    async pauseRun() {
      calls.push("pauseRun")
      return { run: detail.run }
    },
    async resumeRun() {
      calls.push("resumeRun")
      return { run: detail.run }
    },
    async cancelRun() {
      calls.push("cancelRun")
      return { run: { ...detail.run, status: "cancelled" } }
    },
    sessionDirectory: input.sessionDirectory ?? worktree,
  }
}

async function executor(input: {
  client: ReturnType<typeof client>
  snapshot?: (directory: string) => Promise<TrustedContextSnapshot>
}) {
  return new FlowgraphExecutor({
    client: input.client as never,
    sessions: {
      async ensureLocation() {},
      async getSession() {
        return {
          id: "sess_1",
          location: { directory: input.client.sessionDirectory },
          time: {},
        }
      },
    },
    trust: {
      async snapshot(directory) {
        if (input.snapshot) return await input.snapshot(directory)
        return trusted
      },
    },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
}

async function start(instance: FlowgraphExecutor) {
  return await instance.start({
    jobID: "job_1",
    task,
    workspace,
    prompt: "implement",
    idempotencyKey: "idem",
    execution: { type: "workflow", name: "wf" },
    attempt: 1,
  })
}

describe("Flowgraph trusted execution context", () => {
  it("starts only when the worktree agents and plugins match the canonical snapshot", async () => {
    const fake = client()
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const started = await start(instance)
    expect(started.runID).toBe("run_1")
    expect(fake.calls).toEqual(["startRun"])
  })

  it("fails closed when a worktree agent definition differs", async () => {
    const fake = client()
    const instance = await executor({
      client: fake,
      snapshot: async (directory) =>
        directory === canonical ? trusted : { ...trusted, agents: { build: "changed" } },
    })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(instance)).rejects.toThrow(/Agent definitions/)
    expect(fake.calls).toEqual([])
  })

  it("fails closed when a worktree plugin differs", async () => {
    const fake = client()
    const instance = await executor({
      client: fake,
      snapshot: async (directory) =>
        directory === canonical ? trusted : { ...trusted, plugins: { taskfeed: "changed" } },
    })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(instance)).rejects.toThrow(/Plugin configuration/)
    expect(fake.calls).toEqual([])
  })

  it("still rejects a workflow hash mismatch and sessions outside the worktree", async () => {
    const hash = client({ hash: "changed" })
    const mismatch = await executor({ client: hash })
    await mismatch.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(mismatch)).rejects.toThrow(/does not match the canonical workflow/)
    expect(hash.calls).toEqual([])

    const outside = client({ sessionDirectory: "/tmp/outside" })
    const isolation = await executor({ client: outside })
    await isolation.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(isolation)).rejects.toThrow(/outside the Taskfeed worktree/)
    expect(outside.calls).toContain("cancelRun")
  })

  it("blocks inspection when the trusted context changes mid-run", async () => {
    let trustedNow = true
    const fake = client()
    const instance = await executor({
      client: fake,
      snapshot: async (directory) =>
        directory === canonical || trustedNow ? trusted : { ...trusted, agents: { build: "changed" } },
    })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    await start(instance)
    trustedNow = false
    const observation = await instance.inspect({
      jobID: "job_1",
      runID: "run_1",
      workspaceDirectory: worktree,
    })
    expect(observation.state).toBe("blocked")
    expect(observation.error?.code).toBe("trusted_context_changed")
    expect(fake.calls).toContain("cancelRun")
  })
})
