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
import { GitHubDelivery } from "../../src/sources/github/delivery.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { GitHubClient, GitHubError, type RequestOptions } from "../../src/sources/github/client.js"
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
    await writeFile(path.join(this.worktree, "rework.txt"), `real GitHub rework ${this.responses}\n`)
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
  async initialize() {
    const head = await git(this.value.directory, "rev-parse", "HEAD")
    if (head === this.value.baseSHA) await git(this.value.directory, "commit", "--allow-empty", "-m", "chore: initialize task")
    return await git(this.value.directory, "rev-parse", "HEAD")
  }
  async sameTree(first: string, second: string) {
    return await git(this.value.directory, "rev-parse", `${first}^{tree}`) === await git(this.value.directory, "rev-parse", `${second}^{tree}`)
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
    const baseBranch = `${branch}-base`
    let issueNumber: number | undefined
    let pullNumber: number | undefined
    let createdLabel = false
    try {
      await git(root, "clone", "--depth", "1", `https://github.com/${repository}.git`, clone)
      await git(clone, "config", "user.name", "Taskfeed Real GitHub Test")
      await git(clone, "config", "user.email", "taskfeed-test@example.invalid")
      await git(clone, "config", "--add", "credential.https://github.com.helper", "")
      await git(clone, "config", "--add", "credential.https://github.com.helper", "!gh auth git-credential")
      await git(clone, "push", "origin", `HEAD:refs/heads/${baseBranch}`)
      await gh("label", "create", trigger, "--repo", repository!, "--color", "0e8a16")
      createdLabel = true
      const issueURL = await gh("issue", "create", "--repo", repository!, "--title", "Taskfeed disposable integration test", "--body", "Exercise Taskfeed without touching production resources.")
      issueNumber = Number(issueURL.split("/").at(-1))
      await gh("issue", "edit", String(issueNumber), "--repo", repository!, "--add-label", trigger)
      const baseSHA = await git(clone, "rev-parse", "HEAD")
      await git(clone, "worktree", "add", "-q", "-b", branch, worktree, "HEAD")
      const workspace: WorkspaceInfo = {
        directory: worktree,
        branch,
        baseBranch,
        baseSHA,
        strategy: "git",
        createdAt: Date.now(),
      }
      const runner = new NodeCommandRunner()
      const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? await gh("auth", "token")
      let loseGateResponse = true
      const client = new class extends GitHubClient {
        override async api<T>(endpoint: string, options?: RequestOptions): Promise<T> {
          const response = await super.api<T>(endpoint, options)
          const body = options?.body as { body?: string } | undefined
          if (loseGateResponse && options?.method === "POST" && endpoint.endsWith("/comments") && body?.body?.includes("<!-- taskfeed:gate:")) {
            loseGateResponse = false
            throw new GitHubError("Injected loss of the first PR review notice response", "network", true, Date.now() + 60_000)
          }
          return response
        }
      }({ cwd: clone, runner, token })
      const source = new GitHubSource({ client, repository: repository!, logger: new MemoryLogger() })
      const executor = new FakeExecutor(worktree)
      const config = TaskfeedConfigSchema.parse({
        version: 3,
        source: { repository, labels: [trigger] },
        execution: { type: "agent", name: "build" },
        scheduler: { enabled: true, poll_interval_seconds: 5, concurrency: 1 },
        approvals: { mode: "human", authorized_users: [actor], enqueue_users: [actor] },
        publication: { enabled: true, branch_prefix: "taskfeed/", base_branch: baseBranch },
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
        baseBranch,
        branchPrefix: "taskfeed/",
        secretScanning: config.publication.secret_scanning,
      })
      let failPublication = true
      const backend: ReadyBackends = {
        config: loaded,
        source,
        delivery: new GitHubDelivery(client, repository!),
        executors: { agent: executor, workflow: executor } as never,
        workspace: new FakeWorkspace(workspace),
        publisher: {
          enabled: true,
          setPullRequestOpen: (input, open) => publisher.setPullRequestOpen(input, open),
          async publish(input) {
            if (!input.initialize && failPublication) {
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
      pullNumber = original.pullRequestNumber ?? undefined
      expect(pullNumber).toBeDefined()
      const before = await git(worktree, "rev-parse", "HEAD")
      expect(await git(worktree, "diff", baseSHA, before)).toBe("")
      expect(await gh("pr", "view", String(pullNumber), "--repo", repository!, "--json", "isDraft", "--jq", ".isDraft")).toBe("true")
      const pendingFile = path.join(worktree, "interrupted.txt")
      await writeFile(pendingFile, "preserved work from attempt one\n")
      engine = new TaskfeedEngine(engineOptions)
      executor.state = { state: "failed", sessionID: original.sessionID!, summary: "Interrupted with saved changes" }
      await engine.tick()
      expect((await engine.snapshot()).jobs[0]?.status).toBe("failed")
      await gh("pr", "comment", String(pullNumber), "--repo", repository!, "--body", "/taskfeed retry")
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
      const command = async (number: number, body: string) => await gh(
        "api", `repos/${repository}/issues/${number}/comments`, "--method", "POST", "-f", `body=${body}`,
      )
      const comments = async (number: number) => JSON.parse(await gh(
        "api", `repos/${repository}/issues/${number}/comments`,
      )) as Array<{ id: number; body: string }>
      const waitForJob = async (predicate: (job: NonNullable<Awaited<ReturnType<ProjectStore["get"]>>>) => boolean) => {
        for (let attempt = 0; attempt < 20; attempt++) {
          await engine.tick()
          const job = await engineOptions.store.get(original.jobID)
          if (job && predicate(job)) return job
          await new Promise((resolve) => setTimeout(resolve, 750))
        }
        throw new Error(JSON.stringify(await engine.snapshot()))
      }

      await command(pullNumber!, "/taskfeed retry")
      engine = new TaskfeedEngine(engineOptions)
      const pendingReview = await waitForJob((job) => job.status === "awaiting_approval")
      expect(pendingReview.gate?.noticeFailure).toMatchObject({ attempts: 1, retryAt: expect.any(Number) })
      pullNumber = pendingReview.gate?.pullRequestNumber
      expect(pullNumber).toBeDefined()
      const pr = pullNumber!
      await command(pr, "/taskfeed retry")
      engine = new TaskfeedEngine(engineOptions)
      let waiting = await waitForJob((job) => !!job.gate?.commentID)
      expect(waiting.gate).toMatchObject({ id: pendingReview.gate!.id, revision: pendingReview.gate!.revision, commentConversationNumber: pr })
      expect(executor.starts).toBe(2)
      const pull = JSON.parse(await gh("pr", "view", String(pr), "--repo", repository!, "--json", "isDraft,headRefOid,body")) as { isDraft: boolean; headRefOid: string; body: string }
      expect(pull.isDraft).toBe(false)
      expect(pull.headRefOid).toBe(originalCandidate)
      expect(pull.body).toContain(issueURL)
      expect(await source.listLinkedPullRequests(repository!, issueNumber)).toContainEqual(expect.objectContaining({ number: pr }))
      expect((await comments(pr)).filter((comment) => comment.body.includes(`<!-- taskfeed:gate:${waiting.gate!.id} -->`))).toHaveLength(1)

      await command(issueNumber, approvalCommand(waiting.gate!.id, waiting.gate!.revision))
      await command(pr, "Looks good to me!")
      await command(pr, "/taskfeed status")
      await command(pr, "/taskfeed recover")
      for (let attempt = 0; attempt < 12; attempt++) {
        await engine.tick()
        if ((await engineOptions.store.controls()).some((control) => control.action === "recover" && control.reported)) break
        await new Promise((resolve) => setTimeout(resolve, 600))
      }
      expect((await engineOptions.store.get(original.jobID))?.status).toBe("awaiting_approval")
      expect((await comments(pr)).filter((comment) => comment.body.includes("Taskfeed status succeeded"))).toHaveLength(1)
      expect((await comments(pr)).filter((comment) => comment.body.includes("Taskfeed recover refused"))).toHaveLength(1)

      for (let iteration = 1; iteration <= 2; iteration++) {
        const previous = waiting
        const changes = `${changesCommand(previous.gate!.id, previous.gate!.revision).split("\n")[0]}\n\nAdd rework file content for iteration ${iteration}.`
        await command(pr, changes)
        engine = new TaskfeedEngine(engineOptions)
        waiting = await waitForJob((job) => job.status === "awaiting_approval" && job.gate?.id !== previous.gate!.id && !!job.gate?.commentID)
        expect(waiting.feedbackIterations).toBe(iteration)
        expect(waiting.executionRef?.sessionID).toBe(previous.executionRef?.sessionID)
        expect(waiting.gate?.commitSHA).not.toBe(previous.gate?.commitSHA)
        expect(waiting.publication?.pullRequestNumber).toBe(pr)
      }
      expect(executor.responses).toBe(2)

      await command(pr, approvalCommand(pendingReview.gate!.id, pendingReview.gate!.revision))
      await command(pr, approvalCommand(waiting.gate!.id, waiting.gate!.revision))
      engine = new TaskfeedEngine(engineOptions)
      const approved = await waitForJob((job) => job.status === "integrating")
      expect(approved.gate).toMatchObject({ status: "approved", decisionCommentConversationNumber: pr, commitSHA: waiting.gate!.commitSHA })
      await gh("pr", "merge", String(pr), "--repo", repository!, "--merge", "--match-head-commit", approved.gate!.commitSHA)
      await waitForJob((job) => job.status === "completed" && !!job.resultCommentHash)
      expect(await readFile(path.join(worktree, "rework.txt"), "utf8")).toContain("real GitHub rework 2")
      expect(await readFile(pendingFile, "utf8")).toContain("preserved work from attempt one")
      const prComments = await comments(pr)
      expect(prComments.filter((comment) => comment.body.includes("<!-- taskfeed:gate:"))).toHaveLength(3)
      const retries = (await engineOptions.store.controls()).filter((control) => control.action === "retry")
      expect(retries.map((control) => control.status)).toEqual(["succeeded", "succeeded"])
      for (const retry of retries) {
        expect(prComments.filter((comment) => comment.body.includes(`<!-- taskfeed:control:${retry.id} -->`))).toHaveLength(1)
      }
      expect(prComments.filter((comment) => comment.body.includes("<!-- taskfeed:result:"))).toHaveLength(1)
      const issueComments = await comments(issueNumber)
      expect(issueComments.filter((comment) => /<!-- taskfeed:(?:gate|result|control):/u.test(comment.body))).toEqual([])
      expect(issueComments.filter((comment) => comment.body.includes("<!-- taskfeed:blocker:"))).toHaveLength(1)
      console.info(`Verified disposable issue #${issueNumber} and PR #${pr}, two reworks, restart, exact-candidate approval and merge on a temporary base branch.`)
    } finally {
      if (!pullNumber) {
        const open = JSON.parse(await gh("pr", "list", "--repo", repository!, "--head", branch, "--state", "open", "--json", "number").catch(() => "[]")) as Array<{ number: number }>
        pullNumber = open[0]?.number
      }
      if (pullNumber) await gh("api", `repos/${repository}/pulls/${pullNumber}`, "--method", "PATCH", "-f", "state=closed").catch(() => undefined)
      await git(clone, "push", "origin", "--delete", branch).catch(() => undefined)
      await git(clone, "push", "origin", "--delete", baseBranch).catch(() => undefined)
      if (issueNumber) await gh("issue", "close", String(issueNumber), "--repo", repository!).catch(() => undefined)
      if (createdLabel) await gh("label", "delete", trigger, "--repo", repository!, "--yes").catch(() => undefined)
      await git(clone, "worktree", "remove", "--force", worktree).catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  }, 300_000)
})
