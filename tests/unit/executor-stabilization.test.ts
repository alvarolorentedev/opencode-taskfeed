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

describe("execution policy baseline", () => {
  it("validates the native agent at the assigned worktree", async () => {
    const directories: string[] = []
    const bridge = {
      async waitForAgent(_name: string, directory: string) {
        directories.push(directory)
        return { id: "build", name: "build", mode: "primary", hidden: false }
      },
    } as unknown as NativeBridge
    const executor = new NativeExecutor(bridge, new MemoryLogger(), {
      async snapshot() {
        return { agents: { build: "agent" }, plugins: {}, configHash: "config" }
      },
    })
    await expect(executor.validate({ name: "build", directory: workspace.directory })).resolves.toEqual({
      agents: { build: "agent" },
      plugins: {},
      configHash: "config",
    })
    expect(directories).toEqual([workspace.directory])
  })

  it("fails closed when worktree executable policy changed since admission", async () => {
    const bridge = {
      async waitForAgent() {
        return { id: "build", name: "build", mode: "primary", hidden: false }
      },
    } as unknown as NativeBridge
    const executor = new NativeExecutor(bridge, new MemoryLogger(), {
      async snapshot() {
        return { agents: { build: "agent" }, plugins: {}, configHash: "changed" }
      },
    })
    await expect(executor.validate({
      name: "build",
      directory: workspace.directory,
      expected: { agents: { build: "agent" }, plugins: {}, configHash: "config" },
    })).rejects.toThrow(/changed since admission/u)
  })

  it("keeps the pinned context when only OpenCode-owned agent definitions change", async () => {
    const bridge = {
      async waitForAgent() {
        return { id: "build", name: "build", mode: "primary", hidden: false }
      },
    } as unknown as NativeBridge
    const executor = new NativeExecutor(bridge, new MemoryLogger(), {
      async snapshot() {
        return { agents: { build: "updated" }, plugins: {}, configHash: "config" }
      },
    })
    const expected = { agents: { build: "agent" }, plugins: {}, configHash: "config" }
    await expect(executor.validate({ name: "build", directory: workspace.directory, expected })).resolves.toEqual(expected)
  })

  it("fails closed when a Flowgraph workflow changed since admission", async () => {
    const executor = flowgraph(routePause([]))
    await expect(executor.validate({
      name: "development",
      directory: workspace.directory,
      expected: { agents: { build: "agent" }, plugins: { flowgraph: "plugin" }, configHash: "config", workflowHash: "other" },
    })).rejects.toThrow(/workflow definition/u)
  })
})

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

describe("pinned context recovery", () => {
  const pinned = {
    agents: { build: "agent" },
    plugins: { flowgraph: "old", other: "p" },
    configHash: "config",
    workflowHash: "workflow",
  }

  function recoveringFlowgraph(options: {
    worktreePlugins: Record<string, string>
    canonicalPlugins: Record<string, string>
    workflowHash?: string
    canonicalDirectory?: string | undefined
  }) {
    const client = {
      async capabilities() {
        return { plugin: { name: "flowgraph", version: "1.3.2" }, rpc: { id: "flowgraph", version: 1 } }
      },
      async listWorkflows() {
        return {
          directory: workspace.directory,
          workflows: [{ id: "development", valid: true, hash: options.workflowHash ?? "workflow", errors: [], warnings: [] }],
        }
      },
    }
    return new FlowgraphExecutor({
      client: client as never,
      canonicalDirectory: options.canonicalDirectory,
      sessions: { async ensureLocation() {}, async getSession() { return undefined } },
      trust: {
        async snapshot(directory: string) {
          const plugins = directory === workspace.directory ? options.worktreePlugins : options.canonicalPlugins
          return { agents: { build: "agent" }, plugins, configHash: "config" }
        },
      },
      logger: new MemoryLogger(),
      verificationTimeoutMs: 50,
    })
  }

  function recoveringNative(options: {
    worktreePlugins: Record<string, string>
    canonicalPlugins: Record<string, string>
    canonicalDirectory?: string | undefined
  }) {
    const bridge = {
      async waitForAgent() {
        return { id: "build", name: "build", mode: "primary", hidden: false }
      },
    } as unknown as NativeBridge
    return new NativeExecutor(
      bridge,
      new MemoryLogger(),
      {
        async snapshot(directory: string) {
          const plugins = directory === workspace.directory ? options.worktreePlugins : options.canonicalPlugins
          return { agents: { build: "agent" }, plugins, configHash: "config" }
        },
      },
      options.canonicalDirectory,
    )
  }

  it("adopts a developer-side plugin update when the worktree matches canonical", async () => {
    const plugins = { flowgraph: "new", other: "p" }
    const executor = recoveringFlowgraph({ worktreePlugins: plugins, canonicalPlugins: plugins, canonicalDirectory: canonical })
    await expect(executor.validate({ name: "development", directory: workspace.directory, expected: pinned }))
      .resolves.toEqual({ agents: { build: "agent" }, plugins, configHash: "config", workflowHash: "workflow" })
  })

  it("stays fail-closed when the worktree policy differs from canonical", async () => {
    const executor = recoveringFlowgraph({
      worktreePlugins: { flowgraph: "new", other: "p" },
      canonicalPlugins: { flowgraph: "old", other: "p" },
      canonicalDirectory: canonical,
    })
    await expect(executor.validate({ name: "development", directory: workspace.directory, expected: pinned }))
      .rejects.toThrow(/changed since admission/u)
  })

  it("stays fail-closed on workflow drift even when the environment matches", async () => {
    const plugins = { flowgraph: "new", other: "p" }
    const executor = recoveringFlowgraph({ worktreePlugins: plugins, canonicalPlugins: plugins, workflowHash: "changed", canonicalDirectory: canonical })
    await expect(executor.validate({ name: "development", directory: workspace.directory, expected: pinned }))
      .rejects.toThrow(/workflow definition/u)
  })

  it("stays fail-closed without a canonical checkout to compare against", async () => {
    const plugins = { flowgraph: "new", other: "p" }
    const executor = recoveringFlowgraph({ worktreePlugins: plugins, canonicalPlugins: plugins, canonicalDirectory: undefined })
    await expect(executor.validate({ name: "development", directory: workspace.directory, expected: pinned }))
      .rejects.toThrow(/changed since admission/u)
  })

  it("adopts developer-side drift for native execution when the worktree matches canonical", async () => {
    const plugins = { build: "new" }
    const executor = recoveringNative({ worktreePlugins: plugins, canonicalPlugins: plugins, canonicalDirectory: canonical })
    await expect(executor.validate({ name: "build", directory: workspace.directory, expected: { ...pinned, plugins: { build: "old" } } }))
      .resolves.toEqual({ agents: { build: "agent" }, plugins, configHash: "config" })
  })

  it("stays fail-closed for native execution when the worktree differs from canonical", async () => {
    const executor = recoveringNative({
      worktreePlugins: { build: "new" },
      canonicalPlugins: { build: "old" },
      canonicalDirectory: canonical,
    })
    await expect(executor.validate({ name: "build", directory: workspace.directory, expected: { ...pinned, plugins: { build: "old" } } }))
      .rejects.toThrow(/changed since admission/u)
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
