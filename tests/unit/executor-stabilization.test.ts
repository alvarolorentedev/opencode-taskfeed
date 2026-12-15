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
      handle: { sessionID: "session_1", nativeID: "session_1", promptMessageID: "msg_exact_request" },
    })
  })

  it("keeps conflict execution distinct in native prompt metadata and recovery", async () => {
    const prompts: string[] = []
    const bridge = {
      ...nativeBridge([]),
      async createSession() { return { id: "session_1", location: { directory: workspace.directory }, time: {} } },
      async prompt(input: { kind: string; requestID: string }) { prompts.push(input.kind); return { messageID: input.requestID, recovered: false } },
    } as unknown as NativeBridge
    const executor = new NativeExecutor(bridge)
    await executor.start({ jobID, task: { number: 1, title: "Conflict" }, workspace,
      execution: { type: "agent", name: "build" }, prompt: "Integrate the target branch", attempt: 1,
      requestID: "conflict-request", kind: "conflict" })
    expect(prompts).toEqual(["conflict"])

    const recoveredBridge = nativeBridge([{
      id: "conflict-request", type: "user", metadata: { taskfeed: { jobID, attempt: 1, kind: "conflict" } },
    }])
    expect(await new NativeExecutor(recoveredBridge).recover({ jobID, workspace, attempt: 1,
      requestID: "conflict-request", objective: "conflict" })).toMatchObject({ kind: "found" })
    expect(await new NativeExecutor(recoveredBridge).recover({ jobID, workspace, attempt: 1,
      requestID: "conflict-request" })).toMatchObject({ kind: "unknown" })
  })
})

function flowgraph(detail: FlowgraphRunDetail, result?: { outcome?: string; summary?: string; feedback?: string }) {
  const client = {
    async getRun() { return detail },
    async getRunStep(input: { stepID: string }) {
      return { stepID: input.stepID, ...(result === undefined ? {} : { result }) }
    },
  }
  return new FlowgraphExecutor({
    client: client as never,
    canonicalDirectory: canonical,
    sessions: { async ensureLocation() {}, async getSession() { return undefined } },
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
    })
  })

  it("uses the configured retry path for a retryable route outcome", async () => {
    const summary = "The provider temporarily rejected the tool request"
    const executor = flowgraph(routePause([]), { outcome: "retryable", summary })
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
    })
  })

  it("reserves cancelled for a provider-confirmed cancellation", async () => {
    const detail = routePause([])
    detail.run.status = "cancelled"
    detail.run.pause = null
    ;(detail.run as typeof detail.run & { cancel: { nativeStopConfirmed: boolean } }).cancel = { nativeStopConfirmed: true }
    const executor = flowgraph(detail, { outcome: "cancelled", summary: "Cancelled by the provider" })
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({
      state: "cancelled",
      summary: "Cancelled by the provider",
    })
  })

  it("keeps native cleanup unconfirmed while a route pause still has active steps", async () => {
    const executor = flowgraph(routePause([{ stepID: "active", sessionID: "session_1", status: "running" }]))
    const observation = await executor.inspect({
      jobID,
      attempt: 1,
      runID: "run_1",
      workspaceDirectory: workspace.directory,
    })
    expect(observation).toMatchObject({ state: "blocked", error: { code: "run_cleanup_unconfirmed" } })
  })
})
