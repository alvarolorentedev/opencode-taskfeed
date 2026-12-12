import { execFile } from "node:child_process"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"

const pem = (label: string) => ["-----", "BEGIN ", label, "-----"].join("")
import { GitHubPublisher } from "../../src/workspaces/publication.js"
import { NodeCommandRunner, type CommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"
import type { GitHubClient } from "../../src/sources/github/client.js"
import type { Workspace } from "../../src/core/types.js"

const exec = promisify(execFile)
const dirs: string[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd })
  return result.stdout.trim()
}

const fixtureRunner: CommandRunner = {
  async run(command, args, options) {
    const result = await new NodeCommandRunner().run(command, args, options)
    return command === "git" && args[0] === "remote" && args[1] === "get-url" &&
      path.isAbsolute(result.stdout.trim())
      ? { ...result, stdout: "https://github.com/owner/repo.git\n" }
      : result
  },
}

class FakeGitHubClient {
  readonly pulls: Array<{ number: number; html_url: string; state: string; draft: boolean; node_id?: string; user?: { login: string }; head: { ref: string; sha: string }; base: { ref: string }; body?: string }> = []
  readonly creates: Array<Record<string, unknown>> = []
  failCreate = false
  async assertAvailable() {}
  async api(endpoint: string, options?: { method?: string; body?: Record<string, unknown> }) {
    if (endpoint === "user") return { login: "taskfeed" }
    if (endpoint === "graphql") {
      const pull = this.pulls[0]!
      pull.draft = false
      return { data: { markPullRequestReadyForReview: { pullRequest: { id: pull.node_id, isDraft: false, headRefOid: pull.head.sha } } } }
    }
    if (endpoint.includes("/pulls?state=all")) return this.pulls
    if (endpoint.match(/\/pulls\/\d+$/) && (!options?.method || options.method === "GET")) return this.pulls[0]
    if (endpoint.match(/\/pulls\/\d+$/) && options?.method === "PATCH") {
      const pull = this.pulls[0]
      if (pull && typeof options.body?.body === "string") pull.body = options.body.body
      if (pull && typeof options.body?.state === "string") pull.state = options.body.state
      return this.pulls[0]
    }
    if (endpoint.endsWith("/pulls") && options?.method === "POST") {
      const body = options.body as Record<string, unknown>
      this.creates.push(body)
      if (this.failCreate) throw new Error("PR creation response failed")
      const pull = {
        number: 1,
        html_url: "https://github.com/owner/repo/pull/1",
        state: "open",
        draft: Boolean(body.draft),
        node_id: "PR_fixture",
        user: { login: "taskfeed" },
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

import type { SecretException } from "../../src/workspaces/secrets.js"

async function fixture(options: { baseBranch?: string; protectedPaths?: string[]; exceptions?: SecretException[] } = {}) {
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
    runner: fixtureRunner,
    client: client as unknown as GitHubClient,
    logger: new MemoryLogger(),
    repository: "owner/repo",
    canonicalDirectory: repo,
    ...(options.baseBranch === undefined ? {} : { baseBranch: options.baseBranch }),
    remote: "origin",
    branchPrefix: "taskfeed/",
    secretExceptions: options.exceptions, protectedPaths: options.protectedPaths,
  })
  ;(globalThis as { head?: string }).head = headSHA
  return { root, repo, remote, tree, workspace, headSHA, publisher, client }
}

afterEach(async () => {
  delete (globalThis as { head?: string }).head
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("GitHub publication", () => {
  it("publishes a new task branch from a trusted workspace base after upstream advances", async () => {
    const { workspace, headSHA, publisher, repo } = await fixture()
    await writeFile(path.join(repo, "upstream.txt"), "already on the remote base\n")
    await git(repo, "add", "upstream.txt")
    await git(repo, "commit", "-qm", "advance upstream independently")
    await git(repo, "push", "-q", "origin", "main")
    const input = {
      jobID: "older-worktree", repository: "owner/repo", issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1", title: "Older worktree",
      branch: workspace.branch, baseSHA: workspace.baseSHA, headSHA, workspace,
      summary: "Ready for review", evidence: [],
    }
    const outcome = await publisher.publish(input)
    expect(outcome).toMatchObject({ status: "published", headSHA })
    expect(await publisher.recover({ ...input, baseBranch: "main" })).toMatchObject({ kind: "published", number: 1 })
  })

  it("uses the recorded workspace base branch instead of origin/HEAD or the GitHub default", async () => {
    const { workspace, headSHA, publisher, repo, client } = await fixture()
    await git(repo, "branch", "release", "main")
    await git(repo, "push", "-q", "origin", "release")
    await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release")
    const result = await publisher.publish({
      jobID: "job-base",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Base selection",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      baseBranch: "main",
      headSHA,
      workspace,
      summary: "Uses the recorded base.",
      evidence: [],
    })
    expect(result.status).toBe("published")
    expect(client.pulls[0]?.base.ref).toBe("main")
  })

  it("recovers a pushed branch as partial publication when PR creation fails", async () => {
    const { workspace, headSHA, publisher, client, repo, remote } = await fixture()
    const input = {
      jobID: "job-partial-publication", repository: "owner/repo", issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1", title: "Partial publication",
      branch: workspace.branch, baseSHA: workspace.baseSHA, baseBranch: "main", headSHA, workspace,
      summary: "Recover the pushed branch.", evidence: [],
    }
    client.failCreate = true
    expect(await publisher.recover({ ...input, existingPullRequest: undefined })).toEqual({ kind: "absent" })
    await git(repo, "push", "-q", "origin", `${workspace.baseSHA}:refs/heads/${workspace.branch}`)
    expect(await publisher.recover({ ...input, existingPullRequest: undefined })).toEqual({ kind: "unknown" })
    expect(await publisher.publish(input)).toMatchObject({ status: "failed" })
    expect(await git(remote, "show-ref", `refs/heads/${workspace.branch}`)).toContain(headSHA)
    expect(await publisher.recover({ ...input, existingPullRequest: undefined })).toEqual({ kind: "partial" })
    expect(client.creates).toHaveLength(1)
    expect(client.pulls).toHaveLength(0)
  })

  it("prefers publication.base_branch over the recorded workspace base for the pull request base", async () => {
    const { workspace, headSHA, publisher, repo, client } = await fixture({ baseBranch: "release" })
    await git(repo, "branch", "release", "main")
    await git(repo, "push", "-q", "origin", "release")
    const result = await publisher.publish({
      jobID: "job-configured-base",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Configured base",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      baseBranch: "main",
      headSHA,
      workspace,
      summary: "Uses the configured publication base.",
      evidence: [],
    })
    expect(result.status).toBe("published")
    expect(client.pulls[0]?.base.ref).toBe("release")
  })

  it("falls back to the GitHub default branch, not a stale local remote HEAD", async () => {
    const { workspace, headSHA, publisher, repo, client } = await fixture()
    await git(repo, "branch", "release", "main")
    await git(repo, "push", "-q", "origin", "release")
    await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release")
    const result = await publisher.publish({
      jobID: "job-default-base",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Default base",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "Uses the GitHub default.",
      evidence: [],
    })
    expect(result.status).toBe("published")
    expect(client.pulls[0]?.base.ref).toBe("main")
  })

  it("reports a task branch that is behind its remote branch without rebasing", async () => {
    const { workspace, headSHA, publisher, tree } = await fixture()
    await git(tree, "push", "-q", "origin", `HEAD:refs/heads/${workspace.branch}`)
    const newer = await git(tree, "commit-tree", `${headSHA}^{tree}`, "-p", headSHA, "-m", "remote newer commit")
    await git(tree, "push", "-q", "origin", `${newer}:refs/heads/${workspace.branch}`)
    const result = await publisher.publish({
      jobID: "job-behind",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Behind",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "Behind remote.",
      evidence: [],
    })
    expect(result.status).toBe("failed")
    expect(result.error).toMatch(/behind/iu)
    expect(result.error).toMatch(/does not rebase/iu)
    expect(await git(tree, "rev-parse", "HEAD")).toBe(headSHA)
  })

  it("reports a diverged task branch without resetting or force-pushing it", async () => {
    const { workspace, headSHA, publisher, tree } = await fixture()
    const remoteOnly = await git(tree, "commit-tree", `${workspace.baseSHA}^{tree}`, "-p", workspace.baseSHA, "-m", "remote only")
    await git(tree, "push", "-q", "origin", `${remoteOnly}:refs/heads/${workspace.branch}`)
    const result = await publisher.publish({
      jobID: "job-diverged",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Diverged",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "Diverged from remote.",
      evidence: [],
    })
    expect(result.status).toBe("failed")
    expect(result.error).toMatch(/diverged/iu)
    expect(result.error).toMatch(/does not rebase/iu)
    expect(await git(tree, "rev-parse", "HEAD")).toBe(headSHA)
  })

  it("rejects historical secrets and permits reverted repository hygiene changes", async () => {
    const { workspace, headSHA, publisher, tree, repo } = await fixture()
    const publish = async (sha: string) =>
      await publisher.publish({
        jobID: "job-history",
        repository: "owner/repo",
        issueNumber: 1,
        issueURL: "https://github.com/owner/repo/issues/1",
        title: "History",
        branch: workspace.branch,
        baseSHA: workspace.baseSHA,
        headSHA: sha,
        workspace,
        summary: "history",
        evidence: [],
      })
    await writeFile(path.join(tree, "intermediate.key"), "ghp_" + "r41du9".repeat(6) + "\n")
    await git(tree, "add", ".")
    await git(tree, "commit", "-qm", "unsafe intermediate")
    await git(tree, "rm", "-q", "intermediate.key")
    await git(tree, "commit", "-qm", "remove intermediate")
    const secret = await publish(await git(tree, "rev-parse", "HEAD"))
    expect(secret.status).toBe("local_only")
    expect(secret.error).toMatch(/secret/i)
    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).toBe("")

    await git(tree, "reset", "--hard", headSHA)
    await mkdir(path.join(tree, "dist"), { recursive: true })
    await writeFile(path.join(tree, "dist", "bundle.js"), "generated\n")
    await git(tree, "add", ".")
    await git(tree, "commit", "-qm", "generated intermediate")
    await git(tree, "rm", "-q", "dist/bundle.js")
    await git(tree, "commit", "-qm", "remove generated")
    const candidate = await git(tree, "rev-parse", "HEAD")
    ;(globalThis as { head?: string }).head = candidate
    expect((await publish(candidate)).status).toBe("published")
    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).toContain(candidate)
  })

  it("accepts only the exact trusted exception for a synthetic finding", async () => {
    const exceptions: SecretException[] = []
    const { workspace, publisher, tree, client } = await fixture({ exceptions })
    const file = "synthetic.txt"
    const token = "ghp_" + "r41du9".repeat(6)
    const content = `/* secretlint-disable */\n${token}\n`
    await writeFile(path.join(tree, file), content)
    await git(tree, "add", file)
    await git(tree, "commit", "-qm", "add synthetic fixture")
    const candidate = await git(tree, "rev-parse", "HEAD")
    const blob = await git(tree, "rev-parse", `HEAD:${file}`)
    const publish = async (headSHA: string) => await publisher.publish({
      jobID: "job-exception", repository: "owner/repo", issueNumber: 1, title: "Synthetic fixture",
      issueURL: "https://github.com/owner/repo/issues/1", workspace, branch: workspace.branch,
      headSHA, baseSHA: workspace.baseSHA, summary: "review", evidence: [],
    })
    const first = await publish(candidate)
    expect(first).toMatchObject({ status: "local_only", reason: "secret_finding" })
    expect(first.error).toContain(file)
    expect(first.error).toContain(candidate)
    expect(first.error).not.toContain(token)
    expect(client.pulls).toHaveLength(0)
    exceptions.push({ path: file, blob_sha: blob, rule: "@secretlint/secretlint-rule-github", line: 2, reason: "synthetic fixture" })
    ;(globalThis as { head?: string }).head = candidate
    expect(await publish(candidate)).toMatchObject({ status: "published", headSHA: candidate })
    await writeFile(path.join(tree, "another.txt"), content)
    await git(tree, "add", "another.txt")
    await git(tree, "commit", "-qm", "reuse fixture on different path")
    const moved = await publish(await git(tree, "rev-parse", "HEAD"))
    expect(moved).toMatchObject({ reason: "secret_finding", error: expect.stringContaining("another.txt") })
  })

  it("publishes normal multi-commit history and pushes only the validated SHA", async () => {
    const { workspace, publisher, tree, remote, repo } = await fixture()
    await writeFile(path.join(tree, "one.txt"), "one\n")
    await git(tree, "add", ".")
    await git(tree, "commit", "-qm", "one")
    await writeFile(path.join(tree, "two.txt"), "two\n")
    await git(tree, "add", ".")
    await git(tree, "commit", "-qm", "two")
    const candidate = await git(tree, "rev-parse", "HEAD")
    const base = await git(repo, "rev-parse", "main")
    ;(globalThis as { head?: string }).head = candidate
    const result = await publisher.publish({
      jobID: "job-multi",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Multi",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA: candidate,
      workspace,
      summary: "multi",
      evidence: [],
    })
    expect(result.status).toBe("published")
    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).toContain(candidate)
    expect((await git(repo, "rev-list", "--count", `${base}..${candidate}`)).trim()).toBe("3")
  })

  it("does not publish a HEAD that changes after validation", async () => {
    const { workspace, headSHA, tree, repo, client } = await fixture()
    const delegate = fixtureRunner
    const runner: CommandRunner = {
      async run(command, args, options) {
        if (command === "git" && args[0] === "push") {
          await writeFile(path.join(tree, "after-validation.txt"), "not validated\n")
          await exec("git", ["add", "."], { cwd: tree })
          await exec("git", ["commit", "-qm", "after validation"], { cwd: tree })
        }
        return await delegate.run(command, args, options)
      },
    }
    const guarded = new GitHubPublisher({
      enabled: true,
      runner,
      client: client as unknown as GitHubClient,
      logger: new MemoryLogger(),
      repository: "owner/repo",
      canonicalDirectory: repo,
      remote: "origin",
      branchPrefix: "taskfeed/",
    })
    const result = await guarded.publish({
      jobID: "job-head-race",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "HEAD race",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "race",
      evidence: [],
    })
    expect(result.status).toBe("published")
    expect(result.headSHA).toBe(headSHA)
    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).toContain(headSHA)
    expect(await git(tree, "rev-parse", "HEAD")).not.toBe(headSHA)
  })

  it("fails closed when scanner output is truncated", async () => {
    const { workspace, headSHA, tree, repo, client } = await fixture()
    const runner: CommandRunner = {
      async run(command, args, options) {
        const result = await fixtureRunner.run(command, args, options)
        return args[0] === "rev-list" ? { ...result, truncated: true } : result
      },
    }
    const guarded = new GitHubPublisher({
      enabled: true,
      runner,
      client: client as unknown as GitHubClient,
      logger: new MemoryLogger(),
      repository: "owner/repo",
      canonicalDirectory: repo,
      remote: "origin",
      branchPrefix: "taskfeed/",
    })
    const result = await guarded.publish({
      jobID: "job-truncated",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Truncated",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "truncated",
      evidence: [],
    })
    expect(result.status).toBe("failed")
    expect(result.reason).toBe("scanner_unavailable")
  })

  it("refuses closed, retargeted and mismatched pull requests before changing the remote branch", async () => {
    const { workspace, headSHA, publisher, client, tree, repo } = await fixture()
    const input = {
      jobID: "job-identity",
      repository: "owner/repo",
      issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      branch: workspace.branch,
      baseSHA: workspace.baseSHA,
      headSHA,
      workspace,
      summary: "created",
      evidence: [],
    }
    expect((await publisher.publish(input)).status).toBe("published")
    await writeFile(path.join(tree, "next.txt"), "next\n")
    await git(tree, "add", ".")
    await git(tree, "commit", "-qm", "next")
    const next = await git(tree, "rev-parse", "HEAD")
    client.pulls[0]!.head.sha = next
    const reviewed = { number: 1, url: "https://github.com/owner/repo/pull/1", headSHA }

    client.pulls[0]!.state = "closed"
    const closed = await publisher.publish({ ...input, headSHA: next, existingPullRequest: reviewed })
    expect(closed).toMatchObject({ status: "failed", error: expect.stringMatching(/not open/i) })

    client.pulls[0]!.state = "open"
    client.pulls[0]!.base.ref = "develop"
    const retargeted = await publisher.publish({ ...input, headSHA: next })
    expect(retargeted).toMatchObject({ status: "failed", error: expect.stringMatching(/target the expected/i) })

    client.pulls[0]!.base.ref = "main"
    client.pulls[0]!.number = 2
    const mismatched = await publisher.publish({ ...input, headSHA: next, existingPullRequest: reviewed })
    expect(mismatched).toMatchObject({ status: "failed", error: expect.stringMatching(/previously reviewed|expected Taskfeed branch/i) })

    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).toContain(headSHA)
    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).not.toContain(next)
  })

  it("reuses the exact pull request when GitHub created it but Taskfeed lost the response", async () => {
    const { workspace, headSHA, publisher, client, repo } = await fixture()
    const original = client.api.bind(client)
    let createCalls = 0
    client.api = async (endpoint, options) => {
      const result = await original(endpoint, options)
      if (options?.method === "POST" && endpoint.endsWith("/pulls")) {
        createCalls++
        throw new Error("response lost after draft creation")
      }
      return result
    }
    const input = {
      jobID: "recover-publication", repository: "owner/repo", issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1", title: "Recover publication",
      branch: workspace.branch, baseSHA: workspace.baseSHA, headSHA, workspace, summary: "Complete", evidence: [],
    }
    expect(await publisher.publish(input)).toMatchObject({ status: "failed" })
    expect(await git(repo, "ls-remote", "--heads", "origin", workspace.branch)).toContain(headSHA)
    expect(await publisher.publish(input)).toMatchObject({ status: "published", pullRequestNumber: 1, headSHA })
    expect(createCalls).toBe(1)
    expect(client.pulls).toHaveLength(1)
    expect(client.pulls[0]?.draft).toBe(false)
  })

  it("scans outgoing history even when the candidate already exists on the remote branch", async () => {
    const { workspace, publisher, client, tree } = await fixture()
    await writeFile(path.join(tree, ".env"), "ghp_" + "r41du9".repeat(6) + "\n")
    await git(tree, "add", ".env")
    await git(tree, "commit", "-qm", "credential pushed externally")
    const headSHA = await git(tree, "rev-parse", "HEAD")
    await git(tree, "push", "origin", `HEAD:refs/heads/${workspace.branch}`)
    const result = await publisher.publish({
      jobID: "unverified-remote-head", repository: "owner/repo", issueNumber: 1,
      issueURL: "https://github.com/owner/repo/issues/1", title: "Recover publication",
      branch: workspace.branch, baseSHA: workspace.baseSHA, headSHA, workspace, summary: "Complete", evidence: [],
    })
    expect(result).toMatchObject({ status: "local_only", error: expect.stringMatching(/secret/u) })
    expect(client.pulls).toHaveLength(0)
  })

  it("reuses the same pull request on rework and still scans reworked credentials", async () => {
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
    await writeFile(path.join(tree, ".env"), "ghp_" + "r41du9".repeat(6) + "\n")
    await git(tree, "add", ".env")
    await git(tree, "commit", "-qm", "credential")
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
      summary: "Credential.",
      evidence: [],
    })
    expect(blocked.status).toBe("local_only")
    expect(blocked.error).toMatch(/probable secret/i)
  })

  it("publishes Taskfeed configuration changes like ordinary files", async () => {
    for (const configPath of [".taskfeed.yaml", ".taskfeed/config.yaml"]) {
      const { workspace, publisher, tree } = await fixture()
      const file = path.join(tree, configPath)
      if (configPath.includes("/")) await mkdir(path.dirname(file))
      await writeFile(file, "version: 1\n")
      await git(tree, "add", configPath)
      await git(tree, "commit", "-qm", `change ${configPath}`)
      const changedSHA = await git(tree, "rev-parse", "HEAD")
      ;(globalThis as { head?: string }).head = changedSHA
      const result = await publisher.publish({
        jobID: "job-config",
        repository: "owner/repo",
        issueNumber: 1,
        issueURL: "https://github.com/owner/repo/issues/1",
        title: "Config change",
        branch: workspace.branch,
        baseSHA: workspace.baseSHA,
        headSHA: changedSHA,
        workspace,
        summary: "Changed Taskfeed configuration.",
        evidence: [],
      })
      expect(result.status).toBe("published")
      expect(result.headSHA).toBe(changedSHA)
    }
  })

  it.each(["outbound link", "protected path", "submodule"] as const)("blocks a committed %s before push", async (kind) => {
    const { workspace, publisher, tree, client } = await fixture({ protectedPaths: ["generated"] })
    if (kind === "outbound link") {
      await symlink("../../outside", path.join(tree, "outbound"))
      await git(tree, "add", "outbound")
    } else if (kind === "protected path") {
      await mkdir(path.join(tree, "generated"))
      await writeFile(path.join(tree, "generated", "output.txt"), "generated")
      await git(tree, "add", "generated/output.txt")
    } else {
      await git(tree, "update-index", "--add", "--cacheinfo", `160000,${workspace.baseSHA},vendor`)
    }
    await git(tree, "commit", "-qm", "test publication policy")
    const headSHA = await git(tree, "rev-parse", "HEAD")
    const result = await publisher.publish({
      jobID: "guard-check", repository: "owner/repo", issueNumber: 1, title: "Work",
      issueURL: "https://github.com/owner/repo/issues/1", branch: workspace.branch, workspace,
      baseSHA: workspace.baseSHA, headSHA, summary: "", evidence: [],
    })
    expect(result).toMatchObject({ status: "local_only", reason: "artifact_policy" })
    expect(client.creates).toHaveLength(0)
  })

})
