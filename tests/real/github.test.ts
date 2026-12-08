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
  async validate() {
    return undefined
  }
  async start() {
    this.starts++
    this.state = { state: "running" }
    return { sessionID: `ses_real_github_${this.starts}`, promptMessageID: "msg_real_github" }
  }
  async inspect() {
    return this.state
  }
  async continue() {
    this.responses++
    await writeFile(path.join(this.worktree, "rework.txt"), "real GitHub rework\n")
    await git(this.worktree, "add", "rework.txt")
    await git(this.worktree, "commit", "-qm", "real GitHub rework")
    this.state = { state: "completed", sessionID: `ses_real_github_${this.starts}`, summary: "Rework committed", evidence: [] }
    return { sessionID: `ses_real_github_${this.starts}`, promptMessageID: "msg_rework" }
  }
  async cancel() {
    return { confirmed: true }
  }
  async recover() {
    return this.starts > 0
      ? { kind: "found" as const, handle: { sessionID: `ses_real_github_${this.starts}`, promptMessageID: "msg_real_github" } }
      : { kind: "unknown" as const, message: "no session" }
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
  it("runs intake, publication, rework, approval and cleanup", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-real-github-"))
    const clone = path.join(root, "repo")
    const worktree = path.join(root, "worktree")
    const actor = await gh("api", "user", "--jq", ".login")
    const branch = `taskfeed/real-github-${Date.now()}`
    const trigger = branch.replace("/", "-")
    let issueNumber: number | undefined
    let pullNumber: number | undefined
    let createdLabel = false
    try {
      await git(root, "clone", "--depth", "1", `https://github.com/${repository}.git`, clone)
      await git(clone, "config", "user.name", "Taskfeed Real GitHub Test")
      await git(clone, "config", "user.email", "taskfeed-test@example.invalid")
      await gh("label", "create", trigger, "--repo", repository!, "--color", "0e8a16")
      createdLabel = true
      const issueURL = await gh("issue", "create", "--repo", repository!, "--title", "Taskfeed disposable integration test", "--body", "Exercise Taskfeed without touching production resources.")
      issueNumber = Number(issueURL.split("/").at(-1))
      await gh("issue", "edit", String(issueNumber), "--repo", repository!, "--add-label", trigger)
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
      const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? await gh("auth", "token")
      const client = new GitHubClient({ cwd: clone, runner, token })
      const source = new GitHubSource({ client, repository: repository!, logger: new MemoryLogger() })
      const executor = new FakeExecutor(worktree)
      const config = TaskfeedConfigSchema.parse({
        version: 3,
        source: { repository, labels: [trigger] },
        execution: { type: "agent", name: "build" },
        scheduler: { enabled: true, poll_interval_seconds: 5, concurrency: 1 },
        approvals: { mode: "human", authorized_users: [actor], enqueue_users: [actor] },
        publication: { enabled: true, branch_prefix: "taskfeed/" },
        delivery: { mode: "manual" },
      })
      const loaded: LoadedConfig = {
        status: "valid",
        path: path.join(clone, ".taskfeed.yaml"),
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
        draftPullRequest: config.publication.draft_pull_request,
        branchPrefix: "taskfeed/",
        protectedPaths: config.publication.protected_paths,
        generatedArtifacts: config.publication.generated_artifacts,
        maxFileBytes: config.publication.max_file_bytes,
      })
      let failPublication = true
      const backend: ReadyBackends = {
        config: loaded,
        source,
        executors: { agent: executor, workflow: executor } as never,
        workspace: new FakeWorkspace(workspace),
        publisher: {
          enabled: true,
          async publish(input) {
            if (failPublication) {
              failPublication = false
              return { status: "failed", error: "Injected interruption before GitHub publication" }
            }
            return publisher.publish(input)
          },
        },
      }
      const provider: BackendsProvider = {
        async get() {
          return { kind: "ready", configState: loaded, backends: backend }
        },
      }
      const engineOptions: ConstructorParameters<typeof TaskfeedEngine>[0] = {
        projectID: "real-github-project",
        canonicalDirectory: clone,
        projectKey: "real-github-project",
        store: new ProjectStore({ kv: new MemoryKV(), projectKey: "real-github-project", lock: new FileMutex(path.join(root, "state.lock")) }),
        capacity: new CapacityManager(1, path.join(root, "capacity")),
        leader: { async isLeader() { return true }, async heartbeat() { return true } },
        provider,
        logger: new MemoryLogger(),
        decisionPollMs: 0,
      }
      let engine = new TaskfeedEngine(engineOptions)
      for (let attempt = 0; attempt < 6 && executor.starts === 0; attempt++) {
        await engine.refresh()
        await engine.tick()
        if (executor.starts === 0) await new Promise((resolve) => setTimeout(resolve, 1_000))
      }
      const admitted = await engine.snapshot()
      expect(executor.starts, JSON.stringify({ scheduler: admitted.scheduler, config: admitted.config, warnings: admitted.warnings, jobs: admitted.jobs })).toBe(1)
      const original = admitted.jobs[0]!
      const before = await git(worktree, "rev-parse", "HEAD")
      const pendingFile = path.join(worktree, "interrupted.txt")
      await writeFile(pendingFile, "preserved work from attempt one\n")
      engine = new TaskfeedEngine(engineOptions)
      executor.state = { state: "failed", sessionID: original.sessionID!, summary: "Interrupted with saved changes" }
      await engine.tick()
      expect((await engine.snapshot()).jobs[0]?.status).toBe("failed")
      await gh("issue", "edit", String(issueNumber), "--repo", repository!, "--add-label", trigger)
      for (let attempt = 0; attempt < 12 && executor.starts === 1; attempt++) {
        await engine.refresh()
        await engine.tick()
        if (executor.starts === 1) await new Promise((resolve) => setTimeout(resolve, 1_000))
      }
      const reconsidered = await engine.snapshot()
      expect(executor.starts, JSON.stringify({ controls: reconsidered.controls, warnings: reconsidered.warnings, jobs: reconsidered.jobs })).toBe(2)
      const retried = (await engine.snapshot()).jobs[0]!
      expect(retried).toMatchObject({ jobID: original.jobID, workspaceDirectory: worktree, branch, attempts: 2 })
      expect(await readFile(pendingFile, "utf8")).toContain("preserved work from attempt one")
      expect(await git(worktree, "rev-parse", "HEAD")).toBe(before)
      await git(worktree, "add", "interrupted.txt")
      await git(worktree, "commit", "-qm", "finish interrupted implementation")
      executor.state = { state: "completed", sessionID: retried.sessionID!, summary: "Implementation committed", evidence: [] }
      await engine.tick()
      expect((await engine.snapshot()).jobs[0]?.blocker?.code).toBe("publication_failed")
      const originalCandidate = await git(worktree, "rev-parse", "HEAD")
      await writeFile(path.join(worktree, "maintainer-repair.txt"), "legitimate maintainer repair\n")
      await git(worktree, "add", "maintainer-repair.txt")
      await git(worktree, "commit", "-qm", "repair completed publication candidate")
      const repaired = await git(worktree, "rev-parse", "HEAD")
      const command = async (body: string) => await gh(
        "api", `repos/${repository}/issues/${issueNumber}/comments`, "--method", "POST", "-f", `body=${body}`,
      )
      await command("/taskfeed retry")
      engine = new TaskfeedEngine(engineOptions)
      let afterRetry = await engine.snapshot()
      for (let attempt = 0; attempt < 10 && afterRetry.jobs[0]?.status !== "awaiting_approval"; attempt++) {
        await engine.tick()
        afterRetry = await engine.snapshot()
        if (afterRetry.jobs[0]?.status !== "awaiting_approval") await new Promise((resolve) => setTimeout(resolve, 750))
      }
      expect(executor.starts).toBe(2)
      const pendingReview = afterRetry.jobs[0]!
      expect(pendingReview.status, JSON.stringify({ job: pendingReview, controls: afterRetry.controls, warnings: afterRetry.warnings })).toBe("awaiting_approval")
      expect(pendingReview.gate?.noticeFailure).toMatchObject({ attempts: 1, retryAt: expect.any(Number) })
      // Give the scheduled notice retry time to mature while the PR and gate stay saved.
      for (let attempt = 0; attempt < 12 && !afterRetry.jobs[0]?.gate?.commentID; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 750))
        await engine.tick()
        afterRetry = await engine.snapshot()
      }
      const waiting = afterRetry.jobs[0]!
      expect(waiting.gate).toMatchObject({
        id: pendingReview.gate!.id, revision: pendingReview.gate!.revision, commentID: expect.any(Number),
      })
      pullNumber = waiting.gate?.pullRequestNumber
      expect(pullNumber).toBeDefined()
      const pull = JSON.parse(await gh("pr", "view", String(pullNumber), "--repo", repository!, "--json", "isDraft,headRefOid")) as { isDraft: boolean; headRefOid: string }
      expect(pull.isDraft).toBe(false)
      expect(pull.headRefOid).toBe(repaired)
      expect(waiting.commitSHA).toBe(repaired)
      const storedReview = await engineOptions.store.get(waiting.jobID)
      expect(storedReview?.candidateHistory?.[0]?.completion.headSHA).toBe(originalCandidate)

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
        summary: "Reused pull request",
        evidence: [],
      })
      expect(reused.pullRequestNumber).toBe(pullNumber)

      const changes = `${changesCommand(waiting.gate!.id, waiting.gate!.revision).split("\n")[0]}\n\nAdd the rework file.`
      await gh("api", `repos/${repository}/issues/${issueNumber}/comments`, "--method", "POST", "-f", `body=${changes}`)
      await engine.tick()
      expect(executor.responses).toBe(1)
      await engine.tick()
      const reworked = (await engine.snapshot()).jobs[0]!
      expect(reworked.status).toBe("awaiting_approval")
      expect(reworked.sessionID).toBe(waiting.sessionID)
      expect(reworked.commitSHA).not.toBe(waiting.commitSHA)

      await command(approvalCommand(waiting.gate!.id, waiting.gate!.revision))
      await engine.tick()
      expect((await engine.snapshot()).jobs[0]?.status).toBe("awaiting_approval")

      const approval = approvalCommand(reworked.gate!.id, reworked.gate!.revision)
      await command(approval)
      engine = new TaskfeedEngine(engineOptions)
      await engine.tick()
      expect((await engine.snapshot()).jobs[0]?.status).toBe("integrating")
      await gh("pr", "merge", String(pullNumber), "--repo", repository!, "--merge")
      for (let attempt = 0; attempt < 10; attempt++) {
        await engine.tick()
        if ((await engine.snapshot()).jobs[0]?.status === "completed") break
        await new Promise((resolve) => setTimeout(resolve, 750))
      }
      expect((await engine.snapshot()).jobs[0]?.status).toBe("completed")

      await writeFile(path.join(worktree, "after-approval.txt"), "must invalidate the old gate\n")
      await git(worktree, "add", "after-approval.txt")
      await git(worktree, "commit", "-qm", "post approval change")
      await git(worktree, "push", "origin", `HEAD:refs/heads/${branch}`)
      const pushed = await git(worktree, "rev-parse", "HEAD")
      let current = await source.getPullRequest(repository!, reworked.gate!.pullRequestNumber!)
      for (let attempt = 0; attempt < 10 && current?.headSHA !== pushed; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 750))
        current = await source.getPullRequest(repository!, reworked.gate!.pullRequestNumber!)
      }
      expect(current?.headSHA).toBe(pushed)
      expect(await readFile(path.join(worktree, "rework.txt"), "utf8")).toContain("real GitHub rework")
      expect(await readFile(pendingFile, "utf8")).toContain("preserved work from attempt one")
      const receipts = await source.readDecisions({ task: { repository: repository!, issueNumber } })
      expect(receipts.filter((comment) => comment.body.includes("Taskfeed retry succeeded"))).toHaveLength(1)
      console.info(`Verified disposable issue #${issueNumber}, PR #${pullNumber}, two attempts, restart, publication retry and external review.`)
    } finally {
      if (!pullNumber) {
        const open = JSON.parse(await gh("pr", "list", "--repo", repository!, "--head", branch, "--state", "open", "--json", "number").catch(() => "[]")) as Array<{ number: number }>
        pullNumber = open[0]?.number
      }
      if (pullNumber) await gh("api", `repos/${repository}/pulls/${pullNumber}`, "--method", "PATCH", "-f", "state=closed").catch(() => undefined)
      await git(clone, "push", "origin", "--delete", branch).catch(() => undefined)
      if (issueNumber) await gh("issue", "close", String(issueNumber), "--repo", repository!).catch(() => undefined)
      if (createdLabel) await gh("label", "delete", trigger, "--repo", repository!, "--yes").catch(() => undefined)
      await git(clone, "worktree", "remove", "--force", worktree).catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 300_000)
})
