import { describe, expect, it } from "vitest"
import type {
  NativeAgentInfo,
  NativeBridge,
  NativeMessage,
  NativeSession,
  PendingPermission,
  TrustedContextSnapshot,
} from "../../src/executors/native/bridge.js"
import { OpenCodeNativeBridge } from "../../src/executors/native/bridge.js"
import { NativeExecutor } from "../../src/executors/native/executor.js"
import { PreAdmissionError } from "../../src/core/ports.js"
import type { ExecutionContext, IssueTask, Workspace } from "../../src/core/types.js"
import { MemoryLogger } from "../helpers/memory.js"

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
  directory: "/tmp/worktree",
  branch: "taskfeed/issue-1",
  baseSHA: "base",
  strategy: "git",
  createdAt: 1,
}

class FakeBridge implements NativeBridge {
  sessions: NativeSession[] = []
  messagesBySession = new Map<string, NativeMessage[]>()
  prompts: Array<{ sessionID: string; requestID: string; kind: string }> = []
  ensured: string[] = []
  validated: Array<{ name: string; directory?: string }> = []
  worktreeAgentError?: Error
  createSessionError?: Error
  getSessionError?: Error
  private admitted = new Map<string, string>()

  async validateAgent(name: string, directory?: string): Promise<NativeAgentInfo> {
    this.validated.push({ name, ...(directory === undefined ? {} : { directory }) })
    if (directory !== undefined && this.worktreeAgentError) throw this.worktreeAgentError
    return { id: name, name, mode: "primary", hidden: false }
  }
  async waitForAgent(name: string, directory: string): Promise<NativeAgentInfo> {
    return await this.validateAgent(name, directory)
  }
  async createSession(): Promise<NativeSession> {
    if (this.createSessionError) throw this.createSessionError
    const session: NativeSession = {
      id: "sess_1",
      location: { directory: workspace.directory },
      time: {},
      metadata: { taskfeed: { jobID: "job1", attempt: 1, managed: true } },
    }
    this.sessions.push(session)
    return session
  }
  async ensureLocation(directory: string): Promise<void> {
    this.ensured.push(directory)
  }
  async executionConfig(): Promise<string> {
    return "config"
  }
  async trustedContext(): Promise<TrustedContextSnapshot> {
    return { agents: {}, plugins: {}, configHash: "config" }
  }
  async prompt(input: {
    sessionID: string
    text: string
    jobID: string
    attempt: number
    kind: string
    requestID: string
  }): Promise<{ messageID: string; recovered: boolean }> {
    this.prompts.push({ sessionID: input.sessionID, requestID: input.requestID, kind: input.kind })
    const existing = this.admitted.get(input.requestID)
    if (existing) return { messageID: existing, recovered: true }
    this.admitted.set(input.requestID, input.requestID)
    return { messageID: input.requestID, recovered: false }
  }
  async getSession(sessionID: string): Promise<NativeSession | undefined> {
    if (this.getSessionError) throw this.getSessionError
    return this.sessions.find((session) => session.id === sessionID)
  }
  async messages(sessionID: string): Promise<readonly NativeMessage[]> {
    return this.messagesBySession.get(sessionID) ?? []
  }
  async permissions(): Promise<readonly PendingPermission[]> {
    return []
  }
  async interrupt(): Promise<boolean> {
    return true
  }
  async findJobSessions(): Promise<readonly NativeSession[]> {
    return this.sessions
  }
  recordIdle(): void {}
  idleBackground(): readonly string[] | undefined {
    return undefined
  }
}

