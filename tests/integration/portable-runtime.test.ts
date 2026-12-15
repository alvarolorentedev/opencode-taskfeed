import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Intake } from "../../src/core/job.js"
import { PreAdmissionError } from "../../src/core/ports.js"
import type { Workspace } from "../../src/core/types.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { UnavailableWorkflowExecutor } from "../../src/runtime/workflow.js"
import type { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryLogger } from "../helpers/memory.js"
import { inMemoryAgent, portableBackends, portableHost } from "../fixtures/portable-host.js"

const roots: string[] = []
const services: TaskfeedService[] = []
const previousState = process.env.XDG_STATE_HOME

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop().catch(() => undefined)))
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-portable-"))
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
  const workspace: Workspace = {
    directory: path.join(root, "worktrees", "issue-1"),
    branch: "taskfeed/issue-1-portable",
    baseBranch: "main",
    baseSHA: "b".repeat(40),
    strategy: "git",
    createdAt: 1,
  }
  await mkdir(workspace.directory, { recursive: true })
  const intake: Intake = {
    issue: {
      key: "github:1#1", repository: "owner/repo", number: 1, title: "Portable task",
      url: "https://github.com/owner/repo/issues/1",
    },
    authorization: { id: "comment:1", actor: "maintainer", at: 1 },
    priority: 1,
  }
  const agent = inMemoryAgent({ summary: "Portable runtime finished." })
  const backends = portableBackends({ workspace, intake })
  const host = portableHost({
    directory: canonical, canonical, projectID: "portable-project",
    harness: "codex", globalConcurrency: 1,
  })
  const service = await TaskfeedService.create({
    host, agent: agent.bridge, backends: backends.factory, logger: new MemoryLogger(),
  })
  services.push(service)
  return { root, canonical: await realpath(canonical), workspace, intake, agent, backends, service }
}

describe("portable Taskfeed runtime", () => {
  it("runs one injected task to a settled local outcome without OpenCode", async () => {
    const f = await fixture()
    await f.service.start()

    let snapshot = await f.service.snapshot()
    for (let attempt = 0; attempt < 10 && snapshot.jobs[0]?.phase !== "done"; attempt++) {
      snapshot = await f.service.refreshNow()
    }

    expect(snapshot.config).toMatchObject({ status: "valid", repository: "owner/repo" })
    expect(snapshot.jobs).toHaveLength(1)
    const job = snapshot.jobs[0]!
    expect(job).toMatchObject({
      phase: "done",
      outcome: "local",
      summary: "Portable runtime finished.",
      branch: f.workspace.branch,
      workspaceDirectory: f.workspace.directory,
      sessionID: expect.stringMatching(/^ses_portable_/u),
    })
    expect(f.backends.prepared).toHaveLength(1)
    expect(f.agent.prompts).toHaveLength(1)
    expect(f.agent.prompts[0]).toMatchObject({
      jobID: job.jobID,
      attempt: 1,
      kind: "primary",
      text: "Implement the portable runtime task",
    })
    const session = f.agent.sessions.get(job.sessionID!)
    expect(session?.location.directory).toBe(f.workspace.directory)

    const db = (f.service as unknown as { db: ProjectDatabase }).db
    const stored = db.get(job.jobID)!
    expect(stored.ownership).toMatchObject({ harness: "codex", adapter: "agent" })
    expect(stored.handle).toMatchObject({
      sessionID: job.sessionID,
      nativeID: job.sessionID,
    })
  })

  it("fails closed when a workflow execution is requested without a workflow provider", async () => {
    const executor = new UnavailableWorkflowExecutor()
    expect(await executor.preflight()).toMatchObject({ ok: false })
    await expect(executor.start()).rejects.toBeInstanceOf(PreAdmissionError)
    expect(await executor.inspect({ jobID: "job", runID: "run-1" })).toMatchObject({
      state: "blocked",
      error: { code: "workflow_unavailable" },
    })
    expect(await executor.cancel()).toEqual({ confirmed: false })
    expect(await executor.recover()).toMatchObject({ kind: "unknown" })
  })
})
