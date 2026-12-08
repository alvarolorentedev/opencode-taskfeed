import { describe, expect, it } from "vitest"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import type { FlowgraphRunDetail } from "../../src/executors/flowgraph/rpc.js"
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
  const resumeRequests: unknown[] = []
  const detail = {
    run: {
      runID: "run_1",
      workflowID: input.workflowID ?? "wf",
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
    resumeRequests,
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
    async getRun(): Promise<FlowgraphRunDetail> {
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
    async resumeRun(request: unknown) {
      calls.push("resumeRun")
      resumeRequests.push(request)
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
  configSnapshot?: (directory: string, expected?: string) => Promise<string>
  getSession?: () => Promise<{ id: string; location: { directory: string }; time: { idle?: number }; outcome?: "succeeded" | "failed" | "interrupted" } | undefined>
  ensureLocation?: () => Promise<void>
  canonicalObservation?: boolean
}) {
  return new FlowgraphExecutor({
    client: input.client as never,
    ...(input.canonicalObservation ? { canonicalDirectory: canonical } : {}),
    sessions: {
      async ensureLocation() { await input.ensureLocation?.() },
      async getSession() {
        if (input.getSession) return await input.getSession()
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
      async configSnapshot(directory, expected) {
        return input.configSnapshot ? await input.configSnapshot(directory, expected) : expected ?? "config"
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

  it("delegates workflow definition validation and rejects sessions outside the worktree", async () => {
    const hash = client({ hash: "changed" })
    const mismatch = await executor({ client: hash })
    await mismatch.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(mismatch)).resolves.toMatchObject({ runID: "run_1" })
    expect(hash.calls).toContain("startRun")

    const outside = client({ sessionDirectory: "/tmp/outside" })
    const isolation = await executor({ client: outside })
    await isolation.validate({ name: "wf", canonicalDirectory: canonical })
    await expect(start(isolation)).rejects.toThrow(/outside the Taskfeed worktree/)
    expect(outside.calls).toContain("cancelRun")
  })

  it("exposes monotonic provider progress for stall detection", async () => {
    const fake = client()
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const running = await instance.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(running).toMatchObject({ state: "running", progress: "1:0:0" })

    fake.getRun = async () => ({
      run: { runID: "run_1", workflowID: "wf", status: "running", revision: 2, runSessionID: "sess_1", steps: [], usage: { output: 5 } },
      currentSteps: [],
      pendingPermissions: [],
    })
    const advanced = await instance.inspect({ jobID: "job_1", runID: "run_1", workspaceDirectory: worktree })
    expect(advanced).toMatchObject({ state: "running", progress: "2:0:5" })
  })

  it("maps route pauses to non-resumable outcomes and never sends resume", async () => {
    const fake = client()
    const detail: FlowgraphRunDetail = {
      run: {
        runID: "run_1", requestID: "tf:job_1:1", project: { directory: worktree, canonical },
        workflowID: "wf", status: "paused", revision: 9, runSessionID: "sess_1", steps: [
          { stepID: "route", sessionID: "sess_1", status: "completed", outcome: "needs_review" },
        ], pause: { reason: "route", requestedAt: 10 },
      },
      currentSteps: [], pendingPermissions: [], resumable: false,
    }
    fake.getRun = async () => detail
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })

    const observation = await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree })
    expect(observation).toMatchObject({
      state: "blocked",
      resumable: false,
      inactive: true,
      error: { code: "workflow_route", message: expect.stringContaining("needs_review"), action: expect.stringContaining("no continuation") },
    })
    await expect(instance.resume({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree }))
      .rejects.toBeInstanceOf(PreAdmissionError)
    expect(fake.calls).not.toContain("resumeRun")

    for (const patch of [
      { currentSteps: [{ stepID: "active", sessionID: "sess_1" }] },
      { currentSteps: undefined },
      { pendingPermissions: undefined },
      { pendingPermissions: [{ id: "pending" }] },
      { resumable: true },
    ]) {
      fake.getRun = async () => ({ ...detail, ...patch })
      const observed = await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree })
      expect(observed.state).toBe("blocked")
      expect(observed.inactive).toBeUndefined()
      expect(observed.resumable).not.toBe(true)
    }
  })

  it("resumes a user pause and accepts compatible runtime and harmless config upgrades", async () => {
    const fake = client()
    fake.getRun = async () => ({
      run: {
        runID: "run_1", requestID: "tf:job_1:1", project: { directory: worktree, canonical },
        workflowID: "wf", status: "paused", revision: 8, runSessionID: "sess_1", steps: [],
        pause: { reason: "user", requestedAt: 10 },
      },
      currentSteps: [], pendingPermissions: [], resumable: true,
    })
    const upgraded: TrustedContextSnapshot = {
      ...trusted,
      configHash: "config-v2",
      legacyConfigHash: "config",
      plugins: { taskfeed: "taskfeed-v2", flowgraph: "flowgraph-v2" },
      pluginAliases: { taskfeed: ["plugin-v1"], flowgraph: ["flowgraph-plugin"] },
    }
    const instance = await executor({
      client: fake,
      snapshot: async () => upgraded,
      configSnapshot: async (_directory, expected) => expected === "config" ? "config" : "config-v2",
    })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const pinned = instance.forContext({
      agents: trusted.agents, plugins: trusted.plugins, configHash: trusted.configHash, workflowHash: "workflow",
    }, "wf")
    let verifiedAdmission = 0

    await pinned.resume({
      jobID: "job_1", attempt: 1, runID: "run_1", rootSessionID: "sess_1", workspaceDirectory: worktree,
      verifyAdmission: async () => { verifiedAdmission++ },
    })

    expect(verifiedAdmission).toBe(1)
    expect(fake.resumeRequests).toEqual([expect.objectContaining({ runID: "run_1", expectedRevision: 8, confirmRetry: false })])
  })

  it("allows retry only for a verified interrupted checkpoint", async () => {
    const fake = client()
    fake.getRun = async () => ({
      run: {
        runID: "run_1", requestID: "tf:job_1:1", project: { directory: worktree, canonical },
        workflowID: "wf", status: "blocked", revision: 4, runSessionID: "sess_1", steps: [],
      },
      currentSteps: [{ stepID: "step_1", sessionID: "sess_2", nodeID: "build", status: "interrupted" }],
      blockers: [{ type: "node_interrupted", message: "Build session stopped", nodeID: "build" }],
      pendingPermissions: [], resumable: true,
    })
    const instance = await executor({
      client: fake,
      getSession: async () => ({
        id: "sess_2", location: { directory: worktree }, time: { idle: 42 }, outcome: "interrupted",
      }),
    })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const observation = await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree })
    expect(observation).toMatchObject({ state: "blocked", interruptedRevision: 4, resumable: true })

    await instance.resume({
      jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree, interruptedRevision: 4,
    })
    expect(fake.resumeRequests).toEqual([expect.objectContaining({ expectedRevision: 4, confirmRetry: true })])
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

  it("preserves canonical no-change completions and reports workflow timing", async () => {
    const fake = client()
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const completed: FlowgraphRunDetail = {
      run: {
        runID: "run_1", requestID: "tf:job_1:1", project: { directory: worktree, canonical },
        workflowID: "wf", status: "completed", revision: 5, runSessionID: "sess_1",
        steps: [{ stepID: "step_1", sessionID: "sess_1", status: "completed", outcome: "no_change" }],
      },
      currentSteps: [], pendingPermissions: [],
    }
    fake.getRun = async () => completed
    fake.getRunStep = async () => ({ stepID: "step_1", result: { outcome: "no_change", summary: "No changes needed" } })
    expect(await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree }))
      .toMatchObject({ state: "completed", workflowOutcome: "no_change", summary: "No changes needed" })

    fake.getRunStep = async () => ({ stepID: "step_1", result: {} })
    expect(await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree }))
      .toMatchObject({ state: "blocked", error: { code: "flowgraph_unavailable" } })

    fake.getRun = async () => ({
      ...completed,
      run: { ...completed.run, status: "running", steps: [] },
      executionElapsedMs: 120_000,
      executionBudgetMs: 240_000,
    })
    expect(await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree }))
      .toMatchObject({ state: "running", workflowExecution: { elapsedMs: 120_000, budgetMs: 240_000 } })
  })

  it("keeps paused runs blocked while native work may still be active", async () => {
    const fake = client()
    fake.getRun = async () => ({
      run: {
        runID: "run_1", requestID: "tf:job_1:1", project: { directory: worktree, canonical },
        workflowID: "wf", status: "paused", revision: 3, runSessionID: "sess_1", steps: [],
        pause: { reason: "user", requestedAt: 10 },
      },
      currentSteps: [{ stepID: "active", sessionID: "sess_1", status: "running" }],
      pendingPermissions: [], resumable: true,
    })
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    expect(await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree }))
      .toMatchObject({ state: "blocked", error: { code: "run_cleanup_unconfirmed" } })
  })

  it("only retries a quiescent Flowgraph recovery checkpoint with confirmation", async () => {
    const fake = client()
    const checkpoint: FlowgraphRunDetail = {
      run: {
        runID: "run_1", requestID: "tf:job_1:1", project: { directory: worktree, canonical },
        workflowID: "wf", status: "blocked", revision: 4, runSessionID: "sess_1", steps: [],
      },
      currentSteps: [],
      blockers: [{ type: "recovery", message: "A previous node needs confirmation", nodeID: "build" }],
      pendingPermissions: [], resumable: true, recoveryRequiresConfirmation: true,
    }
    fake.getRun = async () => checkpoint
    const instance = await executor({ client: fake })
    await instance.validate({ name: "wf", canonicalDirectory: canonical })
    const observation = await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree })
    expect(observation).toMatchObject({
      state: "blocked", resumable: true, inactive: true, interruptedRevision: 4, error: { code: "recovery" },
    })

    let verifiedAdmission = 0
    await instance.resume({
      jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree, interruptedRevision: 4,
      verifyAdmission: async () => { verifiedAdmission++ },
    })
    expect(verifiedAdmission).toBe(1)
    expect(fake.resumeRequests).toEqual([expect.objectContaining({ expectedRevision: 4, confirmRetry: true })])

    fake.getRun = async () => ({ ...checkpoint, currentSteps: [{ stepID: "active", sessionID: "sess_1", status: "running" }] })
    const active = await instance.inspect({ jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree })
    expect(active).toMatchObject({ state: "blocked", error: { code: "recovery" } })
    expect(active.inactive).toBeUndefined()
    await expect(instance.resume({
      jobID: "job_1", attempt: 1, runID: "run_1", workspaceDirectory: worktree, interruptedRevision: 4,
    })).rejects.toBeInstanceOf(PreAdmissionError)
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

  it("observes a running job after policy drift and holds ownership during the run", async () => {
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
    expect(observation.state).toBe("running")
    expect(fake.calls).not.toContain("cancelRun")
  })

  it.each([137, 140])("reconciles completed historical Flowgraph execution for issue #%s without opening the worktree", async (issue) => {
    const fake = client()
    const jobID = `job_${issue}`
    const run = {
      runID: "run_1", workflowID: "wf", status: "completed", revision: 6,
      requestID: `tf:${jobID}:1`, project: { directory: worktree, canonical },
      runSessionID: "evicted-root", steps: [{ sessionID: "evicted-step", stepID: "step" }],
    }
    fake.getRun = async () => ({ run, currentSteps: [], pendingPermissions: [] })
    const instance = (await executor({
      client: fake,
      canonicalObservation: true,
      configSnapshot: async () => { throw new Error("worktree must stay closed") },
      ensureLocation: async () => { throw new Error("worktree must stay closed") },
      getSession: async () => { throw new Error("historical sessions were evicted") },
    })).forContext({ ...trusted, plugins: { taskfeed: "0.7.0", flowgraph: "old" } }, "wf")
    expect(await instance.inspect({ jobID, runID: run.runID, attempt: 1, workspaceDirectory: worktree }))
      .toMatchObject({ state: "completed", runRevision: 6 })
    expect(await instance.inspect({ jobID: "different_job", runID: run.runID, attempt: 1, workspaceDirectory: worktree }))
      .toMatchObject({ state: "blocked", error: { code: "workspace_isolation_failed" } })
    expect(fake.calls).toEqual([])
  })

  it("cancels the owned run through the canonical RPC after configuration changed", async () => {
    const fake = client()
    const run = {
      runID: "run_1", workflowID: "wf", status: "running", revision: 1,
      requestID: "tf:job_1:1", project: { directory: worktree, canonical },
      runSessionID: "evicted-root", steps: [],
    }
    fake.getRun = async () => ({ run, pendingPermissions: [], currentSteps: [], })
    fake.cancelRun = async () => {
      Object.assign(run, { status: "cancelled", cancel: { nativeStopConfirmed: true } })
      return { run }
    }
    const instance = await executor({
      client: fake,
      canonicalObservation: true,
      ensureLocation: async () => { throw new Error("worktree must stay closed") },
      getSession: async () => undefined,
    })
    expect(await instance.cancel({ jobID: "different_job", runID: run.runID, workspaceDirectory: worktree }))
      .toEqual({ confirmed: false })
    expect(await instance.cancel({ jobID: "job_1", runID: run.runID, workspaceDirectory: worktree }))
      .toEqual({ confirmed: true })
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
