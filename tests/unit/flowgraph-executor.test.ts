import { describe, expect, it } from "vitest"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import type { TrustedContextSnapshot } from "../../src/executors/native/bridge.js"
import type { ExecutionContext, IssueTask, Workspace } from "../../src/core/types.js"
import { PreAdmissionError } from "../../src/core/ports.js"
import { MemoryLogger } from "../helpers/memory.js"
import { stableHash } from "../../src/util/ids.js"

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
const trusted: TrustedContextSnapshot = {
  agents: { build: "agent" },
  plugins: { taskfeed: "plugin-v1", flowgraph: "flowgraph-plugin" },
  configHash: "config",
}

function client(input: { hash?: string; sessionDirectory?: string; workflowID?: string } = {}) {
  const calls: string[] = []
  const starts: unknown[] = []
  const responses: unknown[] = []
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
    starts,
    responses,
    async capabilities() {
      return { plugin: { name: "flowgraph", version: "1" }, rpc: { id: "flowgraph", version: 1 } }
    },
    async listWorkflows(_input?: unknown, options?: { location?: { directory?: string } }) {
      const hash = options?.location?.directory === canonical ? "hash" : input.hash ?? "hash"
      return {
        directory: options?.location?.directory ?? worktree,
        workflows: [{ id: input.workflowID ?? "wf", valid: true, hash, errors: [], warnings: [] }],
      }
    },
    async startRun(request: unknown) {
      calls.push("startRun")
      starts.push(request)
      return { runID: "run_1", status: "running", revision: 1 }
    },
    async getRun() {
      return detail
    },
    async getRunStep() {
      return { stepID: "step", result: {} }
    },
    async respondRun(request: unknown) {
      calls.push("respondRun")
      responses.push(request)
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
  configSnapshot?: (directory: string) => Promise<string>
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
      async configSnapshot(directory) {
        return input.configSnapshot ? await input.configSnapshot(directory) : "config"
      },
    },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
}

