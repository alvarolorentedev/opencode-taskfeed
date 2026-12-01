import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import type { LoadedConfig } from "../../src/config/load.js"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import type { Executor as ExecutorPort, WorkspaceProvider } from "../../src/core/ports.js"
import type { ExecutionObservation, Workspace as WorkspaceInfo } from "../../src/core/types.js"
import { TaskfeedEngine } from "../../src/runtime/engine.js"
import type { BackendsProvider, ReadyBackends } from "../../src/runtime/backends.js"
import { CapacityManager } from "../../src/storage/capacity.js"
import { ProjectStore } from "../../src/storage/jobs.js"
import { MemoryKV } from "../helpers/memory.js"
import { FileMutex } from "../../src/storage/locks.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { GitHubClient } from "../../src/sources/github/client.js"
import { GitHubPublisher } from "../../src/workspaces/publication.js"
import { NodeCommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"

const exec = promisify(execFile)
const enabled = process.env.RUN_REAL_GITHUB === "1"
const repository = process.env.TASKFEED_TEST_REPOSITORY
const allowlist = new Set((process.env.TASKFEED_GITHUB_ALLOWLIST ?? "").split(",").map((value) => value.trim()).filter(Boolean))

if (enabled) {
  if (!repository || !allowlist.has(repository)) {
    throw new Error("RUN_REAL_GITHUB requires TASKFEED_TEST_REPOSITORY to be present in TASKFEED_GITHUB_ALLOWLIST")
  }
  if (repository.toLowerCase() === "alvarolorentedev/opencode-taskfeed") {
    throw new Error("The real GitHub integration suite refuses to mutate the production Taskfeed repository")
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd })).stdout.trim()
}

async function gh(...args: string[]): Promise<string> {
  return (await exec("gh", args)).stdout.trim()
}

class FakeExecutor implements ExecutorPort {
  readonly mode = "agent" as const
  starts = 0
  submits = 0
  responses = 0
  state: ExecutionObservation = { state: "running" }
  constructor(private readonly worktree: string) {}
  async validate() {}
  async start() {
    this.starts++
    return { sessionID: "ses_real_github" }
  }
  async submit() {
    this.submits++
    return { promptMessageID: "msg_real_github" }
  }
  async inspect() {
    return this.state
  }
  async respond() {
    this.responses++
    await writeFile(path.join(this.worktree, "rework.txt"), "real GitHub rework\n")
    await git(this.worktree, "add", "rework.txt")
    await git(this.worktree, "commit", "-qm", "real GitHub rework")
    this.state = { state: "completed", sessionID: "ses_real_github", summary: "Rework committed", evidence: [] }
    return { sessionID: "ses_real_github", promptMessageID: "msg_rework" }
  }
  async cancel() {
    return { confirmed: true }
  }
}

class FakeWorkspace implements WorkspaceProvider {
  constructor(private readonly value: WorkspaceInfo) {}
  async prepare() {
    return this.value
  }
  async state() {
    const status = await git(this.value.directory, "status", "--porcelain=v1", "--untracked-files=all")
    return { exists: true, clean: status === "", headSHA: await git(this.value.directory, "rev-parse", "HEAD"), dirtyFiles: status ? [status] : [] }
  }
  async cleanup() {}
}

