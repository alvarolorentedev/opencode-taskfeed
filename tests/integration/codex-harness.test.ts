import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Intake } from "../../src/core/job.js"
import type { Workspace } from "../../src/core/types.js"
import { portableFlowgraphWorkflowFactory } from "../../src/executors/flowgraph/portable.js"
import type { NativeHarnessSource } from "../../src/executors/native/harness.js"
import { HarnessExecutor } from "../../src/executors/native/harness.js"
import { codexHost } from "../../src/codex/host.js"
import { createCodexHarnessSource } from "../../src/codex/harness.js"
import { createCodexWorkflowHarness } from "../../src/codex/workflow-harness.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryLogger } from "../helpers/memory.js"
import { writeFakeCodex } from "../fixtures/fake-codex.js"
import { inMemoryAgent, portableBackends, portableHost } from "../fixtures/portable-host.js"

const roots: string[] = []
const services: TaskfeedService[] = []
const cleaners: Array<() => Promise<void>> = []
const previousState = process.env.XDG_STATE_HOME
const previousFakeState = process.env.FAKE_CODEX_STATE
const previousCodexHome = process.env.CODEX_HOME

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop().catch(() => undefined)))
  for (const clean of cleaners.splice(0).reverse()) await clean().catch(() => undefined)
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  if (previousFakeState === undefined) delete process.env.FAKE_CODEX_STATE
  else process.env.FAKE_CODEX_STATE = previousFakeState
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = previousCodexHome
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function agentProfile(worktree: string, name = "build") {
  await mkdir(path.join(worktree, ".codex", "agents"), { recursive: true })
  await writeFile(path.join(worktree, ".codex", "agents", `${name}.toml`),
    `name = "${name}"\ndescription = "Taskfeed Codex worker"\nmodel_reasoning_effort = "medium"\ndeveloper_instructions = "Implement the task and report completion."\n`)
}

async function config(root: string, options: { agent?: string; concurrency?: number; global?: number } = {}) {
  const canonical = path.join(root, "repo")
  await mkdir(canonical, { recursive: true })
  await writeFile(path.join(canonical, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: ${options.agent ?? "build"}
scheduler:
  enabled: true
  concurrency: ${options.concurrency ?? 1}
  poll_interval_seconds: 5
workspace:
  base_branch: main
  local_only: true
publication:
  enabled: false
`)
  const codexHome = path.join(root, "codex-home")
  await mkdir(codexHome, { recursive: true })
  process.env.XDG_STATE_HOME = path.join(root, "state")
  const fake = writeFakeCodex(root)
  process.env.FAKE_CODEX_STATE = fake.stateDir
  process.env.CODEX_HOME = codexHome
  return { canonical: await realpath(canonical), codexHome: await realpath(codexHome), fake }
}

function intake(number: number): Intake {
  return {
    issue: {
      key: `github:1#${number}`, repository: "owner/repo", number, title: `Codex task ${number}`,
      url: `https://github.com/owner/repo/issues/${number}`,
    },
    authorization: { id: `comment:${number}`, actor: "maintainer", at: 1 },
    priority: 1,
  }
}

function workspace(directory: string, number = 1): Workspace {
  return {
    directory, branch: `taskfeed/issue-${number}`, baseBranch: "main",
    baseSHA: "b".repeat(40), strategy: "git", createdAt: 1,
  }
}

async function waitFor<T>(label: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) { last = error }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${String(last)}` : ""}`)
}