describe("native executor idempotency", () => {
  it("passes the deterministic prompt ID to the bridge", async () => {
    const bridge = new FakeBridge()
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const session = await executor.start({
      jobID: "job1",
      task,
      workspace,
      prompt: "do it",
      idempotencyKey: "idem",
      execution: { type: "agent", name: "build" },
      attempt: 1,
    })
    const admitted = await executor.submit({
      jobID: "job1",
      task,
      workspace,
      sessionID: session.sessionID,
      prompt: "do it",
      requestID: "tf-request",
      attempt: 1,
    })
    expect(admitted.promptMessageID).toBe("tf-request")
    expect(bridge.prompts[0]?.requestID).toBe("tf-request")
  })

  it("recovers only a session belonging to the exact job and attempt", async () => {
    const bridge = new FakeBridge()
    bridge.sessions = [
      {
        id: "sess_1",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { jobID: "job1", attempt: 1, managed: true } },
      },
      {
        id: "sess_2",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { jobID: "job1", attempt: 2, managed: true } },
      },
    ]
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const recovered = await executor.recover({ jobID: "job1", workspace, attempt: 2 })
    expect(recovered?.sessionID).toBe("sess_2")
    await expect(
      new NativeExecutor(bridge, new MemoryLogger()).recover({ jobID: "job1", workspace, attempt: 3 }),
    ).resolves.toBeUndefined()
  })

  it("refuses multiple candidate sessions and never adopts an arbitrary session", async () => {
    const bridge = new FakeBridge()
    bridge.sessions = [
      {
        id: "sess_1",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { jobID: "job1", attempt: 1, managed: true } },
      },
      {
        id: "sess_2",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { jobID: "job1", attempt: 1, managed: true } },
      },
    ]
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    await expect(executor.recover({ jobID: "job1", workspace, attempt: 1 })).rejects.toThrow(/multiple/)
    bridge.sessions = [
      {
        id: "sess_3",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { jobID: "other-job", attempt: 1, managed: true } },
      },
    ]
    await expect(executor.recover({ jobID: "job1", workspace, attempt: 1 })).resolves.toBeUndefined()
  })

  it("confirms an orphaned native session and ignores sessions for other attempts", async () => {
    const bridge = new FakeBridge()
    bridge.sessions = [
      {
        id: "sess_other_attempt",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { jobID: "job1", attempt: 2, managed: true } },
      },
    ]
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const evidence = await executor.inspectOrphan({
      jobID: "job1",
      sessionID: "sess_deleted",
      workspace,
      attempt: 1,
    })
    expect(evidence).toEqual({ missingSessionID: "sess_deleted", inspectedSessionIDs: [] })
  })

  it("refuses orphan recovery when another session for the exact job and attempt may be active", async () => {
    const bridge = new FakeBridge()
    bridge.sessions = [
      {
        id: "sess_active",
        location: { directory: workspace.directory },
        time: {},
        metadata: { taskfeed: { jobID: "job1", attempt: 1, managed: true } },
      },
    ]
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    await expect(
      executor.inspectOrphan({ jobID: "job1", sessionID: "sess_deleted", workspace, attempt: 1 }),
    ).rejects.toThrow(/discoverable execution may be active/u)
  })

  it("allows orphan recovery when another exact-attempt session is verifiably inactive", async () => {
    const bridge = new FakeBridge()
    bridge.sessions = [
      {
        id: "sess_finished",
        location: { directory: workspace.directory },
        time: { idle: 1 },
        outcome: "succeeded",
        metadata: { taskfeed: { jobID: "job1", attempt: 1, managed: true } },
      },
    ]
    bridge.messagesBySession.set("sess_finished", [
      { id: "tf-primary", type: "user", metadata: { taskfeed: { jobID: "job1", attempt: 1, kind: "primary" } } },
      { id: "assistant", type: "assistant", content: [{ type: "text", text: "done" }] },
    ])
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const evidence = await executor.inspectOrphan({
      jobID: "job1",
      sessionID: "sess_deleted",
      workspace,
      attempt: 1,
    })
    expect(evidence.inspectedSessionIDs).toEqual(["sess_finished"])
  })

  it("refuses orphan recovery when the referenced session still exists", async () => {
    const bridge = new FakeBridge()
    bridge.sessions = [
      {
        id: "sess_1",
        location: { directory: workspace.directory },
        time: { idle: 1 },
        metadata: { taskfeed: { jobID: "job1", attempt: 1, managed: true } },
      },
    ]
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    await expect(
      executor.inspectOrphan({ jobID: "job1", sessionID: "sess_1", workspace, attempt: 1 }),
    ).rejects.toThrow(/still exists/u)
  })

  it("keeps a provider failure distinct from a confirmed missing session", async () => {
    const bridge = new FakeBridge()
    bridge.getSessionError = new Error("connect ECONNREFUSED 127.0.0.1")
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    await expect(
      executor.inspectOrphan({ jobID: "job1", sessionID: "sess_deleted", workspace, attempt: 1 }),
    ).rejects.toThrow(/ECONNREFUSED/u)
    bridge.getSessionError = undefined
    await expect(
      executor.inspectOrphan({ jobID: "job1", sessionID: "sess_deleted", workspace, attempt: 1 }),
    ).resolves.toEqual({ missingSessionID: "sess_deleted", inspectedSessionIDs: [] })
  })

  it("recovers an admitted prompt without resubmitting it", async () => {
    const bridge = new FakeBridge()
    const session = await bridge.createSession()
    bridge.messagesBySession.set(session.id, [
      {
        id: "tf-primary",
        type: "user",
        metadata: { taskfeed: { jobID: "job1", attempt: 1, kind: "primary" } },
      },
    ])
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const recovered = await executor.recover({
      jobID: "job1",
      workspace,
      attempt: 1,
    })
    expect(recovered?.promptMessageID).toBe("tf-primary")
  })

  it("does not treat the previous turn's success as completion of a newly submitted prompt", async () => {
    const bridge = new FakeBridge()
    const session = await bridge.createSession()
    bridge.sessions[0] = { ...session, outcome: "succeeded", time: { idle: 1 } }
    bridge.messagesBySession.set(session.id, [
      { id: "old-assistant", type: "assistant", content: [{ type: "text", text: "old done" }] },
      { id: "msg-new", type: "user", metadata: { taskfeed: { jobID: "job1", attempt: 1, kind: "rework" } } },
    ])
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const observation = await executor.inspect({ jobID: "job1", sessionID: session.id, promptMessageID: "msg-new" })
    expect(observation.state).toBe("running")
    expect(observation.progress).toBe("2:0:0")
  })

  it("derives provider progress from messages and token usage, not from repeated inspection", async () => {
    const bridge = new FakeBridge()
    const session = await bridge.createSession()
    bridge.sessions[0] = { ...session, time: {}, tokens: { input: 10, output: 5 } }
    bridge.messagesBySession.set(session.id, [
      { id: "msg-1", type: "user", metadata: { taskfeed: { jobID: "job1", attempt: 1, kind: "primary" } } },
    ])
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const first = await executor.inspect({ jobID: "job1", sessionID: session.id, promptMessageID: "msg-1" })
    const second = await executor.inspect({ jobID: "job1", sessionID: session.id, promptMessageID: "msg-1" })
    expect(first.progress).toBe("1:10:5")
    expect(second.progress).toBe(first.progress)
    bridge.messagesBySession.set(session.id, [
      ...(bridge.messagesBySession.get(session.id) ?? []),
      { id: "msg-2", type: "assistant", content: [{ type: "text", text: "working" }] },
    ])
    const advanced = await executor.inspect({ jobID: "job1", sessionID: session.id, promptMessageID: "msg-1" })
    expect(advanced.progress).toBe("2:10:5")
  })

  it("refuses native admission when worktree executable policy differs from canonical", async () => {
    const bridge = new FakeBridge()
    const executor = new NativeExecutor(bridge, new MemoryLogger(), {
      snapshot: async () => ({ agents: { build: "agent" }, plugins: { taskfeed: "plugin" }, configHash: "canonical" }),
      configSnapshot: async () => "changed",
    })
    await executor.validate({ name: "build", canonicalDirectory: "/tmp/canonical" })
    await expect(
      executor.start({
        jobID: "job1",
        task,
        workspace,
        prompt: "do it",
        idempotencyKey: "idem",
        execution: { type: "agent", name: "build" },
        attempt: 1,
      }),
    ).rejects.toThrow(/executable policy differs/)
    expect(bridge.sessions).toHaveLength(0)
  })

  it("rechecks the effective native context after worktree activation", async () => {
    const bridge = new FakeBridge()
    const executor = new NativeExecutor(bridge, new MemoryLogger(), {
      snapshot: async (directory) => directory === "/tmp/canonical"
        ? { agents: { build: "agent" }, plugins: { taskfeed: "plugin" }, configHash: "config" }
        : { agents: { build: "changed" }, plugins: { taskfeed: "plugin" }, configHash: "config" },
      configSnapshot: async () => "config",
    })
    await executor.validate({ name: "build", canonicalDirectory: "/tmp/canonical" })
    await expect(executor.start({
      jobID: "job1",
      task,
      workspace,
      prompt: "do it",
      idempotencyKey: "idem",
      execution: { type: "agent", name: "build" },
      attempt: 1,
    })).rejects.toThrow(/execution context no longer matches/)
  })

  it("resumes an existing native job when only Taskfeed's plugin version changed", async () => {
    const bridge = new FakeBridge()
    let taskfeedVersion = "plugin-v1"
    const trust = {
      snapshot: async () => ({
        agents: { build: "agent" },
        plugins: { taskfeed: taskfeedVersion, review: "review-plugin" },
        configHash: "config",
      }),
      configSnapshot: async () => "config",
    }
    const runtime = new NativeExecutor(bridge, new MemoryLogger(), trust)
    await runtime.validate({ name: "build", canonicalDirectory: "/tmp/canonical" })
    const oldContext: ExecutionContext = {
      agents: { build: "agent" },
      plugins: { taskfeed: "plugin-v1", review: "review-plugin" },
      configHash: "config",
    }

    taskfeedVersion = "plugin-v2"
    const existingJob = runtime.forContext(oldContext)
    const session = await existingJob.start({
      jobID: "job1",
      task,
      workspace,
      prompt: "continue the existing work",
      idempotencyKey: "idem",
      execution: { type: "agent", name: "build" },
      attempt: 1,
    })
    expect(session.sessionID).toBe("sess_1")
    expect(bridge.sessions).toHaveLength(1)
  })

  it("activates the worktree and validates the agent there before creating a session", async () => {
    const bridge = new FakeBridge()
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const session = await executor.start({
      jobID: "job1",
      task,
      workspace,
      prompt: "do it",
      idempotencyKey: "idem",
      execution: { type: "agent", name: "build" },
      attempt: 1,
    })
    expect(session.sessionID).toBe("sess_1")
    expect(bridge.ensured).toEqual([workspace.directory])
    expect(bridge.validated).toContainEqual({ name: "build", directory: workspace.directory })
    expect(bridge.sessions).toHaveLength(1)
  })

  it("fails closed before session creation when the worktree agent is unavailable", async () => {
    const bridge = new FakeBridge()
    bridge.worktreeAgentError = new Error('Agent not found: "build"')
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    await expect(
      executor.start({
        jobID: "job1",
        task,
        workspace,
        prompt: "do it",
        idempotencyKey: "idem",
        execution: { type: "agent", name: "build" },
        attempt: 1,
      }),
    ).rejects.toBeInstanceOf(PreAdmissionError)
    expect(bridge.sessions).toHaveLength(0)
  })

  it("does not treat an agent resolution error as a missing session", async () => {
    const bridge = new OpenCodeNativeBridge(
      {
        session: {
          get: async () => {
            throw Object.assign(new Error('Agent not found: "build"'), { _tag: "AgentNotFoundError" })
          },
        },
      } as never,
      new MemoryLogger(),
    )
    await expect(bridge.getSession("sess_1")).rejects.toThrow(/Agent not found/u)
  })

  it("treats a real session-not-found error as a missing session", async () => {
    const bridge = new OpenCodeNativeBridge(
      {
        session: {
          get: async () => {
            throw Object.assign(new Error("Session not found: sess_1"), { _tag: "SessionNotFoundError" })
          },
        },
      } as never,
      new MemoryLogger(),
    )
    await expect(bridge.getSession("sess_1")).resolves.toBeUndefined()
  })

  it("does not report an idle session with a pending or admitted prompt as inactive", async () => {
    const bridge = new FakeBridge()
    const session = await bridge.createSession()
    bridge.sessions[0] = { ...session, time: { idle: 1 } }
    bridge.messagesBySession.set(session.id, [
      {
        id: "admitted-without-persisted-id",
        type: "user",
        metadata: { taskfeed: { jobID: "job1", attempt: 1, kind: "primary" } },
      },
    ])
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const observation = await executor.inspect({ jobID: "job1", sessionID: session.id })
    expect(observation.state).toBe("running")
  })

  it("cancels the owned session without resolving current policy", async () => {
    const bridge = new FakeBridge()
    const session = await bridge.createSession()
    const executor = new NativeExecutor(bridge, new MemoryLogger(), {
      snapshot: async () => { throw new Error("policy changed") },
      configSnapshot: async () => { throw new Error("policy changed") },
    })
    expect(await executor.cancel({ jobID: "different_job", sessionID: session.id, workspaceDirectory: workspace.directory }))
      .toEqual({ confirmed: false })
    expect(await executor.cancel({ jobID: "job1", sessionID: session.id, workspaceDirectory: workspace.directory }))
      .toEqual({ confirmed: true })
  })

  it("uses the stable decision request ID for native continuations", async () => {
    const bridge = new FakeBridge()
    await bridge.createSession()
    const executor = new NativeExecutor(bridge, new MemoryLogger())
    const input = {
      jobID: "job1",
      task,
      sessionID: "sess_1",
      workspaceDirectory: workspace.directory,
      gate: { id: "gate" },
      decision: { kind: "changes_requested" as const, feedback: "add tests" },
      requestID: "tf-decision",
      attempt: 1,
    }
    await executor.respond(input)
    await executor.respond(input)
    expect(bridge.prompts.map((prompt) => prompt.requestID)).toEqual(["tf-decision", "tf-decision"])
  })
})
