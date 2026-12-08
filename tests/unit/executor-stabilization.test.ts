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
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const recovered = await executor.recover({ jobID, workspace, attempt: 1, requestID: "msg_exact_request" })
    expect(recovered).toMatchObject({ kind: "unknown" })
  })

  it("recovers the exact request and binds its prompt message", async () => {
    const bridge = nativeBridge([{
      id: "msg_exact_request",
      type: "user",
      metadata: { taskfeed: { jobID, attempt: 1, kind: "primary" } },
    }])
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const recovered = await executor.recover({ jobID, workspace, attempt: 1, requestID: "msg_exact_request" })
    expect(recovered).toEqual({
      kind: "found",
      handle: { sessionID: "session_1", promptMessageID: "msg_exact_request" },
    })
  })
})

function flowgraph(detail: FlowgraphRunDetail) {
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
  }
  return new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
    trust: {
      async snapshot() {
        return { agents: { build: "agent" }, plugins: { flowgraph: "plugin" }, configHash: "config" }
      },
      async configSnapshot() { return "config" },
    },
    logger: new MemoryLogger(),
    verificationTimeoutMs: 50,
  })
}

function routePause(currentSteps: FlowgraphRunDetail["currentSteps"]): FlowgraphRunDetail {
  return {
    run: {
      runID: "run_1",
      requestID: `tf:${jobID}:1`,
      project: { directory: workspace.directory, canonical },
      workflowID: "development",
      status: "paused",
      revision: 3,
      pause: { reason: "route", requestedAt: 1 },
      steps: [{ stepID: "route", sessionID: "session_1", status: "completed", outcome: "needs_review" }],
    },
    currentSteps,
    pendingPermissions: [],
  }
}

describe("Flowgraph route pauses", () => {
  it("ends a quiescent route pause as a terminal outcome instead of retaining capacity", async () => {
    const executor = flowgraph(routePause([]))
    await executor.validate({ name: "development", canonicalDirectory: canonical })
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({
      state: "cancelled",
      error: { code: "workflow_route" },
      summary: expect.stringContaining("no continuation"),
    })
  })

  it("keeps native cleanup unconfirmed while a route pause still has active steps", async () => {
    const executor = flowgraph(routePause([{ stepID: "active", sessionID: "session_1", status: "running" }]))
    await executor.validate({ name: "development", canonicalDirectory: canonical })
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({ state: "blocked", error: { code: "run_cleanup_unconfirmed" } })
  })
})
