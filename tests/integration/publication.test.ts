import { execFile } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { JobRecord, type Job } from "../../src/core/job.js"
import { GitHubPublisher } from "../../src/workspaces/publication.js"
import { ExecaCommandRunner, type CommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"
import type { GitHubClient } from "../../src/sources/github/client.js"
import type { Workspace } from "../../src/core/types.js"

const exec = promisify(execFile)
const dirs: string[] = []

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd })).stdout.trim()
}

class FakeGitHubClient {
  pulls: Array<Record<string, any>> = []
  creates: Array<Record<string, unknown>> = []
  failCreate = false

  async api(endpoint: string, options?: { method?: string; body?: Record<string, unknown> }) {
    if (endpoint.includes("/pulls?")) return this.pulls
    if (/\/pulls\/\d+$/.test(endpoint) && (!options?.method || options.method === "GET")) {
      return this.pulls.find((pull) => endpoint.endsWith(`/${pull.number}`))
    }
    if (endpoint.endsWith("/pulls") && options?.method === "POST") {
      const body = options.body!
      this.creates.push(body)
      if (this.failCreate) throw new Error("PR creation response failed")
      const pull = {
        number: this.pulls.length + 1,
        html_url: `https://github.com/owner/repo/pull/${this.pulls.length + 1}`,
        state: "open", head: { ref: String(body.head), sha: (globalThis as { candidate?: string }).candidate,
          repo: { full_name: "owner/repo" } }, base: { ref: String(body.base) }, body: String(body.body),
      }
      this.pulls.push(pull)
      return pull
    }
    throw new Error(`unexpected API call ${endpoint}`)
  }
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-publish-"))
  dirs.push(root)
  const remote = path.join(root, "remote.git")
  const repo = path.join(root, "repo")
  const tree = path.join(root, "tree")
  await mkdir(remote)
  await mkdir(repo)
  await git(remote, "init", "--bare", "-q")
  await git(repo, "init", "-q")
  await git(repo, "branch", "-M", "main")
  await git(repo, "config", "user.name", "Test")
  await git(repo, "config", "user.email", "test@example.invalid")
  await writeFile(path.join(repo, "README.md"), "hello\n")
  await git(repo, "add", "README.md")
  await git(repo, "commit", "-qm", "initial")
  await git(repo, "remote", "add", "origin", remote)
  await git(repo, "push", "-q", "-u", "origin", "main")
  await git(repo, "worktree", "add", "-q", "-b", "taskfeed/issue-1-test", tree, "main")
  await writeFile(path.join(tree, "feature.txt"), "made by agent\n")
  await git(tree, "add", "feature.txt")
  await git(tree, "commit", "-qm", "implement")
  const baseSHA = await git(repo, "rev-parse", "main")
  const candidate = await git(tree, "rev-parse", "HEAD")
  const workspace: Workspace = {
    directory: tree, branch: "taskfeed/issue-1-test", baseBranch: "main", baseSHA,
    strategy: "git", createdAt: 1,
  }
  const client = new FakeGitHubClient()
  const pushes: string[][] = []
  const runner: CommandRunner = {
    async run(command, args, options) {
      if (command === "git" && args[0] === "push") pushes.push([...args])
      const result = await new ExecaCommandRunner().run(command, args, options)
      return command === "git" && args[0] === "remote" && args[1] === "get-url"
        ? { ...result, stdout: "https://github.com/owner/repo.git\n" } : result
    },
  }
  const publisher = new GitHubPublisher({ runner, client: client as unknown as GitHubClient,
    logger: new MemoryLogger(), repository: "owner/repo", canonicalDirectory: repo,
    remote: "origin", branchPrefix: "taskfeed/" })
  ;(globalThis as { candidate?: string }).candidate = candidate
  const job = JobRecord.parse({
    id: "job-1", project: "owner/repo", issue: { key: "github:1#1", repository: "owner/repo", number: 1,
      title: "Task", url: "https://github.com/owner/repo/issues/1" },
    authorization: { id: "ready", actor: "owner", at: 1 }, priority: 1,
    phase: "publishing", revision: 1, created: 1, updated: 1, attempt: 1, reserved: false,
    selection: { type: "agent", name: "build" }, publication: true, workspace,
    candidate, summary: "Implementation summary", reviews: [], controls: [],
  })
  return { root, repo, remote, tree, workspace, candidate, publisher, client, pushes, job }
}

