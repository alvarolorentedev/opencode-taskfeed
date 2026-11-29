import { execFile } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { GitHubPublisher } from "../../src/workspaces/publication.js"
import { NodeCommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../../src/util/logger.js"
import type { GitHubClient } from "../../src/sources/github/client.js"
import type { Workspace } from "../../src/core/types.js"

const exec = promisify(execFile)
const dirs: string[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd })
  return result.stdout.trim()
}

class FakeGitHubClient {
  readonly pulls: Array<{ number: number; html_url: string; draft: boolean; head: { ref: string; sha: string }; base: { ref: string }; body?: string }> = []
  async api(endpoint: string, options?: { method?: string; body?: Record<string, unknown> }) {
    if (endpoint.includes("/pulls?state=open")) return this.pulls
    if (endpoint.match(/\/pulls\/\d+$/) && (!options?.method || options.method === "GET")) return this.pulls[0]
    if (endpoint.match(/\/pulls\/\d+$/) && options?.method === "PATCH") {
      if (this.pulls[0]) this.pulls[0].body = String(options.body?.body ?? "")
      return this.pulls[0]
    }
    if (endpoint.endsWith("/pulls") && options?.method === "POST") {
      const body = options.body as Record<string, unknown>
      const pull = {
        number: 1,
        html_url: "https://github.com/owner/repo/pull/1",
        draft: Boolean(body.draft),
        head: { ref: String(body.head), sha: (globalThis as { head?: string }).head ?? "" },
        base: { ref: String(body.base) },
        body: String(body.body ?? ""),
      }
      this.pulls.push(pull)
      return pull
    }
    if (endpoint === "repos/owner/repo") return { default_branch: "main" }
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
  await git(repo, "remote", "set-head", "origin", "main")
  await git(repo, "worktree", "add", "-q", "-b", "taskfeed/issue-1-test", tree, "main")
  await writeFile(path.join(tree, "feature.txt"), "made by agent\n")
  await git(tree, "add", "feature.txt")
  await git(tree, "commit", "-qm", "implement")
  const baseSHA = await git(repo, "rev-parse", "main")
  const headSHA = await git(tree, "rev-parse", "HEAD")
  const workspace: Workspace = {
    directory: tree,
    branch: "taskfeed/issue-1-test",
    baseSHA,
    strategy: "git",
    createdAt: 1,
  }
  const client = new FakeGitHubClient()
  const publisher = new GitHubPublisher({
    enabled: true,
    runner: new NodeCommandRunner(),
    client: client as unknown as GitHubClient,
    logger: new MemoryLogger(),
    repository: "owner/repo",
    canonicalDirectory: repo,
    remote: "origin",
    branchPrefix: "taskfeed/",
    draft: true,
    protectedPaths: [".env", "*.key"],
  })
  ;(globalThis as { head?: string }).head = headSHA
  return { root, repo, remote, tree, workspace, headSHA, publisher, client }
}

afterEach(async () => {
  delete (globalThis as { head?: string }).head
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("GitHub publication", () => {
  it("pushes the Taskfeed branch, creates a draft PR and returns the exact remote SHA", async () => {
    const { workspace, headSHA, publisher, repo } = await fixture()
    const result = await publisher.publish({
      jobID: "job-1",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "Implemented the feature.",
      evidence: [{ kind: "note", value: "tests passed" }],
    })
    expect(result.status).toBe("published")
    expect(result.headSHA).toBe(headSHA)
    expect(result.pullRequestURL).toContain("/pull/1")
    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).toContain(headSHA)
  })

  it("reuses the existing draft PR and refuses protected paths", async () => {
    const { workspace, headSHA, publisher, tree } = await fixture()
    const first = await publisher.publish({
      jobID: "job-2",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "Implemented.",
      evidence: [],
    })
    const second = await publisher.publish({
      jobID: "job-2",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "Updated.",
      evidence: [],
    })
    expect(first.pullRequestURL).toBe(second.pullRequestURL)
    await writeFile(path.join(tree, ".env"), "SECRET=1\n")
    await git(tree, "add", ".env")
    await git(tree, "commit", "-qm", "unsafe")
    const unsafeSHA = await git(tree, "rev-parse", "HEAD")
    const blocked = await publisher.publish({
      jobID: "job-2",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA: unsafeSHA,
      workspace,
      summary: "Unsafe.",
      evidence: [],
    })
    expect(blocked.status).toBe("local_only")
    expect(blocked.error).toMatch(/protected/i)
  })
})
