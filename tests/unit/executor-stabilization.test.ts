import { describe, expect, it } from "vitest"
import { NativeExecutor } from "../../src/executors/native/executor.js"
import type { NativeBridge, NativeMessage } from "../../src/executors/native/bridge.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import type { FlowgraphRunDetail } from "../../src/executors/flowgraph/rpc.js"
import type { Workspace } from "../../src/core/types.js"
import { MemoryLogger } from "../helpers/memory.js"

const jobID = "job_1"
const workspace: Workspace = {
  directory: "/tmp/taskfeed-worktree",
  branch: "taskfeed/issue-1",
  baseSHA: "a".repeat(40),
  strategy: "git",
  createdAt: 1,
}
const canonical = "/tmp/canonical"

function nativeBridge(messages: readonly NativeMessage[]): NativeBridge {
  return {
    async findJobSessions() {
      return [{
        id: "session_1",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { managed: true, jobID, attempt: 1 } },
      }]
    },
    async messages() { return messages },
  } as unknown as NativeBridge
}

describe("native recovery identity", () => {
  it("requires the exact admitted request, not a later prompt for the same job and attempt", async () => {
    const bridge = nativeBridge([{
      id: "msg_different_request",
      type: "user",
      metadata: { taskfeed: { jobID, attempt: 1, kind: "primary" } },
    }])
    const executor = new NativeExecutor(bridge)
    const recovered = await executor.recover({ jobID, workspace, attempt: 1, requestID: "msg_exact_request" })
    expect(recovered).toMatchObject({ kind: "unknown" })
  })

  it("recovers the exact request and binds its prompt message", async () => {
    const bridge = nativeBridge([{
      id: "msg_exact_request",
      type: "user",
      metadata: { taskfeed: { jobID, attempt: 1, kind: "primary" } },
    }])
    const executor = new NativeExecutor(bridge)
    const recovered = await executor.recover({ jobID, workspace, attempt: 1, requestID: "msg_exact_request" })
    expect(recovered).toEqual({
      kind: "found",
      handle: { sessionID: "session_1", promptMessageID: "msg_exact_request" },
    })
  })
})

describe("execution policy at a new admission", () => {
  const prior = {
    agents: { build: "agent" },
    plugins: { flowgraph: "plugin" },
    configHash: "config",
    workflowHash: "workflow",
  }
  const maintainerUpdate = {
    agents: { build: "updated agent" },
    plugins: { flowgraph: "updated plugin" },
    configHash: "updated config",
    workflowHash: "updated workflow",
  }

  function executors(worktree = maintainerUpdate, project = maintainerUpdate) {
    const at = (directory: string) => directory === workspace.directory ? worktree : project
    const trust = {
      async snapshot(directory: string) {
        const { workflowHash: _, ...policy } = at(directory)
        return policy
      },
    }
    const bridge = {
      async waitForAgent() { return { id: "build", mode: "primary", hidden: false } },
    } as unknown as NativeBridge
    const client = {
      async capabilities() {
        return { plugin: { name: "flowgraph", version: "1.3.2" }, rpc: { id: "flowgraph", version: 1 } }
      },
      async listWorkflows(_: unknown, options: { location: { directory: string } }) {
        const { directory } = options.location
        return { directory, workflows: [{ id: "development", valid: true, hash: at(directory).workflowHash }] }
      },
    }
    return {
      native: new NativeExecutor(bridge, trust, canonical),
      flowgraph: new FlowgraphExecutor({
        client: client as never,
        canonicalDirectory: canonical,
        sessions: { async ensureLocation() {}, async getSession() { return undefined } },
        trust,
        logger: new MemoryLogger(),
      }),
    }
  }

  const nativeInput = { name: "build", directory: workspace.directory, expected: prior }
  const flowgraphInput = { name: "development", directory: workspace.directory, expected: prior }

  it("uses the fetched worktree for initial admission and preserves an unchanged pin", async () => {
    const { flowgraph } = executors(prior, maintainerUpdate)
    const { expected: _, ...initial } = flowgraphInput
    await expect(flowgraph.validate(initial)).resolves.toEqual(prior)
    await expect(flowgraph.validate(flowgraphInput)).resolves.toEqual(prior)
  })

  it("accepts a canonical update to Flowgraph workflow and OpenCode policy", async () => {
    await expect(executors().flowgraph.validate(flowgraphInput)).resolves.toEqual(maintainerUpdate)
  })

  it("accepts a canonical update to native agent and plugin policy", async () => {
    const { workflowHash: _, ...updatedPolicy } = maintainerUpdate
    await expect(executors().native.validate(nativeInput)).resolves.toEqual(updatedPolicy)
  })

  it.each([
    { workflowHash: "task-authored workflow" },
    { agents: { build: "task-authored agent" } },
    { plugins: { flowgraph: "task-authored plugin" } },
    { configHash: "task-authored config" },
  ])("rejects worktree-only changes even alongside a canonical update (%o)", async (override) => {
    const { native, flowgraph } = executors({ ...maintainerUpdate, ...override })
    await expect(flowgraph.validate(flowgraphInput)).rejects.toThrow(/differs from both/u)
    if (!("workflowHash" in override)) await expect(native.validate(nativeInput)).rejects.toThrow(/differs from both/u)
  })
})