describe("native Codex harness integration", () => {
  it("runs a GitHub issue through Taskfeed agent mode with restricted Codex permissions and no workflow engine", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-agent-"))
    roots.push(root)
    const f = await config(root)
    const worktree = path.join(root, "worktrees", "issue-1")
    await agentProfile(f.canonical)
    await agentProfile(worktree)
    const ws = workspace(worktree)
    const task = intake(1)
    const backends = portableBackends({ workspace: ws, intake: task })
    f.fake.setControl({ mode: "complete", summary: "Codex implemented issue #1." })
    const service = await TaskfeedService.create({
      host: codexHost({ directory: f.canonical, canonical: f.canonical, projectID: "codex-agent-test", globalConcurrency: 1 }),
      harness: createCodexHarnessSource({
        codex: f.fake.binary, codexHome: f.codexHome, canonicalDirectory: f.canonical,
        env: { FAKE_CODEX_STATE: f.fake.stateDir },
      }),
      backends: backends.factory,
      logger: new MemoryLogger(),
    })
    services.push(service)
    await service.start()
    let snapshot = await service.snapshot()
    for (let attempt = 0; attempt < 300 && snapshot.jobs[0]?.phase !== "done"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      snapshot = await service.refreshNow()
    }
    expect(snapshot.jobs[0]).toMatchObject({
      phase: "done", outcome: "local", summary: "Codex implemented issue #1.",
      workspaceDirectory: worktree,
    })
    expect(backends.prepared).toHaveLength(1)
    const db = (service as unknown as { db: ProjectDatabase }).db
    const stored = db.get(snapshot.jobs[0]!.jobID)!
    expect(stored.ownership).toMatchObject({ harness: "codex", adapter: "agent" })

    const requests = f.fake.log().filter((entry) => entry.kind === "request")
    const thread = requests.find((entry) => entry.method === "thread/start")!
    expect(thread.params).toMatchObject({
      cwd: worktree,
      permissions: "flowgraph_worker",
      approvalPolicy: "on-request",
      disabledPluginIds: ["taskfeed@taskfeed-alpha"],
      config: {
        features: { apps: false, plugins: false, hooks: false, memories: false, multi_agent: false },
        agents: { enabled: false },
        web_search: "disabled",
        mcp_servers: {},
      },
    })
    expect(thread.params.config.permissions.flowgraph_worker.network).toEqual({ enabled: false })
    expect(thread.params.config.permissions.flowgraph_worker.filesystem[worktree]).toBe("write")
    expect(Object.values(thread.params.config.permissions.flowgraph_worker.filesystem)).toContain("deny")
    const turn = requests.find((entry) => entry.method === "turn/start")!
    expect(turn.params).toMatchObject({ permissions: "flowgraph_worker", approvalPolicy: "on-request" })
    expect(turn.params.input[0].text).toBe("Implement the portable runtime task")
    expect(requests.some((entry) => entry.method === "thread/start" && entry.params.cwd === f.canonical)).toBe(false)
  })

  it("continues rework on the same native thread without creating another session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-rework-"))
    roots.push(root)
    const f = await config(root)
    const worktree = path.join(root, "worktrees", "issue-1")
    await agentProfile(worktree)
    f.fake.setControl({
      sequence: [
        { mode: "complete", summary: "First implementation completed." },
        { mode: "complete", summary: "Rework completed on the same thread." },
      ],
    })
    const source: NativeHarnessSource = createCodexHarnessSource({
      codex: f.fake.binary, codexHome: f.codexHome, canonicalDirectory: f.canonical,
      env: { FAKE_CODEX_STATE: f.fake.stateDir },
    })
    const executor = new HarnessExecutor(source)
    cleaners.push(async () => await executor.close?.())
    const ws = workspace(worktree)
    expect(await executor.preflight("build", worktree)).toEqual({ ok: true })
    const handle = await executor.start({
      jobID: "job_rework", task: { number: 1, title: "Rework" }, workspace: ws,
      execution: { type: "agent", name: "build" }, prompt: "Implement the issue", attempt: 1, requestID: "msg_first",
    })
    const inspect = async (promptMessageID: string) => await executor.inspect({
      jobID: "job_rework", attempt: 1, workspaceDirectory: worktree, sessionID: handle.sessionID, promptMessageID,
    })
    await waitFor("first turn completion", async () => (await inspect("msg_first")).state === "completed")
    const continued = await executor.continue({
      jobID: "job_rework", task: { number: 1, title: "Rework" }, workspace: ws,
      sessionID: handle.sessionID, prompt: "Apply the review corrections", attempt: 2, requestID: "msg_rework",
    })
    expect(continued.sessionID).toBe(handle.sessionID)
    const reworked = await waitFor("rework completion", async () => {
      const observation = await inspect("msg_rework")
      return observation.state === "completed" ? observation : undefined
    })
    expect(reworked).toMatchObject({ state: "completed", summary: "Rework completed on the same thread." })
    const threads = Object.values(f.fake.threads())
    expect(threads).toHaveLength(1)
    expect(threads[0].turns).toHaveLength(2)
    expect(threads[0]!.turns.map((turn: any) => turn.clientUserMessageId)).toEqual(["msg_first", "msg_rework"])
    expect(threads[0]!.turns[1].items[0].text).toBe("Rework completed on the same thread.")
    const turnStarts = f.fake.log().filter((entry) => entry.kind === "request" && entry.method === "turn/start")
    expect(turnStarts.map((entry) => entry.params.input[0].text)).toEqual(["Implement the issue", "Apply the review corrections"])
  })

  it("waits for native permission without approving it, then cancels with confirmed cleanup", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-permission-"))
    roots.push(root)
    const f = await config(root)
    const worktree = path.join(root, "worktrees", "issue-1")
    await agentProfile(worktree)
    f.fake.setControl({ mode: "permission", command: "pnpm test" })
    const source: NativeHarnessSource = createCodexHarnessSource({
      codex: f.fake.binary, codexHome: f.codexHome, canonicalDirectory: f.canonical,
      env: { FAKE_CODEX_STATE: f.fake.stateDir },
    })
    const executor = new HarnessExecutor(source)
    cleaners.push(async () => await executor.close?.())
    const handle = await executor.start({
      jobID: "job_permission", task: { number: 1, title: "Permission" }, workspace: workspace(worktree),
      execution: { type: "agent", name: "build" }, prompt: "Run tests", attempt: 1, requestID: "msg_permission",
    })
    const waiting = await waitFor("permission wait", async () => {
      const observation = await executor.inspect({
        jobID: "job_permission", attempt: 1, workspaceDirectory: worktree,
        sessionID: handle.sessionID, promptMessageID: "msg_permission",
      })
      return observation.state === "waiting" && observation.error?.code === "permission_pending" ? observation : undefined
    })
    expect(waiting.pendingPermission).toMatchObject({ action: "item/commandExecution/requestApproval" })
    const responses = f.fake.log().filter((entry) => entry.kind === "client-response")
    expect(responses).toHaveLength(0)

    const cancelled = await waitFor("confirmed cancellation", async () => {
      const result = await executor.cancel({
        jobID: "job_permission", attempt: 1, workspaceDirectory: worktree, sessionID: handle.sessionID,
      })
      if (result.confirmed) return result
      return undefined
    })
    expect(cancelled.confirmed).toBe(true)
    const after = await executor.inspect({
      jobID: "job_permission", attempt: 1, workspaceDirectory: worktree,
      sessionID: handle.sessionID, promptMessageID: "msg_permission",
    })
    expect(after).toMatchObject({ state: "failed", inactive: true, error: { code: "interrupted" } })
    const log = f.fake.log()
    expect(log.filter((entry) => entry.kind === "client-response" && entry.result !== null)).toHaveLength(0)
    expect(log.some((entry) => entry.kind === "client-response" && entry.error?.message.includes("cancelled"))).toBe(true)
  })

  it("rejects an unavailable Codex adapter source without starting work", async () => {
    const source: NativeHarnessSource = createCodexHarnessSource({
      codex: "/missing/codex", codexHome: "/missing/codex-home", canonicalDirectory: "/tmp",
    })
    const executor = new HarnessExecutor(source)
    expect(await executor.preflight("build", "/tmp/missing-worktree")).toMatchObject({ ok: false })
    await expect(executor.start({
      jobID: "job_missing", task: { number: 1, title: "Missing" }, workspace: workspace("/tmp/missing-worktree"),
      execution: { type: "agent", name: "build" }, prompt: "Do work", attempt: 1, requestID: "msg_missing",
    })).rejects.toThrow(/Codex harness|native harness adapter is unavailable/u)
  })
})