describe.skipIf(!enabled)("real GitHub disposable repository", () => {
  it("runs intake, draft publication, rework, approval and cleanup", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-real-github-"))
    const clone = path.join(root, "repo")
    const worktree = path.join(root, "worktree")
    const actor = await gh("api", "user", "--jq", ".login")
    const branch = `taskfeed/real-github-${Date.now()}`
    let issueNumber: number | undefined
    let pullNumber: number | undefined
    let createdLabel = false
    try {
      await git(root, "clone", "--depth", "1", `https://github.com/${repository}.git`, clone)
      await git(clone, "config", "user.name", "Taskfeed Real GitHub Test")
      await git(clone, "config", "user.email", "taskfeed-test@example.invalid")
      const labels = JSON.parse(await gh("label", "list", "--repo", repository!, "--json", "name")) as Array<{ name: string }>
      if (!labels.some((label) => label.name === "agent-ready")) {
        await gh("label", "create", "agent-ready", "--repo", repository!, "--color", "0e8a16")
        createdLabel = true
      }
      const issueURL = await gh("issue", "create", "--repo", repository!, "--title", "Taskfeed disposable integration test", "--body", "Exercise Taskfeed without touching production resources.")
      issueNumber = Number(issueURL.split("/").at(-1))
      await gh("issue", "edit", String(issueNumber), "--repo", repository!, "--add-label", "agent-ready")
      const baseSHA = await git(clone, "rev-parse", "HEAD")
      await git(clone, "worktree", "add", "-q", "-b", branch, worktree, "HEAD")
      await writeFile(path.join(worktree, "implementation.txt"), "real GitHub implementation\n")
      await git(worktree, "add", "implementation.txt")
      await git(worktree, "commit", "-qm", "real GitHub implementation")
      const workspace: WorkspaceInfo = {
        directory: worktree,
        branch,
        baseSHA,
        strategy: "git",
        createdAt: Date.now(),
      }
      const runner = new NodeCommandRunner()
      const client = new GitHubClient({ runner, cwd: clone })
      const source = new GitHubSource({ client, repository: repository!, logger: new MemoryLogger() })
      const executor = new FakeExecutor(worktree)
      const config = TaskfeedConfigSchema.parse({
        version: 1,
        source: { type: "github", repository, labels: ["agent-ready"] },
        execution: { type: "agent", name: "build" },
        scheduler: { enabled: true, poll_interval_seconds: 5, concurrency: 1 },
        approvals: { authorized_users: [actor], enqueue_users: [actor] },
        publication: { enabled: true, branch_prefix: "taskfeed/" },
      })
      const loaded: LoadedConfig = {
        status: "valid",
        path: path.join(clone, ".taskfeed/config.yaml"),
        canonicalDirectory: clone,
        contentHash: "real-github",
        repository: repository!,
        config,
        enqueueUsers: [actor],
      }
      const publisher = new GitHubPublisher({
        enabled: true,
        runner,
        client,
        logger: new MemoryLogger(),
        repository: repository!,
        canonicalDirectory: clone,
        remote: "origin",
        branchPrefix: "taskfeed/",
        protectedPaths: config.publication.protected_paths,
        generatedArtifacts: config.publication.generated_artifacts,
        maxFileBytes: config.publication.max_file_bytes,
      })
      const backend: ReadyBackends = {
        config: loaded,
        source,
        executors: { agent: executor, workflow: executor } as never,
        workspace: new FakeWorkspace(workspace),
        publisher,
        defaultBranch: "main",
      }
      const provider: BackendsProvider = {
        async get() {
          return { kind: "ready", configState: loaded, backends: backend }
        },
      }
      const engine = new TaskfeedEngine({
        projectID: "real-github-project",
        canonicalDirectory: clone,
        projectKey: "real-github-project",
        store: new ProjectStore({ kv: new MemoryKV(), projectKey: "real-github-project", lock: new FileMutex(path.join(root, "state.lock")) }),
        capacity: new CapacityManager(1, path.join(root, "capacity")),
        leader: { async isLeader() { return true }, async heartbeat() { return true } },
        provider,
        logger: new MemoryLogger(),
        decisionPollMs: 0,
      })
      await engine.tick()
      expect(executor.starts).toBe(1)
      executor.state = { state: "completed", sessionID: "ses_real_github", summary: "Implementation committed", evidence: [] }
      await engine.tick()
      const waiting = (await engine.snapshot()).jobs[0]!
      expect(waiting.status).toBe("awaiting_approval")
      pullNumber = waiting.gate?.pullRequestNumber
      expect(pullNumber).toBeDefined()
      const draft = JSON.parse(await gh("pr", "view", String(pullNumber), "--repo", repository!, "--json", "isDraft,headRefOid")) as { isDraft: boolean; headRefOid: string }
      expect(draft.isDraft).toBe(true)
      expect(draft.headRefOid).toBe(waiting.commitSHA)

      const reused = await publisher.publish({
        jobID: waiting.jobID,
        repository: repository!,
        issueNumber,
        issueURL: waiting.task.issueURL,
        title: waiting.task.title,
        branch,
        baseSHA,
        headSHA: waiting.commitSHA!,
        workspace,
        summary: "Reused draft",
        evidence: [],
      })
      expect(reused.pullRequestNumber).toBe(pullNumber)

      const changes = `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nAdd the rework file.`
      await gh("api", `repos/${repository}/issues/${issueNumber}/comments`, "--method", "POST", "-f", `body=${changes}`)
      await engine.tick()
      expect(executor.responses).toBe(1)
      const reworked = (await engine.snapshot()).jobs[0]!
      expect(reworked.status).toBe("awaiting_approval")
      expect(reworked.sessionID).toBe(waiting.sessionID)
      expect(reworked.commitSHA).not.toBe(waiting.commitSHA)

      const approval = approvalCommand(reworked.gate!.id, reworked.gate!.revision)
      await gh("api", `repos/${repository}/issues/${issueNumber}/comments`, "--method", "POST", "-f", `body=${approval}`)
      await engine.tick()
      expect((await engine.snapshot()).jobs[0]?.status).toBe("completed")

      await writeFile(path.join(worktree, "after-approval.txt"), "must invalidate the old gate\n")
      await git(worktree, "add", "after-approval.txt")
      await git(worktree, "commit", "-qm", "post approval change")
      await git(worktree, "push", "origin", `HEAD:refs/heads/${branch}`)
      const current = await source.getPullRequest(repository!, reworked.gate!.pullRequestNumber!)
      expect(current?.headSHA).not.toBe(reworked.gate!.remoteHeadSHA)
      expect(await readFile(path.join(worktree, "rework.txt"), "utf8")).toContain("real GitHub rework")
    } finally {
      if (!pullNumber) {
        const open = JSON.parse(await gh("pr", "list", "--repo", repository!, "--head", branch, "--state", "open", "--json", "number").catch(() => "[]")) as Array<{ number: number }>
        pullNumber = open[0]?.number
      }
      if (pullNumber) await gh("api", `repos/${repository}/pulls/${pullNumber}`, "--method", "PATCH", "-f", "state=closed").catch(() => undefined)
      await git(clone, "push", "origin", "--delete", branch).catch(() => undefined)
      if (issueNumber) await gh("issue", "close", String(issueNumber), "--repo", repository!).catch(() => undefined)
      if (createdLabel) await gh("label", "delete", "agent-ready", "--repo", repository!, "--yes").catch(() => undefined)
      await git(clone, "worktree", "remove", "--force", worktree).catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 300_000)
})