afterEach(async () => {
  delete (globalThis as { candidate?: string }).candidate
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("GitHub publication", () => {
  it("pushes the actual assigned worktree commit and creates a PR after execution", async () => {
    const f = await fixture()
    let verified = 0
    const artifact = await f.publisher.publish(f.job, async () => { verified++ })
    expect(artifact).toEqual({ number: 1, url: "https://github.com/owner/repo/pull/1", sha: f.candidate,
      branch: f.workspace.branch, base: "main" })
    expect(f.pushes).toHaveLength(1)
    expect(f.pushes[0]).toContain("--recurse-submodules=no")
    expect(f.pushes[0]).toContain(`${f.candidate}:refs/heads/${f.workspace.branch}`)
    expect(verified).toBe(2)
    expect(f.client.creates).toHaveLength(1)
    expect(f.client.creates[0]).not.toHaveProperty("draft")
    expect(f.client.creates[0]?.body).toContain("Closes #1")
    expect(f.client.creates[0]?.body).not.toContain("Refs #1")
  })

  it("reuses the existing PR when a pushed rework candidate was not yet saved as the artifact", async () => {
    const f = await fixture()
    const artifact = await f.publisher.publish(f.job, async () => {})
    await writeFile(path.join(f.tree, "follow-up.txt"), "rework candidate\n")
    await git(f.tree, "add", "follow-up.txt")
    await git(f.tree, "commit", "-qm", "rework")
    const candidate = await git(f.tree, "rev-parse", "HEAD")
    await git(f.tree, "push", "-q", "origin", `${candidate}:refs/heads/${f.workspace.branch}`)
    f.client.pulls[0]!.head.sha = candidate
    const interrupted = JobRecord.parse({ ...f.job, revision: 2, updated: 2, artifact, candidate })
    const recovered = await f.publisher.publish(interrupted, async () => {})
    expect(recovered).toEqual({ ...artifact, sha: candidate })
    expect(f.client.creates).toHaveLength(1)
    expect(f.pushes).toHaveLength(1)
  })

  it("retries after push success and PR creation failure without another push", async () => {
    const f = await fixture()
    f.client.failCreate = true
    await expect(f.publisher.publish(f.job, async () => {})).rejects.toThrow("PR creation response failed")
    expect(await git(f.remote, "rev-parse", `refs/heads/${f.workspace.branch}`)).toBe(f.candidate)
    f.client.failCreate = false
    const artifact = await f.publisher.publish(f.job, async () => {})
    expect(artifact.sha).toBe(f.candidate)
    expect(f.pushes).toHaveLength(1)
    expect(f.client.creates).toHaveLength(2)
  })

  it("reuses the associated PR and accepts drafts", async () => {
    const f = await fixture()
    const artifact = await f.publisher.publish(f.job, async () => {})
    f.client.pulls[0]!.draft = true
    const associated = JobRecord.parse({ ...f.job, phase: "publishing", revision: 2, updated: 2,
      artifact, candidate: artifact.sha }) as Job
    expect(await f.publisher.publish(associated, async () => {})).toEqual(artifact)
    expect(f.pushes).toHaveLength(1)
    expect(f.client.creates).toHaveLength(1)
  })

  it("reports Git push rejection and does not predict divergence", async () => {
    const f = await fixture()
    const runner: CommandRunner = {
      async run(command, args, options) {
        if (command === "git" && args[0] === "push") return { command, args, exitCode: 1, stdout: "", stderr: "remote: protected branch hook rejected the push" }
        const result = await new ExecaCommandRunner().run(command, args, options)
        return command === "git" && args[0] === "remote" && args[1] === "get-url"
          ? { ...result, stdout: "https://github.com/owner/repo.git\n" } : result
      },
    }
    const publisher = new GitHubPublisher({ runner, client: f.client as unknown as GitHubClient,
      logger: new MemoryLogger(), repository: "owner/repo", canonicalDirectory: f.repo,
      remote: "origin", branchPrefix: "taskfeed/" })
    await expect(publisher.publish(f.job, async () => {})).rejects.toThrow(/protected branch hook rejected the push/u)
    expect(f.client.creates).toHaveLength(0)
  })

  it("refuses a worktree whose recorded candidate is no longer its HEAD", async () => {
    const f = await fixture()
    const altered = JobRecord.parse({ ...f.job, candidate: "a".repeat(40) })
    await expect(f.publisher.publish(altered, async () => {})).rejects.toThrow(/worktree, branch, or committed candidate changed/u)
  })
})