describe("portable Codex workflow mode", () => {
  const workflowYaml = `version: 1
name: development
entry: implement
limits:
  max_steps: 4
  timeout_seconds: 60
  node_timeout_seconds: 30
  max_result_retries: 2
  max_recovery_attempts: 1
nodes:
  implement:
    agent: worker
    routes:
      complete: complete
      fail: fail
`

  async function workflowFixture(control: Parameters<ReturnType<typeof writeFakeCodex>["setControl"]>[0]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-workflow-"))
    roots.push(root)
    const canonical = path.join(root, "repo")
    const worktree = path.join(root, "worktrees", "issue-1")
    const codexHome = path.join(root, "codex-home")
    await mkdir(path.join(worktree, ".flowgraph"), { recursive: true })
    await mkdir(canonical, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await mkdir(path.join(canonical, ".flowgraph"), { recursive: true })
    await writeFile(path.join(worktree, ".flowgraph", "development.yaml"), workflowYaml)
    await writeFile(path.join(canonical, ".flowgraph", "development.yaml"), workflowYaml)
    await agentProfile(worktree, "worker")
    await agentProfile(canonical, "worker")
    process.env.XDG_STATE_HOME = path.join(root, "state")
    const fake = writeFakeCodex(root)
    process.env.FAKE_CODEX_STATE = fake.stateDir
    fake.setControl(control)
    const db = new ProjectDatabase("fixture", 1, ":memory:")
    cleaners.push(async () => db.close(true))
    const canonicalReal = await realpath(canonical)
    const codexHomeReal = await realpath(codexHome)
    const provider = portableFlowgraphWorkflowFactory({
      runtimeOptions: { pollIntervalMs: 10, recoveryGraceMs: 10 },
      harness: async (context) => await createCodexWorkflowHarness({
        workspace: context.project.directory,
        canonicalDirectory: canonicalReal,
        codex: fake.binary,
        codexHome: codexHomeReal,
        env: { FAKE_CODEX_STATE: fake.stateDir },
        context,
      }),
    })({
      canonicalDirectory: canonicalReal,
      directory: canonicalReal,
      database: db,
      logger: new MemoryLogger(),
    })
    cleaners.push(async () => await provider.stop?.())
    const ws = workspace(worktree)
    return { root, canonical: canonicalReal, worktree, fake, provider, ws }
  }

  function startInput(f: { ws: Workspace }, requestID = "tf:job_workflow:1:run") {
    return {
      jobID: "job_workflow", task: { number: 1, title: "Workflow" }, workspace: f.ws,
      execution: { type: "workflow" as const, name: "development" }, prompt: "Implement the workflow objective",
      attempt: 1, requestID,
    }
  }

  it("runs a FlowGraph workflow through the Codex structured-result wrapper", async () => {
    const f = await workflowFixture({
      mode: "complete",
      result: { outcome: "complete", summary: "Codex workflow completed.", feedback: "", evidence: [] },
    })
    const handle = await f.provider.executor.start(startInput(f))
    const completed = await waitFor("Codex workflow completion", async () => {
      const observation = await f.provider.executor.inspect({
        jobID: "job_workflow", attempt: 1, runID: handle.runID, workspaceDirectory: f.worktree,
      })
      return observation.state === "completed" ? observation : undefined
    })
    expect(completed).toMatchObject({ state: "completed", summary: "Codex workflow completed." })
    const turnStarts = f.fake.log().filter((entry) => entry.kind === "request" && entry.method === "turn/start")
    expect(turnStarts).toHaveLength(1)
    expect(turnStarts[0]!.params.input[0].text).toContain("Return only a JSON object")
    expect(turnStarts[0]!.params.input[0].text).toContain("Use one declared outcome: complete, fail")
    expect(turnStarts[0]!.params).toMatchObject({ permissions: "flowgraph_worker", approvalPolicy: "on-request" })
  })

  it("requests a same-session correction after invalid JSON and completes with the valid result", async () => {
    const f = await workflowFixture({
      sequence: [
        { mode: "invalid-json" },
        { mode: "complete", result: { outcome: "complete", summary: "Corrected Codex result.", feedback: "", evidence: [] } },
      ],
    })
    const handle = await f.provider.executor.start(startInput(f))
    const completed = await waitFor("corrected Codex workflow completion", async () => {
      const observation = await f.provider.executor.inspect({
        jobID: "job_workflow", attempt: 1, runID: handle.runID, workspaceDirectory: f.worktree,
      })
      return observation.state === "completed" ? observation : undefined
    })
    expect(completed).toMatchObject({ state: "completed", summary: "Corrected Codex result." })
    const turnStarts = f.fake.log().filter((entry) => entry.kind === "request" && entry.method === "turn/start")
    expect(turnStarts).toHaveLength(2)
    expect(turnStarts[0]!.params).toMatchObject({ permissions: "flowgraph_worker", approvalPolicy: "on-request" })
    expect(turnStarts[1]!.params).toMatchObject({ permissions: "flowgraph_correction", approvalPolicy: "never" })
    expect(turnStarts[0]!.params.threadId).toBe(turnStarts[1]!.params.threadId)
    expect(turnStarts[1]!.params.input[0].text).toContain("did not submit a valid structured result")
    expect(Object.values(f.fake.threads())).toHaveLength(1)
  })
})

describe("Codex host restart and shared SQLite coordination", () => {
  it("recovers the same thread and exact submission after a host shutdown mid-run", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-restart-"))
    roots.push(root)
    const f = await config(root)
    const worktree = path.join(root, "worktrees", "issue-1")
    await agentProfile(f.canonical)
    await agentProfile(worktree)
    const ws = workspace(worktree)
    const task = intake(1)
    const backends = portableBackends({ workspace: ws, intake: task })
    f.fake.setControl({ mode: "hold" })
    const create = async () => await TaskfeedService.create({
      host: codexHost({ directory: f.canonical, canonical: f.canonical, projectID: "codex-restart", globalConcurrency: 1 }),
      harness: createCodexHarnessSource({
        codex: f.fake.binary, codexHome: f.codexHome, canonicalDirectory: f.canonical,
        env: { FAKE_CODEX_STATE: f.fake.stateDir },
      }),
      backends: backends.factory,
      logger: new MemoryLogger(),
    })
    const first = await create()
    services.push(first)
    await first.start()
    let snapshot = await first.snapshot()
    for (let attempt = 0; attempt < 300 && snapshot.jobs[0]?.phase !== "executing"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      snapshot = await first.refreshNow()
    }
    const executing = snapshot.jobs[0]!
    expect(executing.phase).toBe("executing")
    await waitFor("turn started", () => f.fake.log().some((entry) => entry.kind === "request" && entry.method === "turn/start"))
    const sessionID = executing.sessionID
    expect(sessionID).toEqual(expect.any(String))
    const firstDb = (first as unknown as { db: ProjectDatabase }).db
    const requestID = firstDb.get(executing.jobID)!.request!.id
    await first.stop()
    services.splice(services.indexOf(first), 1)

    f.fake.setControl({ completeOnRead: true, summary: "Recovered after Codex restart." })
    const second = await create()
    services.push(second)
    await second.start()
    snapshot = await second.snapshot()
    for (let attempt = 0; attempt < 300 && snapshot.jobs[0]?.phase !== "done"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      snapshot = await second.refreshNow()
    }
    expect(snapshot.jobs[0]).toMatchObject({
      phase: "done", outcome: "local", sessionID, summary: "Recovered after Codex restart.",
    })
    const threads = Object.values(f.fake.threads())
    expect(threads).toHaveLength(1)
    expect(threads[0]!.turns).toHaveLength(1)
    const turnStarts = f.fake.log().filter((entry) => entry.kind === "request" && entry.method === "turn/start")
    expect(turnStarts).toHaveLength(1)
    expect(turnStarts[0]!.params.clientUserMessageId).toBe(requestID)
  })

  it("shares one SQLite database and capacity between OpenCode and Codex hosts without duplicate execution", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-shared-"))
    roots.push(root)
    const f = await config(root, { agent: "shared-agent", concurrency: 2 })
    const workspace1 = path.join(root, "worktrees", "issue-1")
    const workspace2 = path.join(root, "worktrees", "issue-2")
    await agentProfile(f.canonical, "shared-agent")
    await agentProfile(workspace1, "shared-agent")
    await agentProfile(workspace2, "shared-agent")
    const tasks = [intake(1), intake(2)]
    const workspaces = new Map([
      ["github:1#1", workspace(workspace1, 1)],
      ["github:1#2", workspace(workspace2, 2)],
    ])
    const backendsFor = () => portableBackends({
      workspace: workspace(workspace1, 1),
      intakes: tasks,
      workspaceFor: (job) => workspaces.get(job.issue.key)!,
    }).factory
    f.fake.setControl({ mode: "complete", summary: "Codex completed the shared job." })
    const opencode = inMemoryAgent({ summary: "OpenCode completed the shared job.", agents: ["shared-agent"] })
    const openCodeService = await TaskfeedService.create({
      host: portableHost({ directory: f.canonical, canonical: f.canonical, projectID: "shared-opencode", harness: "opencode", globalConcurrency: 1 }),
      agent: opencode.bridge,
      backends: backendsFor(),
      logger: new MemoryLogger(),
    })
    const codexService = await TaskfeedService.create({
      host: codexHost({ directory: f.canonical, canonical: f.canonical, projectID: "shared-codex", globalConcurrency: 1 }),
      harness: createCodexHarnessSource({
        codex: f.fake.binary, codexHome: f.codexHome, canonicalDirectory: f.canonical,
        env: { FAKE_CODEX_STATE: f.fake.stateDir },
      }),
      backends: backendsFor(),
      logger: new MemoryLogger(),
    })
    services.push(openCodeService, codexService)
    await openCodeService.start()
    await codexService.start()
    let maxExecuting = 0
    let snapshot = await openCodeService.snapshot()
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      snapshot = await openCodeService.refreshNow()
      maxExecuting = Math.max(maxExecuting, snapshot.jobs.filter((job) => job.phase === "executing").length)
      if (snapshot.jobs.length >= 2 && snapshot.jobs.every((job) => job.phase === "done")) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(snapshot.jobs).toHaveLength(2)
    expect(snapshot.jobs.every((job) => job.phase === "done")).toBe(true)
    expect(maxExecuting).toBeLessThanOrEqual(1)
    const codexThreads = Object.values(f.fake.threads())
    const turnStarts = f.fake.log().filter((entry) => entry.kind === "request" && entry.method === "turn/start")
    expect(turnStarts).toHaveLength(codexThreads.length)
    expect(opencode.prompts.length + turnStarts.length).toBe(2)
    const sharedDb = (codexService as unknown as { db: ProjectDatabase }).db
    const stored = sharedDb.jobs()
    expect(stored).toHaveLength(2)
    for (const job of stored) {
      expect(["opencode", "codex"]).toContain(job.ownership?.harness ?? "")
    }
    const submissions = [
      ...opencode.prompts.map((prompt) => prompt.requestID),
      ...turnStarts.map((turn) => turn.params.clientUserMessageId),
    ]
    expect(new Set(submissions).size).toBe(2)
  })
})