async function start(instance: FlowgraphExecutor, workflowName = "wf") {
  return await instance.start({
    jobID: "job_1",
    task,
    workspace,
    prompt: "implement",
    idempotencyKey: "idem",
    execution: { type: "workflow", name: workflowName },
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

  it("delegates an unrelated configured workflow name to Flowgraph unchanged", async () => {
    const fake = client({ workflowID: "inventory" })
    const instance = await executor({ client: fake })
    await instance.validate({ name: "inventory", canonicalDirectory: canonical })
    await start(instance, "inventory")
    expect(fake.starts).toEqual([expect.objectContaining({ workflowID: "inventory" })])
  })

  it("classifies worktree workflow discovery failure as confirmed pre-admission", async () => {
    const fake = client()
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(instance, "missing")).rejects.toBeInstanceOf(PreAdmissionError)
    expect(fake.calls).toEqual([])
  })

  it("fails closed before location activation when worktree executable policy differs", async () => {
    const fake = client()
    const instance = await executor({
      client: fake,
      configSnapshot: async (directory) => (directory === canonical ? "config" : "changed"),
    })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(instance)).rejects.toThrow(/executable policy differs.*opencode\.json/u)
    expect(fake.calls).toEqual([])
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
        directory === canonical ? trusted : { ...trusted, plugins: { ...trusted.plugins, flowgraph: "changed" } },
    })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(instance)).rejects.toThrow(/Plugin configuration.*flowgraph/u)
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

  it("maps a provider-exposed content artifact into the external gate contract", async () => {
    const fake = client()
    const content = "Technical plan"
    fake.getRun = async () => ({
      run: { runID: "run_1", workflowID: "wf", status: "blocked", revision: 3, runSessionID: "sess_1", steps: [] },
      currentSteps: [],
      pendingPermissions: [],
      blockers: [{
        type: "human_input",
        message: "Review the plan",
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        artifact: { type: "content" as const, content, contentHash: stableHash(content, 64) },
      }],
    })
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const observation = await instance.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(observation.state).toBe("awaiting_approval")
    expect(observation.gate?.artifact).toMatchObject({ type: "content", content, contentHash: stableHash(content, 64) })
  })

  it("maps Flowgraph review gate identity and blocks a missing content artifact", async () => {
    const fake = client()
    fake.getRun = async () => ({
      run: { runID: "run_1", workflowID: "wf", status: "blocked", revision: 4, runSessionID: "sess_1", steps: [] },
      currentSteps: [],
      pendingPermissions: [],
      blockers: [{
        type: "human_input",
        message: "Review the plan",
        nodeID: "plan-review",
        outcomes: ["approved", "changes_requested"],
        review: { gateID: "fg_exact_gate", type: "content", content: "Plan summary" },
      }],
    })
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const observation = await instance.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(observation.state).toBe("awaiting_approval")
    expect(observation.gate).toMatchObject({
      providerGateID: "fg_exact_gate",
      reviewType: "content",
      artifact: { type: "content", content: "Plan summary" },
    })

    fake.getRun = async () => ({
      run: { runID: "run_1", workflowID: "wf", status: "blocked", revision: 5, runSessionID: "sess_1", steps: [] },
      currentSteps: [],
      pendingPermissions: [],
      blockers: [{
        type: "human_input",
        message: "Review has no predecessor summary",
        nodeID: "plan-review",
        outcomes: ["approved"],
        review: { gateID: "fg_missing_artifact", type: "content" },
      }],
    })
    const missing = await instance.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(missing.state).toBe("awaiting_approval")
    expect(missing.gate).toMatchObject({ providerGateID: "fg_missing_artifact", reviewType: "content" })
    expect(missing.gate?.artifact).toBeUndefined()
  })

  it("forwards the provider gate ID and holds terminal runs with unconfirmed cleanup", async () => {
    const fake = client()
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    await instance.respond({
      jobID: "job_1",
      task,
      runID: "run_1",
      workspaceDirectory: worktree,
      gate: { providerRevision: 7, providerGateID: "fg_gate_7", nodeID: "approve", outcomes: ["approved"] },
      decision: { kind: "approved", feedback: "" },
      requestID: "decision_1",
      attempt: 1,
    })
    expect(fake.responses).toEqual([expect.objectContaining({ gateID: "fg_gate_7", expectedRevision: 7 })])

    fake.getRun = async () => ({
      run: {
        runID: "run_1", workflowID: "wf", status: "cancelled", revision: 8,
        runSessionID: "sess_1", steps: [], cancel: { nativeStopConfirmed: false },
      },
      currentSteps: [{ stepID: "active", sessionID: "sess_1", nodeID: "build", status: "ambiguous" }],
      pendingPermissions: [],
    })
    const inspection = await instance.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(inspection.state).toBe("blocked")
    expect(inspection.error?.code).toBe("run_cleanup_unconfirmed")

    const cancellation = await instance.cancel({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(cancellation.confirmed).toBe(false)
  })

  it("requires provider quiescence before exposing a human gate", async () => {
    const fake = client()
    fake.getRun = async () => ({
      run: { runID: "run_1", workflowID: "wf", status: "blocked", revision: 3, runSessionID: "sess_1", steps: [] },
      currentSteps: [{ stepID: "active", sessionID: "sess_1", nodeID: "parallel-agent" }],
      pendingPermissions: [],
      blockers: [{
        type: "human_input",
        message: "Review",
        nodeID: "review",
        review: { gateID: "fg_gate", type: "commit" },
      }],
    })
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const observation = await instance.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(observation.state).toBe("blocked")
    expect(observation.gate).toBeUndefined()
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
    expect(fake.calls).not.toContain("cancelRun")
  })

  it("recovers an existing job across a Taskfeed upgrade and sends review feedback to its current run", async () => {
    const fake = client()
    const upgraded: TrustedContextSnapshot = {
      ...trusted,
      plugins: { taskfeed: "plugin-v2", flowgraph: "flowgraph-plugin" },
    }
    fake.getRun = async () => ({
      run: { runID: "run_1", workflowID: "wf", status: "blocked", revision: 4, runSessionID: "sess_1", steps: [] },
      currentSteps: [],
      pendingPermissions: [],
      blockers: [{
        type: "human_input",
        message: "Review the changes",
        nodeID: "implementation-review",
        outcomes: ["approved", "changes_requested"],
        review: { gateID: "gate_4", type: "content", content: "Current implementation" },
      }],
    })
    const instance = await executor({ client: fake, snapshot: async () => upgraded })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })

    const oldContext: ExecutionContext = {
      configHash: "config",
      agents: trusted.agents,
      plugins: trusted.plugins,
      workflowHash: "hash",
    }
    expect(instance.captureContext("wf")?.plugins).toEqual({ flowgraph: "flowgraph-plugin" })
    const existingJob = instance.forContext(oldContext, "wf")
    const inspection = await existingJob.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(inspection.state).toBe("awaiting_approval")
    expect(inspection.gate?.providerGateID).toBe("gate_4")

    await existingJob.respond({
      jobID: "job_1",
      task,
      runID: "run_1",
      workspaceDirectory: worktree,
      gate: {
        providerRevision: inspection.gate?.providerRevision,
        providerGateID: inspection.gate?.providerGateID,
        nodeID: inspection.gate?.nodeID,
        outcomes: inspection.gate?.outcomes,
      },
      decision: { kind: "changes_requested", feedback: "Keep the current API and fix the null case." },
      requestID: "review-feedback-1",
      attempt: 1,
    })

    expect(fake.responses).toEqual([expect.objectContaining({
      runID: "run_1",
      gateID: "gate_4",
      expectedRevision: 4,
      outcome: "changes_requested",
      feedback: "Keep the current API and fix the null case.",
    })])
    expect(fake.starts).toEqual([])
    expect(fake.calls).toEqual(["respondRun"])
  })
})