function flowgraph(detail: FlowgraphRunDetail, result?: { outcome?: string; summary?: string; feedback?: string }) {
  const client = {
    async capabilities() {
      return { plugin: { name: "flowgraph", version: "1.3.2" }, rpc: { id: "flowgraph", version: 1 } }
    },
    async listWorkflows() {
      return {
        directory: canonical,
        workflows: [{ id: "development", valid: true, hash: "workflow", errors: [], warnings: [] }],
      }
    },
    async getRun() { return detail },
    async getRunStep(input: { stepID: string }) {
      return { stepID: input.stepID, ...(result === undefined ? {} : { result }) }
    },
  }
  return new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
    trust: {
      async snapshot() {
        return { agents: { build: "agent" }, plugins: { flowgraph: "plugin" }, configHash: "config" }
      },
    },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
}

function routePause(
  currentSteps: FlowgraphRunDetail["currentSteps"],
  outcome = "blocked",
): FlowgraphRunDetail {
  return {
    run: {
      runID: "run_1",
      requestID: `tf:${jobID}:1`,
      project: { directory: workspace.directory, canonical },
      workflowID: "development",
      status: "paused",
      revision: 3,
      pause: { reason: "route", requestedAt: 1 },
      steps: [{ stepID: "route", nodeID: "implementer", sessionID: "session_1", status: "completed", outcome }],
    },
    currentSteps,
    pendingPermissions: [],
  }
}

describe("Flowgraph route pauses", () => {
  it("reports an agent blocker as inactive instead of cancelling the job", async () => {
    const summary = "Blocked: this session has no shell or file-write tools"
    const executor = flowgraph(routePause([]), { outcome: "blocked", summary })
    await executor.validate({ name: "development", directory: workspace.directory })
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({
      state: "blocked",
      inactive: true,
      summary,
      error: { code: "workflow_blocked", message: summary },
      executionOutcome: {
        status: "paused",
        node: "implementer",
        outcome: "blocked",
        reason: summary,
      },
    })
  })

  it("uses the configured retry path for a retryable route outcome", async () => {
    const summary = "The provider temporarily rejected the tool request"
    const executor = flowgraph(routePause([]), { outcome: "retryable", summary })
    await executor.validate({ name: "development", directory: workspace.directory })
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({
      state: "failed",
      summary,
      error: { code: "workflow_retryable", message: summary },
      executionOutcome: { outcome: "retryable", reason: summary },
    })
  })

  it("reserves cancelled for a provider-confirmed cancellation", async () => {
    const detail = routePause([])
    detail.run.status = "cancelled"
    detail.run.pause = null
    ;(detail.run as typeof detail.run & { cancel: { nativeStopConfirmed: boolean } }).cancel = { nativeStopConfirmed: true }
    const executor = flowgraph(detail, { outcome: "cancelled", summary: "Cancelled by the provider" })
    await executor.validate({ name: "development", directory: workspace.directory })
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({
      state: "cancelled",
      summary: "Cancelled by the provider",
      executionOutcome: { status: "cancelled", outcome: "cancelled" },
    })
  })

  it("keeps native cleanup unconfirmed while a route pause still has active steps", async () => {
    const executor = flowgraph(routePause([{ stepID: "active", sessionID: "session_1", status: "running" }]))
    await executor.validate({ name: "development", directory: workspace.directory })
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({ state: "blocked", error: { code: "run_cleanup_unconfirmed" } })
  })
})
