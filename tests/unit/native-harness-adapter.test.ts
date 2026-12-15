import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ExecutionHandle } from "../../src/core/ports.js"
import { ExecutionAdmissionError, PreAdmissionError } from "../../src/core/ports.js"
import type { Intake, Job } from "../../src/core/job.js"
import type { Workspace } from "../../src/core/types.js"
import { AdapterNativeExecutor, isNativeHarnessAdapter, type NativeHarnessAdapter } from "../../src/executors/native/harness.js"
import { NativeExecutor } from "../../src/executors/native/executor.js"
import { OpenCodeNativeBridge } from "../../src/opencode/bridge.js"
import { loadOpenCodeHarnessAdapter } from "../../src/opencode/harness.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { MemoryLogger } from "../helpers/memory.js"
import { portableBackends, portableHost } from "../fixtures/portable-host.js"

const roots: string[] = []
const services: TaskfeedService[] = []
const previousState = process.env.XDG_STATE_HOME

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop().catch(() => undefined)))
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function module(name: string): Promise<Record<string, unknown>> {
  return await import(name) as Record<string, unknown>
}

type Prompt = {
  sessionID: string
  id?: string | null
  text: string
  metadata?: Record<string, unknown>
}

type FakeMessage = {
  id: string
  type: string
  time?: { created?: number }
  metadata?: Record<string, unknown>
  content?: readonly { type: string; text?: string }[]
  error?: { message?: string; type?: string }
}

type FakeSession = {
  id: string
  parentID?: string
  title?: string
  agent?: string | null
  location: { directory: string }
  metadata: Record<string, unknown>
  time: { busy?: number; idle?: number }
  outcome?: "succeeded" | "failed" | "interrupted"
  messages: FakeMessage[]
  permissions: Array<{ id: string; action: string; resources: string[]; message?: string }>
}

class FakeOpenCode {
  readonly sessions = new Map<string, FakeSession>()
  readonly prompts: Prompt[] = []
  behavior: "complete" | "running" | "permission" | "fail" = "complete"
  acceptInterrupt = true
  throwPrompt: { recorded: boolean; message: string } | undefined
  private count = 0
  private messages = 0

  readonly connection: Record<string, unknown>

