import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, describe, expect, it } from "vitest"
import { createTaskfeedMcpServer } from "../../src/codex/mcp-server.js"
import { createJob, type Job } from "../../src/core/job.js"
import { projectJob } from "../../src/runtime/projection.js"
import type { TaskfeedService } from "../../src/runtime/service.js"
import type { OrphanAssessmentView, TaskfeedOperation, TaskfeedSnapshot } from "../../src/ui/contracts.js"
import { MemoryLogger } from "../helpers/memory.js"
import { fixtureChange as change } from "../helpers/job.js"
import { writeFakeCodex } from "../fixtures/fake-codex.js"

const roots: string[] = []
const clients: Client[] = []
const runtimes: Array<{ shutdown(): Promise<void>; server: { close(): Promise<void> } }> = []
const previousState = process.env.XDG_STATE_HOME
const previousCodexHome = process.env.CODEX_HOME
const previousFakeState = process.env.FAKE_CODEX_STATE

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined)
  for (const runtime of runtimes.splice(0)) {
    await runtime.server.close().catch(() => undefined)
    await runtime.shutdown().catch(() => undefined)
  }
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = previousCodexHome
  if (previousFakeState === undefined) delete process.env.FAKE_CODEX_STATE
  else process.env.FAKE_CODEX_STATE = previousFakeState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function connect(options: Parameters<typeof createTaskfeedMcpServer>[0]) {
  const runtime = createTaskfeedMcpServer(options)
  runtimes.push(runtime)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "taskfeed-test", version: "1.0.0" })
  clients.push(client)
  await runtime.server.connect(serverTransport)
  await client.connect(clientTransport)
  return { runtime, client }
}

function parse(result: any): any {
  const text = result.content?.find((item: any) => item.type === "text")?.text
  try { return JSON.parse(text) } catch { return text }
}

