import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Intake } from "../../src/core/job.js"
import type { Workspace } from "../../src/core/types.js"
import { PreAdmissionError } from "../../src/core/ports.js"
import {
  portableFlowgraphWorkflowFactory,
  type PortableFlowgraphHarness,
  type PortableFlowgraphHarnessContext,
} from "../../src/executors/flowgraph/portable.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryLogger } from "../helpers/memory.js"
import { inMemoryAgent, portableBackends, portableHost } from "../fixtures/portable-host.js"

const roots: string[] = []
const cleaners: Array<() => Promise<void>> = []
const previousState = process.env.XDG_STATE_HOME

afterEach(async () => {
  for (const clean of cleaners.splice(0).reverse()) await clean().catch(() => undefined)
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const workflowYaml = `version: 1
name: development
entry: implement
limits:
  max_steps: 4
  timeout_seconds: 60
  node_timeout_seconds: 30
  max_result_retries: 1
  max_recovery_attempts: 1
nodes:
  implement:
    agent: worker
    routes:
      complete: complete
      fail: fail
`

interface FakeWorkflowSession {
  id: string
  workspace?: string
  metadata: Record<string, string>
  state: "starting" | "running" | "succeeded" | "failed" | "interrupted" | "cancelled" | "unknown"
  summary?: string
  error?: { message: string; type?: string }
  permissions: Array<{ requestID: string; action: string; resources: string[] }>
  hold: boolean
}

class FakeWorkflowHarness implements PortableFlowgraphHarness {
  readonly capabilities = {
    id: "fake-workflow",
    displayName: "Fake workflow harness",
    agents: { discovery: "native" as const },
    sessions: { runScope: false, adoptLegacyRuns: false },
    results: { mechanism: "native_tool" as const, corrections: false },
    permissions: { survivesRestart: false, approval: "native" as const },
    security: { nativePermissions: true, protectedPaths: "none" as const, backgroundWork: "unobservable" as const },
    usage: { tokens: false, cost: false },
    audit: true,
  }
  readonly sessions = new Map<string, FakeWorkflowSession>()
  readonly prompts: Array<{ session: string; submission: string; text: string; metadata?: Record<string, string> }> = []
  outcome: "complete" | "fail" = "complete"
  summary = "Workflow implementation completed."
  hold = false
  permission = false
  private count = 0
  private readonly context?: PortableFlowgraphHarnessContext

  constructor(context?: PortableFlowgraphHarnessContext) {
    this.context = context
    if (context) {
      const original = context.intake.submit.bind(context.intake)
      this.context = { ...context, intake: { submit: async (input: unknown) => await original(input) } }
    }
  }

  async listAgents() {
    return [{ id: "worker", name: "worker", selectable: true, mode: "all", hidden: false }]
  }

  async resolveAgent(agentRef: string) {
    return agentRef === "worker"
      ? { id: "worker", name: "worker", selectable: true, mode: "all", hidden: false }
      : undefined
  }

  async recoverSession(input: { ref: string; metadata: Record<string, string>; workspace?: string }) {
    const session = this.sessions.get(input.ref)
    if (!session) return "missing"
    if (input.workspace && session.workspace !== input.workspace) return "unknown"
    for (const [key, value] of Object.entries(input.metadata)) {
      if (session.metadata[key] !== value) return "unknown"
    }
    return "created"
  }

  async createSession(input: {
    ref?: string
    agentRef: string
    metadata: Record<string, string>
    workspace?: string
  }) {
    const id = input.ref ?? `ses_wf_${++this.count}`
    this.sessions.set(id, {
      id,
      ...(input.workspace ? { workspace: input.workspace } : {}),
      metadata: input.metadata,
      state: "running",
      permissions: [],
      hold: this.hold,
    })
    return { ref: id }
  }

  async submit(input: {
    session: string
    submission: string
    text: string
    metadata?: Record<string, string>
  }) {
    const session = this.sessions.get(input.session)
    if (!session) throw new Error("unknown workflow session")
    this.prompts.push(input)
    if (session.hold || this.hold) return
    if (this.permission) {
      session.permissions = [{ requestID: "perm_wf", action: "bash", resources: ["npm test"] }]
      return
    }
    await this.finish(input.session, input.submission)
  }

  async finish(sessionID: string, submission: string, outcome = this.outcome, summary = this.summary) {
    const session = this.sessions.get(sessionID)
    if (!session) throw new Error("unknown workflow session")
    session.permissions = []
    session.hold = false
    await this.context?.intake.submit({
      session: sessionID,
      messageRef: `msg_${submission}`,
      toolCallRef: `tool_${submission}`,
      result: { outcome, summary, feedback: "", evidence: [] },
    })
    session.state = "succeeded"
    session.summary = summary
  }

  async inspect(sessionID: string) {
    const session = this.sessions.get(sessionID)
    if (!session) throw new Error("unknown workflow session")
    return {
      sessionRef: sessionID,
      state: session.state,
      ...(session.summary ? { summary: session.summary } : {}),
      ...(session.error ? { error: session.error } : {}),
      backgroundWork: { state: "none" as const },
    }
  }

  async pendingPermissions(sessionID: string) {
    const session = this.sessions.get(sessionID)
    if (!session) return { state: "unknown" as const }
    return session.permissions.length === 0
      ? { state: "none" as const }
      : { state: "pending" as const, items: session.permissions }
  }

  async cancel(sessionID: string) {
    const session = this.sessions.get(sessionID)
    if (!session) return false
    session.permissions = []
    session.state = "cancelled"
    return true
  }

  async submissionState(sessionID: string, submission: string) {
    const session = this.sessions.get(sessionID)
    if (!session) return "unknown" as const
    return this.prompts.some((prompt) => prompt.session === sessionID && prompt.submission === submission)
      ? "admitted" as const
      : "unknown" as const
  }
}

const workspace = (directory: string): Workspace => ({
  directory,
  branch: "taskfeed/issue-1",
  baseBranch: "main",
  baseSHA: "a".repeat(40),
  strategy: "git",
  createdAt: 1,
})

async function fixture(config: { permission?: boolean; hold?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-portable-workflow-"))
  roots.push(root)
  process.env.XDG_STATE_HOME = path.join(root, "state")
  const canonical = path.join(root, "repo")
  const worktree = path.join(root, "worktrees", "issue-1")
  await mkdir(path.join(worktree, ".flowgraph", "workflows"), { recursive: true })
  await mkdir(path.join(canonical, ".flowgraph", "workflows"), { recursive: true })
  await writeFile(path.join(worktree, ".flowgraph", "workflows", "development.yaml"), workflowYaml)
  await writeFile(path.join(canonical, ".flowgraph", "workflows", "development.yaml"), workflowYaml)
  const db = new ProjectDatabase("fixture", 1, ":memory:")
  cleaners.push(async () => db.close(true))
  const harnesses: FakeWorkflowHarness[] = []
  const provider = portableFlowgraphWorkflowFactory({
    runtimeOptions: { pollIntervalMs: 10, recoveryGraceMs: 10 },
    harness: (context) => {
      const harness = new FakeWorkflowHarness(context)
      harness.permission = config.permission === true
      harness.hold = config.hold === true
      harnesses.push(harness)
      return harness
    },
  })({
    canonicalDirectory: canonical,
    directory: canonical,
    database: db,
    logger: new MemoryLogger(),
  })
  cleaners.push(async () => await provider.stop?.())
  return {
    root,
    canonical,
    worktree: workspace(worktree),
    provider,
    executor: provider.executor,
    harnesses,
    adapter: () => harnesses.at(-1)!,
  }
}

function startInput(jobID: string, requestID: string, attempt = 1) {
  return {
    jobID,
    task: { number: 1, title: "Portable workflow" },
    workspace: workspace("/unused"),
    execution: { type: "workflow" as const, name: "development" },
    prompt: "Implement the portable workflow task",
    attempt,
    requestID,
  }
}

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe("portable FlowGraph workflow provider", () => {
  it("runs complete and failed workflows through the real portable runtime with stable request identity", async () => {
    const f = await fixture()
    const input = { ...startInput("job_1", "tf:job_1:1:run"), workspace: f.worktree }
    const handle = await f.executor.start(input)
    expect(handle).toMatchObject({ runID: handle.runID, nativeID: handle.runID })
    const completed = await waitFor(async () => {
      const observation = await f.executor.inspect({
        jobID: "job_1", attempt: 1, runID: handle.runID, workspaceDirectory: f.worktree.directory,
      })
      return observation.state === "completed" ? observation : undefined
    }, "workflow completion")
    expect(completed).toMatchObject({ state: "completed", inactive: true, summary: "Workflow implementation completed." })
    expect(f.adapter().prompts).toHaveLength(1)
    expect(f.adapter().prompts[0]?.text).toContain("Implement the portable workflow task")

    // The same request ID is idempotent and does not submit a second prompt.
    const replay = await f.executor.start(input)
    expect(replay.runID).toBe(handle.runID)
    expect(f.adapter().prompts).toHaveLength(1)

    // Rework uses a new attempt/request and gets a new run while keeping state per workspace.
    f.adapter().outcome = "fail"
    f.adapter().summary = "Workflow failed at the implementation node."
    const rework = await f.executor.start({
      ...startInput("job_1", "tf:job_1:2:run", 2), workspace: f.worktree,
    })
    expect(rework.runID).not.toBe(handle.runID)
    const failed = await waitFor(async () => {
      const observation = await f.executor.inspect({
        jobID: "job_1", attempt: 2, runID: rework.runID, workspaceDirectory: f.worktree.directory,
      })
      return observation.state === "failed" ? observation : undefined
    }, "workflow failure")
    expect(failed).toMatchObject({
      state: "failed", inactive: true,
      summary: "Workflow failed at the implementation node.",
      error: { code: "flowgraph_failed" },
    })
  })

  it("waits for permission and cancels only after native cleanup is confirmed", async () => {
    const f = await fixture({ permission: true })
    const input = { ...startInput("job_permission", "tf:job_permission:1:run"), workspace: f.worktree }
    const handle = await f.executor.start(input)
    const waiting = await waitFor(async () => {
      const observation = await f.executor.inspect({
        jobID: "job_permission", attempt: 1, runID: handle.runID, workspaceDirectory: f.worktree.directory,
      })
      return observation.state === "waiting" && observation.error?.code === "permission_pending"
        ? observation : undefined
    }, "workflow permission wait")
    expect(waiting.error?.code).toBe("permission_pending")
    const session = [...f.adapter().sessions.values()][0]!
    f.adapter().permission = false
    session.permissions = []
    await f.adapter().finish(session.id, "released", "complete", "Permission resolved.")
    await waitFor(async () => {
      const observation = await f.executor.inspect({
        jobID: "job_permission", attempt: 1, runID: handle.runID, workspaceDirectory: f.worktree.directory,
      })
      return observation.state === "completed" ? observation : undefined
    }, "permission resolved completion")

    f.adapter().hold = true
    const cancelInput = { ...startInput("job_cancel", "tf:job_cancel:1:run"), workspace: f.worktree }
    const cancelled = await f.executor.start(cancelInput)
    await waitFor(async () => {
      const observation = await f.executor.inspect({
        jobID: "job_cancel", attempt: 1, runID: cancelled.runID, workspaceDirectory: f.worktree.directory,
      })
      return observation.state === "running" ? observation : undefined
    }, "running workflow")
    await f.executor.cancel({
      jobID: "job_cancel", attempt: 1, runID: cancelled.runID, workspaceDirectory: f.worktree.directory,
    })
    const cancelledObservation = await waitFor(async () => {
      const observation = await f.executor.inspect({
        jobID: "job_cancel", attempt: 1, runID: cancelled.runID, workspaceDirectory: f.worktree.directory,
      })
      return observation.state === "cancelled" ? observation : undefined
    }, "confirmed workflow cancellation")
    expect(cancelledObservation).toMatchObject({ state: "cancelled", inactive: true })
  })

  it("recovers a stateless request lookup once, handles unknown admission, and isolates workspace state", async () => {
    const f = await fixture()
    const otherWorkspace = path.join(f.root, "worktrees", "issue-2")
    await mkdir(path.join(otherWorkspace, ".flowgraph", "workflows"), { recursive: true })
    await writeFile(path.join(otherWorkspace, ".flowgraph", "workflows", "development.yaml"), workflowYaml)
    const started = await f.executor.start({ ...startInput("job_recover", "tf:job_recover:1:run"), workspace: f.worktree })
    await waitFor(async () => {
      const observation = await f.executor.inspect({
        jobID: "job_recover", attempt: 1, runID: started.runID, workspaceDirectory: f.worktree.directory,
      })
      return observation.state === "completed" ? observation : undefined
    }, "recoverable completion")
    await f.provider.stop?.()
    const restarted = portableFlowgraphWorkflowFactory({
      runtimeOptions: { pollIntervalMs: 10, recoveryGraceMs: 10 },
      harness: (context) => new FakeWorkflowHarness(context),
    })({
      canonicalDirectory: f.canonical,
      directory: f.canonical,
      database: new ProjectDatabase("fixture-restart", 1, ":memory:"),
      logger: new MemoryLogger(),
    })
    cleaners.push(async () => await restarted.stop?.())
    const recovered = await restarted.executor.recover({
      jobID: "job_recover", attempt: 1, requestID: "tf:job_recover:1:run", workspace: f.worktree,
      workflowID: "development",
    })
    expect(recovered).toMatchObject({
      kind: "found",
      handle: { runID: started.runID, nativeID: started.runID },
    })
    const missing = await restarted.executor.recover({
      jobID: "job_unknown", attempt: 1, requestID: "tf:job_unknown:1:run", workspace: f.worktree,
      workflowID: "development",
    })
    expect(missing).toMatchObject({ kind: "not_admitted" })
    const hadHandle = await restarted.executor.recover({
      jobID: "job_unknown", attempt: 1, requestID: "tf:job_unknown:1:run", workspace: f.worktree,
      workflowID: "development", hadHandle: true,
    })
    expect(hadHandle).toMatchObject({ kind: "unknown" })

    const isolated = await restarted.executor.recover({
      jobID: "job_recover", attempt: 1, requestID: "tf:job_recover:1:run",
      workspace: workspace(otherWorkspace), workflowID: "development",
    })
    expect(isolated).toMatchObject({ kind: "not_admitted" })
  })

  it("rejects a direct results:none adapter for workflow execution instead of faking a workflow adapter", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-portable-workflow-direct-"))
    roots.push(root)
    process.env.XDG_STATE_HOME = path.join(root, "state")
    const canonical = path.join(root, "repo")
    const worktree = path.join(root, "worktrees", "issue-1")
    await mkdir(path.join(worktree, ".flowgraph", "workflows"), { recursive: true })
    await mkdir(canonical, { recursive: true })
    await writeFile(path.join(worktree, ".flowgraph", "workflows", "development.yaml"), workflowYaml)
    const db = new ProjectDatabase("fixture-direct", 1, ":memory:")
    cleaners.push(async () => db.close(true))
    const provider = portableFlowgraphWorkflowFactory({
      harness: (context) => {
        const harness = new FakeWorkflowHarness(context)
        return Object.assign(harness, {
          capabilities: {
            ...harness.capabilities,
            results: { mechanism: "none" as const, corrections: false },
          },
        })
      },
    })({
      canonicalDirectory: canonical, directory: canonical, database: db, logger: new MemoryLogger(),
    })
    cleaners.push(async () => await provider.stop?.())
    await expect(provider.executor.start({
      ...startInput("job_direct", "tf:job_direct:1:run"), workspace: workspace(worktree),
    })).rejects.toBeInstanceOf(PreAdmissionError)
    expect(await (provider.executor as typeof provider.executor & {
      preflight(name: string, directory?: string): Promise<{ ok: boolean }>
    }).preflight("development", worktree)).toMatchObject({ ok: false })
  })
})

describe("TaskfeedService portable workflow integration", () => {
  it("runs a workflow job through a host-supplied workflow harness to a settled local outcome", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-service-workflow-"))
    roots.push(root)
    process.env.XDG_STATE_HOME = path.join(root, "state")
    const canonical = path.join(root, "repo")
    await mkdir(canonical, { recursive: true })
    await writeFile(path.join(canonical, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: workflow
  name: development
scheduler:
  enabled: true
  poll_interval_seconds: 5
workspace:
  base_branch: main
  local_only: true
publication:
  enabled: false
`)
    const worktree = {
      directory: path.join(root, "worktrees", "issue-1"),
      branch: "taskfeed/issue-1-workflow",
      baseBranch: "main",
      baseSHA: "b".repeat(40),
      strategy: "git",
      createdAt: 1,
    }
    await mkdir(path.join(worktree.directory, ".flowgraph", "workflows"), { recursive: true })
    await writeFile(path.join(worktree.directory, ".flowgraph", "workflows", "development.yaml"), workflowYaml)
    await mkdir(path.join(canonical, ".flowgraph", "workflows"), { recursive: true })
    await writeFile(path.join(canonical, ".flowgraph", "workflows", "development.yaml"), workflowYaml)
    const intake: Intake = {
      issue: {
        key: "github:1#1", repository: "owner/repo", number: 1, title: "Workflow task",
        url: "https://github.com/owner/repo/issues/1",
      },
      authorization: { id: "comment:1", actor: "maintainer", at: 1 },
      priority: 1,
    }
    const backends = portableBackends({ workspace: worktree, intake })
    const harnesses: FakeWorkflowHarness[] = []
    const service = await TaskfeedService.create({
      host: portableHost({ directory: canonical, canonical, projectID: "portable-workflow", harness: "codex" }),
      agent: inMemoryAgent().bridge,
      backends: backends.factory,
      workflowHarness: (context) => {
        const harness = new FakeWorkflowHarness(context)
        harnesses.push(harness)
        return harness
      },
      logger: new MemoryLogger(),
    })
    cleaners.push(async () => await service.stop())
    await service.start()
    let snapshot = await service.snapshot()
    for (let attempt = 0; attempt < 300 && snapshot.jobs[0]?.phase !== "done"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      snapshot = await service.refreshNow()
    }
    expect(snapshot.jobs[0]).toMatchObject({
      phase: "done",
      outcome: "local",
      summary: "Workflow implementation completed.",
      runID: expect.any(String),
    })
    expect(harnesses.at(-1)?.prompts).toHaveLength(1)
    expect(harnesses.at(-1)?.prompts[0]?.text).toContain("Implement the portable runtime task")
  })
})