  constructor(readonly directory: string) {
    this.connection = {
    app: { version: "2.3.2" },
    location: { directory },
    options: {},
    agent: {
      list: async () => ({
        data: [
          { id: "build", name: "build", mode: "primary", hidden: false, model: { providerID: "test", id: "model" } },
          { id: "conflict", name: "conflict", mode: "primary", hidden: false, model: { providerID: "test", id: "model" } },
        ],
      }),
    },
    model: {
      default: async () => ({ providerID: "test", id: "model" }),
      list: async () => ({ data: [{ providerID: "test", id: "model" }] }),
    },
    session: {
      list: async (input?: { directory?: string }) => ({
        data: [...this.sessions.values()].filter((session) =>
          input?.directory === undefined || session.location.directory === input.directory),
        cursor: { next: null },
      }),
      create: async (input: {
        id?: string | null
        parentID?: string | null
        title?: string | null
        agent?: string | null
        location?: { directory: string } | null
        metadata?: Record<string, unknown> | null
      }) => {
        const id = input.id ?? `ses_fake_${++this.count}`
        const session: FakeSession = {
          id,
          ...(input.parentID ? { parentID: input.parentID } : {}),
          ...(input.title ? { title: input.title } : {}),
          agent: input.agent,
          location: input.location ?? { directory: this.directory },
          metadata: input.metadata ?? {},
          time: {},
          messages: [],
          permissions: [],
        }
        this.sessions.set(id, session)
        return session
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = this.sessions.get(sessionID)
        if (!session) throw Object.assign(new Error("Session not found"), { status: 404 })
        return session
      },
      prompt: async (input: Prompt) => {
        const session = this.sessions.get(input.sessionID)
        if (!session) throw new Error("session missing")
        session.messages.push({
          id: input.id ?? `msg_user_${++this.messages}`, type: "user", metadata: input.metadata,
          content: [{ type: "text", text: input.text }],
        })
        this.prompts.push(input)
        if (this.throwPrompt) {
          const failure = this.throwPrompt
          this.throwPrompt = undefined
          if (!failure.recorded) session.messages.pop()
          throw new Error(failure.message)
        }
        if (this.behavior === "running" || this.behavior === "permission") {
          session.time = { busy: Date.now() }
          session.outcome = undefined
          if (this.behavior === "permission") {
            session.permissions = [{ id: "perm_1", action: "bash", resources: ["ls"] }]
          }
        } else if (this.behavior === "fail") {
          session.messages.push({ id: `msg_idle_${++this.messages}`, type: "idle", error: { message: "provider failed", type: "provider_error" } })
          session.time = { idle: Date.now() }
          session.outcome = "failed"
        } else {
          session.messages.push({
            id: `msg_assistant_${++this.messages}`, type: "assistant",
            content: [{ type: "text", text: "Adapter completed the task." }],
          })
          session.time = { idle: Date.now() }
          session.outcome = "succeeded"
        }
        return { id: input.id ?? "msg_generated" }
      },
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        const session = this.sessions.get(sessionID)
        if (!session || !this.acceptInterrupt) return { interrupted: false }
        session.time = { idle: Date.now() }
        session.outcome = "interrupted"
        return { interrupted: true }
      },
      context: async ({ sessionID }: { sessionID: string }) => this.sessions.get(sessionID)?.messages ?? [],
    },
    permission: { list: async ({ sessionID }: { sessionID: string }) => this.sessions.get(sessionID)?.permissions ?? [] },
    }
  }

  complete(sessionID: string, summary = "Adapter completed the task.") {
    const session = this.sessions.get(sessionID)!
    session.permissions = []
    session.messages.push({
      id: `msg_assistant_${++this.messages}`, type: "assistant",
      content: [{ type: "text", text: summary }],
    })
    session.time = { idle: Date.now() }
    session.outcome = "succeeded"
  }

  clearPermissions(sessionID: string) {
    const session = this.sessions.get(sessionID)
    if (session) session.permissions = []
  }
}

const workspace: Workspace = {
  directory: "/tmp/taskfeed-adapter-worktree",
  branch: "taskfeed/issue-1",
  baseSHA: "a".repeat(40),
  strategy: "git",
  createdAt: 1,
}

function startInput(jobID: string, requestID: string, prompt: string, options: {
  attempt?: number
  kind?: "primary" | "conflict"
  saveHandle?: (handle: ExecutionHandle) => void
  verifyAdmission?: () => Promise<void>
  workspace?: Workspace
} = {}) {
  return {
    jobID,
    task: { number: 1, title: "Adapter task" },
    workspace: options.workspace ?? workspace,
    execution: { type: "agent" as const, name: options.kind === "conflict" ? "conflict" : "build" },
    prompt,
    attempt: options.attempt ?? 1,
    requestID,
    ...(options.kind ? { kind: options.kind } : {}),
    ...(options.saveHandle ? { saveHandle: options.saveHandle } : {}),
    ...(options.verifyAdmission ? { verifyAdmission: options.verifyAdmission } : {}),
  }
}

async function realAdapter(fake: FakeOpenCode): Promise<NativeHarnessAdapter> {
  const factory = (await module("@alvarolorentedev/opencode-flowgraph/harness/opencode")).createOpenCodeHarnessAdapter as (input: {
    connection: unknown
  }) => NativeHarnessAdapter
  const adapter = factory({ connection: fake.connection })
  expect(isNativeHarnessAdapter(adapter)).toBe(true)
  return adapter
}

describe("shared FlowGraph native harness adapter loading", () => {
  it("feature-detects the pinned contract version and falls back cleanly when FlowGraph is absent or incompatible", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    const logger = new MemoryLogger()
    const loaded = await loadOpenCodeHarnessAdapter(fake.connection as never, logger)
    expect(loaded?.capabilities.id).toBe("opencode")
    expect(loaded?.capabilities.version).toBe("2.3.2")

    const incompatible = await loadOpenCodeHarnessAdapter(fake.connection as never, logger, async () => ({
      NATIVE_HARNESS_CONTRACT_VERSION: 2,
    }))
    expect(incompatible).toBeUndefined()
    expect(logger.entries.some((entry) => entry.level === "warn" && entry.message.includes("Unsupported FlowGraph"))).toBe(true)

    const missing = await loadOpenCodeHarnessAdapter(fake.connection as never, logger, async () => {
      throw Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" })
    })
    expect(missing).toBeUndefined()
  })
})