describe("Codex MCP server surface", () => {
  it("serves tools only with read-only status and destructive controls marked", async () => {
    const { client } = await connect({
      resolveContext: async () => ({ project: "/fake/project", codex: "/bin/true", codexHome: "/tmp" }),
      createService: async () => ({}) as TaskfeedService,
    })
    const capabilities = client.getServerCapabilities()
    expect(capabilities?.tools).toBeDefined()
    expect(capabilities?.resources).toBeUndefined()
    expect(capabilities?.prompts).toBeUndefined()
    const listed = await client.listTools()
    const names = listed.tools.map((tool) => tool.name).sort()
    expect(names).toEqual([
      "taskfeed_adopt_candidate", "taskfeed_cancel", "taskfeed_delete", "taskfeed_enqueue",
      "taskfeed_pause", "taskfeed_recover_orphan", "taskfeed_refresh", "taskfeed_resume",
      "taskfeed_retry", "taskfeed_status",
    ])
    expect(listed.tools.find((tool) => tool.name === "taskfeed_status")?.annotations).toMatchObject({
      readOnlyHint: true, destructiveHint: false,
    })
    expect(listed.tools.find((tool) => tool.name === "taskfeed_delete")?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: true,
    })
    expect(listed.tools.find((tool) => tool.name === "taskfeed_recover_orphan")?.annotations).toMatchObject({
      readOnlyHint: false, destructiveHint: true,
    })
    for (const tool of listed.tools) {
      expect(Object.keys(tool.inputSchema?.properties ?? {})).not.toContain("projectPath")
      expect(Object.keys(tool.inputSchema?.properties ?? {})).not.toContain("cwd")
    }
  })

  it("rejects missing Codex project metadata before starting a service", async () => {
    let created = 0
    const { client } = await connect({
      createService: async () => { created++; return {} as TaskfeedService },
    })
    const result = await client.callTool({ name: "taskfeed_status", arguments: {} })
    expect(result.isError).toBe(true)
    expect(parse(result).error).toMatch(/could not verify the open project/u)
    expect(created).toBe(0)
  })

  it("starts one lazy service per canonical project and stops it with the host without spawning Codex", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-mcp-"))
    roots.push(root)
    const project = path.join(root, "project")
    const codexHome = path.join(root, "codex-home")
    await mkdir(project, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    await writeFile(path.join(project, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: false
workspace:
  base_branch: main
  local_only: true
publication:
  enabled: false
`)
    process.env.XDG_STATE_HOME = path.join(root, "state")
    process.env.CODEX_HOME = codexHome
    const fake = writeFakeCodex(root)
    process.env.FAKE_CODEX_STATE = fake.stateDir
    const { client, runtime } = await connect(undefined)
    const meta = {
      "codex/sandbox-state": { sandboxCwd: await realpath(project) },
      "codex/sandbox-launcher": { codexExecutable: fake.binary },
    }
    const first = await client.callTool({ name: "taskfeed_status", arguments: {}, _meta: meta })
    expect(first.isError).not.toBe(true)
    const payload = parse(first)
    expect(payload.ok).toBe(true)
    expect(payload.status).toContain("Taskfeed")
    expect(payload.status).toContain("owner/repo")
    expect(existsSync(path.join(root, "state", "opencode-taskfeed", "v4.sqlite"))).toBe(true)
    // Status must not start the Codex app server or the FlowGraph workflow engine.
    expect(fake.log()).toHaveLength(0)
    expect(Object.keys(fake.threads())).toHaveLength(0)

    const second = await client.callTool({ name: "taskfeed_status", arguments: {}, _meta: meta })
    expect(second.isError).not.toBe(true)

    const paused = await client.callTool({ name: "taskfeed_pause", arguments: {}, _meta: meta })
    expect(paused.isError).not.toBe(true)
    expect(parse(paused).result).toContain("paused")

    await runtime.shutdown()
    const after = await client.callTool({ name: "taskfeed_status", arguments: {}, _meta: meta })
    expect(after.isError).toBe(true)
    expect(parse(after).error).toMatch(/shutting down/u)
  })
})

describe("Codex MCP controls and redaction", () => {
  function job(): Job {
    const base = createJob({
      issue: { key: "github:1#41", repository: "owner/repo", number: 41, title: "MCP job",
        url: "https://github.com/owner/repo/issues/41" },
      authorization: { id: "comment:41", actor: "owner", at: 1, command: { actorID: "10", bodyHash: "h" } }, priority: 1,
    }, { id: "job-41", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: true })
    return change(base, 2, { phase: "executing", attempt: 1, started: 2,
      workspace: { directory: "/tmp/worktree", branch: "task/41", baseBranch: "main", baseSHA: "b".repeat(40),
        strategy: "git", createdAt: 1 },
      request: { id: "request", prompt: "x", dispatched: true }, handle: { sessionID: "ses_1" },
      health: { kind: "unknown", code: "unknown", message: "waiting" } })
  }

  function doneJob(): Job {
    const base = createJob({
      issue: { key: "github:1#42", repository: "owner/repo", number: 42, title: "Settled MCP job",
        url: "https://github.com/owner/repo/issues/42" },
      authorization: { id: "comment:42", actor: "owner", at: 1, command: { actorID: "10", bodyHash: "h" } }, priority: 1,
    }, { id: "job-42", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: false })
    return change(base, 2, { phase: "done", outcome: "local" })
  }

  function fakeService() {
    const calls: string[] = []
    const value = job()
    const snapshot: TaskfeedSnapshot = {
      stateVersion: 2,
      plugin: { name: "taskfeed", version: "test" },
      project: { id: "p", canonical: "/repo", directory: "/repo" },
      config: { status: "valid", path: "/repo/.taskfeed.yaml", repository: "owner/repo",
        execution: { type: "agent", name: "build" },
        error: "Authorization: Bearer ghp_123456789012345678901234567890123456" },
      scheduler: { enabled: true, paused: false, leader: true, ready: true, concurrency: 1, running: 0,
        globalUsed: 0, globalLimit: 1, globalAmbiguous: 0, capacityAvailable: true,
        pollIntervalSeconds: 60, lastPollAt: null, lastSuccessfulPollAt: null, lastError: null },
      jobs: [projectJob(value), projectJob(doneJob())],
    }
    const operation = (message: string): TaskfeedOperation => ({ outcome: "succeeded", message, snapshot })
    const service = {
      async stop() { calls.push("stop") },
      async requireCommandOwner() { calls.push("requireCommandOwner") },
      async snapshotStrict() { calls.push("snapshot"); return snapshot },
      async setPaused(paused: boolean) { calls.push(`pause:${paused}`); return snapshot },
      async refreshNow() { calls.push("refresh"); return snapshot },
      async deleteJob(input: unknown) { calls.push(`delete:${JSON.stringify(input)}`); return operation("deleted") },
      async recoverOrphan(input: unknown) { calls.push(`recover:${JSON.stringify(input)}`); return operation("recovered") },
      async assessOrphan(input: { jobID: string }): Promise<OrphanAssessmentView> {
        calls.push(`assess:${input.jobID}`)
        return { jobID: input.jobID, revision: value.revision, outcome: "attestation_required",
          message: "checked", evidence: "evidence", warning: "Duplicate-execution warning." }
      },
    } as unknown as TaskfeedService
    return { service, calls, snapshot }
  }

  async function controlServer() {
    const fake = fakeService()
    const runtime = createTaskfeedMcpServer({
      resolveContext: async () => ({ project: "/fake/project", codex: "/bin/true", codexHome: "/tmp" }),
      createService: async () => fake.service,
      logger: new MemoryLogger(),
    })
    runtimes.push(runtime)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "taskfeed-control-test", version: "1.0.0" })
    clients.push(client)
    await runtime.server.connect(serverTransport)
    await client.connect(clientTransport)
    return { client, calls: fake.calls }
  }

  it("redacts secrets in status output", async () => {
    const { client } = await controlServer()
    const result = await client.callTool({ name: "taskfeed_status", arguments: {} })
    const text = JSON.stringify(parse(result))
    expect(text).not.toContain("ghp_123456789012345678901234567890123456")
    expect(text).toContain("[redacted]")
  })

  it("preserves delete preflight and explicit confirmation semantics", async () => {
    const { client, calls } = await controlServer()
    const preflight = await client.callTool({ name: "taskfeed_delete", arguments: { issueNumber: 42 } })
    expect(preflight.isError).not.toBe(true)
    expect(parse(preflight).result).toContain("--confirm job-42")
    expect(calls).not.toContain(expect.stringContaining("delete:"))

    const unconfirmed = await client.callTool({ name: "taskfeed_delete", arguments: { jobID: "job-42" } })
    expect(unconfirmed.isError).toBe(true)
    expect(calls).not.toContain(expect.stringContaining("delete:"))

    const confirmed = await client.callTool({ name: "taskfeed_delete", arguments: { jobID: "job-42", confirm: true } })
    expect(confirmed.isError).not.toBe(true)
    expect(calls).toContain('requireCommandOwner')
    expect(calls).toContain('delete:{"jobID":"job-42","confirm":true}')
  })

  it("preserves orphan preflight, bound confirmation and reasoned attestation", async () => {
    const { client, calls } = await controlServer()
    const preflight = await client.callTool({ name: "taskfeed_recover_orphan", arguments: { issueNumber: 41 } })
    expect(preflight.isError).not.toBe(true)
    expect(parse(preflight).result).toContain("--attest job-41")
    expect(calls).toContain("assess:job-41")
    expect(calls).not.toContain(expect.stringContaining("recover:"))

    const missingReason = await client.callTool({ name: "taskfeed_recover_orphan", arguments: { jobID: "job-41", attest: true } })
    expect(missingReason.isError).toBe(true)
    expect(calls).not.toContain(expect.stringContaining("recover:"))

    const attest = await client.callTool({
      name: "taskfeed_recover_orphan",
      arguments: { jobID: "job-41", attest: true, reason: "operator checked the host token: ghp_123456789012345678901234567890123456" },
    })
    expect(attest.isError).not.toBe(true)
    expect(calls).toContain('requireCommandOwner')
    expect(calls.some((call) => call.startsWith('recover:{"jobID":"job-41","mode":"attest"'))).toBe(true)
    expect(JSON.stringify(parse(attest))).not.toContain("ghp_123456789012345678901234567890123456")
  })

  it("preserves pause and reject malformed adopt-candidate input", async () => {
    const { client, calls } = await controlServer()
    const pause = await client.callTool({ name: "taskfeed_pause", arguments: {} })
    expect(pause.isError).not.toBe(true)
    expect(calls).toContain("pause:true")
    const invalid = await client.callTool({
      name: "taskfeed_adopt_candidate",
      arguments: { issueNumber: 41, expectedHeadSHA: "not-a-sha", candidateSHA: "a".repeat(40) },
    })
    expect(invalid.isError).toBe(true)
  })
})