describe("direct single-agent execution over the shared native harness adapter", () => {
  it("discovers agents, transports oversized prompts verbatim, completes and recovers without a workflow", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    const adapter = await realAdapter(fake)
    const executor = new AdapterNativeExecutor(adapter)
    expect(await executor.preflight("build", workspace.directory)).toEqual({ ok: true })
    expect(await executor.preflight("missing", workspace.directory)).toMatchObject({ ok: false })

    const prompt = `LONG-${"需求🙂".repeat(40_000)}-END`
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(128 * 1024)
    let verified = 0
    let saved: ExecutionHandle | undefined
    const handle = await executor.start(startInput("job_1", "msg_adapter_1", prompt, {
      saveHandle: (value) => { saved = value },
      verifyAdmission: async () => { verified++ },
    }))
    expect(verified).toBe(1)
    expect(saved).toEqual(handle)
    expect(handle).toMatchObject({ sessionID: handle.sessionID, nativeID: handle.sessionID, promptMessageID: "msg_adapter_1" })
    expect(fake.prompts).toHaveLength(1)
    expect(fake.prompts[0]).toMatchObject({
      sessionID: handle.sessionID,
      id: "msg_adapter_1",
      text: prompt,
      metadata: { "taskfeed.jobID": "job_1", "taskfeed.attempt": "1", "taskfeed.kind": "primary" },
    })

    const fresh = new AdapterNativeExecutor(adapter)
    const inspection = await fresh.inspect({
      jobID: "job_1", sessionID: handle.sessionID, nativeID: handle.nativeID,
      promptMessageID: "msg_adapter_1", workspaceDirectory: workspace.directory,
    })
    expect(inspection).toMatchObject({ state: "completed", inactive: true, summary: "Adapter completed the task." })
    expect(await fresh.recover({
      jobID: "job_1", workspace, attempt: 1, requestID: "msg_adapter_1", handle,
    })).toEqual({ kind: "found", handle: { sessionID: handle.sessionID, nativeID: handle.sessionID, promptMessageID: "msg_adapter_1" } })
    expect(await fresh.recover({
      jobID: "job_1", workspace, attempt: 1, requestID: "msg_other",
    })).toMatchObject({ kind: "unknown" })
    expect(await fresh.inspect({
      jobID: "job_1", sessionID: "ses_missing", promptMessageID: "msg_adapter_1",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "blocked", error: { code: "session_missing" } })
  })

  it("maps failure, permission waits, cancellation confirmation and unknown admission explicitly", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    const adapter = await realAdapter(fake)
    const executor = new AdapterNativeExecutor(adapter)

    fake.behavior = "fail"
    const failed = await executor.start(startInput("job_fail", "msg_fail", "Fail please"))
    expect(await executor.inspect({
      jobID: "job_fail", sessionID: failed.sessionID, promptMessageID: "msg_fail",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "failed", inactive: true, error: { message: "provider failed", code: "provider_error" } })

    fake.behavior = "permission"
    const waitingHandle = await executor.start(startInput("job_permission", "msg_permission", "Permission please"))
    const waiting = await executor.inspect({
      jobID: "job_permission", sessionID: waitingHandle.sessionID, promptMessageID: "msg_permission",
      workspaceDirectory: workspace.directory,
    })
    expect(waiting).toMatchObject({
      state: "waiting", pendingPermission: { action: "bash", resources: ["ls"] },
      error: { code: "permission_pending" },
    })
    fake.clearPermissions(waitingHandle.sessionID!)
    fake.complete(waitingHandle.sessionID!, "Permission resolved.")
    expect(await executor.inspect({
      jobID: "job_permission", sessionID: waitingHandle.sessionID, promptMessageID: "msg_permission",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "completed", summary: "Permission resolved." })

    fake.behavior = "running"
    const cancelHandle = await executor.start(startInput("job_cancel", "msg_cancel", "Cancel please"))
    expect(await executor.inspect({
      jobID: "job_cancel", sessionID: cancelHandle.sessionID, promptMessageID: "msg_cancel",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "running" })
    expect(await executor.cancel({
      jobID: "job_cancel", sessionID: cancelHandle.sessionID, workspaceDirectory: workspace.directory,
    })).toEqual({ confirmed: true })
    expect(await executor.inspect({
      jobID: "job_cancel", sessionID: cancelHandle.sessionID, promptMessageID: "msg_cancel",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "failed", inactive: true, error: { code: "interrupted" } })

    fake.acceptInterrupt = false
    const unconfirmed = await executor.start(startInput("job_unconfirmed", "msg_unconfirmed", "Stay running"))
    expect(await executor.cancel({
      jobID: "job_unconfirmed", sessionID: unconfirmed.sessionID, workspaceDirectory: workspace.directory,
    })).toEqual({ confirmed: false })

    fake.acceptInterrupt = true
    fake.behavior = "complete"
    fake.throwPrompt = { recorded: false, message: "transport lost" }
    const error = await executor.start(startInput("job_unknown", "msg_unknown", "Maybe admitted")).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(ExecutionAdmissionError)
    expect((error as ExecutionAdmissionError).handle).toMatchObject({ promptMessageID: "msg_unknown" })
    expect(await executor.inspect({
      jobID: "job_unknown",
      sessionID: (error as ExecutionAdmissionError).handle!.sessionID,
      promptMessageID: "msg_unknown",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "running" })

    fake.throwPrompt = { recorded: true, message: "response lost after durable admission" }
    const recovered = await executor.start(startInput("job_recorded", "msg_recorded", "Recorded prompt"))
    expect(recovered).toMatchObject({ promptMessageID: "msg_recorded" })
  })

  it("continues rework on the same native session and isolates conflict execution", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    const adapter = await realAdapter(fake)
    const executor = new AdapterNativeExecutor(adapter)
    const primary = await executor.start(startInput("job_rework", "msg_primary", "Initial work"))
    const rework = await executor.continue({
      jobID: "job_rework", task: { number: 1, title: "Adapter task" }, workspace,
      sessionID: primary.sessionID, prompt: "Address review feedback", requestID: "msg_rework",
      attempt: 2, executionID: "exec_job_rework_2",
    })
    expect(rework).toMatchObject({ sessionID: primary.sessionID, nativeID: primary.sessionID, promptMessageID: "msg_rework" })
    expect(fake.prompts).toHaveLength(2)
    expect(fake.prompts[1]).toMatchObject({
      sessionID: primary.sessionID, id: "msg_rework", text: "Address review feedback",
      metadata: { "taskfeed.kind": "rework", "taskfeed.attempt": "2" },
    })

    const conflict = await executor.start(startInput("job_rework", "msg_conflict", "Resolve conflicts", {
      attempt: 3, kind: "conflict",
    }))
    expect(conflict.sessionID).not.toBe(primary.sessionID)
    expect(fake.prompts[2]).toMatchObject({
      sessionID: conflict.sessionID,
      metadata: { "taskfeed.kind": "conflict", "taskfeed.attempt": "3" },
    })
    const conflictSession = fake.sessions.get(conflict.sessionID!)
    expect(conflictSession?.metadata["taskfeed.kind"]).toBe("conflict")
  })

  it("refuses invalid agents and recoverable prefetch failures before creating a session", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    const adapter = await realAdapter(fake)
    const executor = new AdapterNativeExecutor(adapter)
    await expect(executor.start(startInput("job_pre", "msg_pre", "", {
      verifyAdmission: async () => { throw new PreAdmissionError("command changed") },
    }))).rejects.toBeInstanceOf(PreAdmissionError)
    expect(fake.prompts).toHaveLength(0)
    expect(await executor.preflight("missing", workspace.directory)).toMatchObject({ ok: false })

    const rejecting: NativeHarnessAdapter = {
      capabilities: { id: "rejecting", displayName: "Rejecting" },
      listAgents: async () => [{ id: "build", name: "build", selectable: true, mode: "primary", hidden: false }],
      resolveAgent: async () => ({ id: "build", name: "build", selectable: true, mode: "primary", hidden: false }),
      createSession: async () => ({ ref: "ses_rejected" }),
      submit: async () => { throw new Error("submission rejected") },
      inspect: async () => ({ sessionRef: "ses_rejected", state: "unknown" }),
      pendingPermissions: async () => ({ state: "none" }),
      cancel: async () => false,
      submissionState: async () => "not_admitted",
      recoverSession: async () => "created",
    }
    await expect(new AdapterNativeExecutor(rejecting).start(startInput("job_rejected", "msg_rejected", "Rejected")))
      .rejects.toBeInstanceOf(PreAdmissionError)
  })
})

describe("preservation across the shared adapter boundary", () => {
  it("keeps OpenCode idle-background retention on the adapter path", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    const adapter = await realAdapter(fake)
    let background: readonly string[] = ["background-task"]
    const executor = new AdapterNativeExecutor(adapter, () => background)
    const handle = await executor.start(startInput("job_bg", "msg_bg", "Background task"))
    expect(await executor.inspect({
      jobID: "job_bg", sessionID: handle.sessionID, promptMessageID: "msg_bg",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "blocked", error: { code: "native_cleanup_unconfirmed" } })
    expect(await executor.assessOrphan({
      jobID: "job_bg", attempt: 1, requestID: "msg_bg", promptMessageID: "msg_bg",
      sessionID: handle.sessionID, workspaceDirectory: workspace.directory,
    })).toMatchObject({ kind: "refused_active" })
    background = []
    expect(await executor.inspect({
      jobID: "job_bg", sessionID: handle.sessionID, promptMessageID: "msg_bg",
      workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "completed", inactive: true })
  })

  it("adopts legacy nested-metadata sessions through the shared adapter path", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    fake.sessions.set("ses_legacy", {
      id: "ses_legacy",
      location: { directory: workspace.directory },
      metadata: { taskfeed: { managed: true, jobID: "job_legacy", attempt: 1, kind: "primary" } },
      time: { idle: 10 },
      outcome: "succeeded",
      messages: [
        {
          id: "msg_legacy", type: "user",
          metadata: { taskfeed: { jobID: "job_legacy", attempt: 1, kind: "primary" } },
          content: [{ type: "text", text: "Initial" }],
        },
        { id: "msg_legacy_assistant", type: "assistant", content: [{ type: "text", text: "Legacy completed." }] },
      ],
      permissions: [],
      agent: "build",
    })
    const adapter = await loadOpenCodeHarnessAdapter(fake.connection as never, new MemoryLogger())
    expect(adapter).toBeDefined()
    const executor = new AdapterNativeExecutor(adapter!)
    const handle: ExecutionHandle = { sessionID: "ses_legacy", nativeID: "ses_legacy", promptMessageID: "msg_legacy" }
    expect(await executor.inspect({
      jobID: "job_legacy", attempt: 1, sessionID: "ses_legacy", nativeID: "ses_legacy",
      promptMessageID: "msg_legacy", workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "completed", summary: "Legacy completed." })
    expect(await executor.recover({
      jobID: "job_legacy", workspace, attempt: 1, requestID: "msg_legacy", handle,
    })).toMatchObject({ kind: "found", handle: { sessionID: "ses_legacy" } })
    const continued = await executor.continue({
      jobID: "job_legacy", task: { number: 1, title: "Legacy" }, workspace,
      sessionID: "ses_legacy", prompt: "Rework legacy", requestID: "msg_legacy_2",
      attempt: 2, executionID: "exec_job_legacy_2",
    })
    expect(continued).toMatchObject({ sessionID: "ses_legacy", promptMessageID: "msg_legacy_2" })
    expect(fake.prompts.at(-1)).toMatchObject({ sessionID: "ses_legacy", id: "msg_legacy_2" })
  })

  it("keeps flat-metadata adapter sessions usable through the legacy OpenCode bridge fallback", async () => {
    const fake = new FakeOpenCode(workspace.directory)
    const adapter = await realAdapter(fake)
    const handle = await new AdapterNativeExecutor(adapter).start(startInput("job_flat", "msg_flat", "Flat session"))
    const bridge = new OpenCodeNativeBridge(fake.connection as never, new MemoryLogger())
    const legacy = new NativeExecutor(bridge)
    expect(await bridge.findJobSessions(workspace.directory, "job_flat")).toHaveLength(1)
    expect(await legacy.inspect({
      jobID: "job_flat", attempt: 1, sessionID: handle.sessionID, nativeID: handle.nativeID,
      promptMessageID: "msg_flat", workspaceDirectory: workspace.directory,
    })).toMatchObject({ state: "completed", summary: "Adapter completed the task." })
    expect(await legacy.recover({
      jobID: "job_flat", workspace, attempt: 1, requestID: "msg_flat", handle,
    })).toEqual({
      kind: "found",
      handle: { sessionID: handle.sessionID, nativeID: handle.sessionID, promptMessageID: "msg_flat" },
    })
    const continued = await legacy.continue({
      jobID: "job_flat", task: { number: 1, title: "Flat" }, workspace,
      sessionID: handle.sessionID, prompt: "Rework flat", requestID: "msg_flat_2",
      attempt: 2, executionID: "exec_job_flat_2",
    })
    expect(continued).toMatchObject({ sessionID: handle.sessionID, promptMessageID: "msg_flat_2" })
  })
})

describe("portable Taskfeed runtime with shared native adapter", () => {
  it("runs a task to completion through the injected host adapter without OpenCode workflow RPC", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-adapter-runtime-"))
    roots.push(root)
    process.env.XDG_STATE_HOME = root
    const canonical = path.join(root, "repo")
    await mkdir(canonical, { recursive: true })
    await writeFile(path.join(canonical, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: true
  poll_interval_seconds: 5
workspace:
  base_branch: main
  local_only: true
publication:
  enabled: false
`)
    const worktree: Workspace = {
      directory: path.join(root, "worktrees", "issue-1"),
      branch: "taskfeed/issue-1-adapter",
      baseBranch: "main",
      baseSHA: "b".repeat(40),
      strategy: "git",
      createdAt: 1,
    }
    await mkdir(worktree.directory, { recursive: true })
    const intake: Intake = {
      issue: { key: "github:1#1", repository: "owner/repo", number: 1, title: "Adapter task", url: "https://github.com/owner/repo/issues/1" },
      authorization: { id: "comment:1", actor: "maintainer", at: 1 }, priority: 1,
    }
    const fake = new FakeOpenCode(canonical)
    fake.behavior = "running"
    const adapter = await realAdapter(fake)
    const logger = new MemoryLogger()
    const bridge = new OpenCodeNativeBridge(fake.connection as never, logger)
    const backends = portableBackends({ workspace: worktree, intake })
    const service = await TaskfeedService.create({
      host: portableHost({ directory: canonical, canonical, projectID: "portable-adapter", harness: "opencode" }),
      agent: adapter,
      sessions: bridge,
      backends: backends.factory,
      logger,
    })
    services.push(service)
    await service.start()
    let snapshot = await service.snapshot()
    for (let attempt = 0; attempt < 20 && fake.prompts.length === 0; attempt++) {
      snapshot = await service.refreshNow()
    }
    expect(fake.prompts).toHaveLength(1)
    expect(fake.prompts[0]?.text).toBe("Implement the portable runtime task")
    const sessionID = fake.prompts[0]!.sessionID
    bridge.recordIdle(sessionID, ["background-task"])
    fake.complete(sessionID, "Adapter completed the task.")
    for (let attempt = 0; attempt < 5; attempt++) snapshot = await service.refreshNow()
    expect(snapshot.jobs[0]?.phase).not.toBe("done")
    bridge.recordIdle(sessionID, [])
    for (let attempt = 0; attempt < 20 && snapshot.jobs[0]?.phase !== "done"; attempt++) {
      snapshot = await service.refreshNow()
    }
    expect(snapshot.jobs[0]).toMatchObject({ phase: "done", outcome: "local", summary: "Adapter completed the task." })
    const db = (service as unknown as { db: { get(id: string): Job | undefined } }).db
    expect(db.get(snapshot.jobs[0]!.jobID)?.ownership).toMatchObject({ harness: "opencode", adapter: "agent" })
  })
})
