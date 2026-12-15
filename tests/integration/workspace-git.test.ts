import { execFile } from "node:child_process"
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import type { Job } from "../../src/core/job.js"
import type { Workspace } from "../../src/core/types.js"
import { ExecaCommandRunner, type CommandRunner } from "../../src/util/process.js"
import { GitWorktreeApi } from "../../src/workspaces/git.js"
import { NativeWorkspaceProvider } from "../../src/workspaces/native.js"
import { MemoryLogger } from "../helpers/memory.js"

const exec = promisify(execFile)
const dirs: string[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd })).stdout.trim()
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-git-workspace-"))
  dirs.push(root)
  const repo = path.join(root, "repo")
  const remote = path.join(root, "remote.git")
  await mkdir(repo)
  await git(repo, "init", "-q", "--initial-branch=main")
  await git(repo, "config", "user.name", "Taskfeed Test")
  await git(repo, "config", "user.email", "taskfeed@example.invalid")
  await writeFile(path.join(repo, "README.md"), "hello\n")
  await git(repo, "add", "README.md")
  await git(repo, "commit", "-q", "-m", "initial")
  await mkdir(remote)
  await git(remote, "init", "--bare", "-q", "--initial-branch=main")
  await git(repo, "remote", "add", "origin", remote)
  await git(repo, "push", "-q", "-u", "origin", "main")
  await git(repo, "remote", "set-head", "origin", "main")
  const runner = new ExecaCommandRunner()
  const api = new GitWorktreeApi({ canonicalDirectory: repo, runner })
  const provider = providerFor(repo, api, runner)
  const plans: NonNullable<Job["plan"]>[] = []
  const prepare = async (input: {
    jobID: string; issueNumber: number; title: string; plan?: NonNullable<Job["plan"]>;
  }) => await provider.prepare({
    ...input,
    onPlan: async (plan) => { plans.push(plan) },
  })
  return { root, repo, remote, runner, api, provider, plans, prepare }
}

function providerFor(repo: string, worktree: GitWorktreeApi, runner: CommandRunner) {
  return new NativeWorkspaceProvider({
    worktree, runner, logger: new MemoryLogger(), projectID: "project", projectKey: "project-key",
    canonicalDirectory: repo, branchPrefix: "taskfeed/", remote: "origin", localOnly: false,
  })
}

async function advanceRemote(repo: string, remoteName: string, file: string): Promise<string> {
  await git(repo, "fetch", "-q", remoteName)
  const parent = await git(repo, "rev-parse", `refs/remotes/${remoteName}/main`)
  const tree = await git(repo, "rev-parse", `${parent}^{tree}`)
  const tip = await git(repo, "commit-tree", tree, "-p", parent, "-m", `advance ${file}`)
  await git(repo, "push", "-q", remoteName, `${tip}:refs/heads/main`)
  await git(repo, "update-ref", `refs/remotes/${remoteName}/main`, parent)
  return tip
}

function planFor(workspace: Workspace): NonNullable<Job["plan"]> {
  return {
    branch: workspace.branch,
    name: path.basename(workspace.directory),
    baseBranch: workspace.baseBranch!,
    baseSHA: workspace.baseSHA,
    remote: "origin",
    plannedAt: 1,
  }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("standalone Git worktree API", () => {
  it("creates, lists and removes detached worktrees under the deterministic root", async () => {
    const f = await fixture()
    const base = await git(f.repo, "rev-parse", "HEAD")
    const created = await f.api.create({ projectID: "project", name: "manual-task", from: base })
    expect(created.directory).toBe(path.join(f.root, ".taskfeed-worktrees", "repo", "manual-task"))
    expect(await git(created.directory, "rev-parse", "HEAD")).toBe(base)
    expect(await git(created.directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD")

    const inventory = await f.api.list({ projectID: "project" })
    const listed = await Promise.all(inventory.map(async (entry) => await realpath(entry.directory)))
    expect(listed).toContain(await realpath(f.repo))
    expect(listed).toContain(await realpath(created.directory))

    const linked = await realpath(created.directory)
    await f.api.remove({ projectID: "project", directory: linked, force: false })
    await expect(lstat(created.directory)).rejects.toMatchObject({ code: "ENOENT" })
    const remaining = await Promise.all((await f.api.list({ projectID: "project" }))
      .map(async (entry) => await realpath(entry.directory)))
    expect(remaining).not.toContain(linked)
  })

  it("rejects unsafe names, revisions and roots before invoking Git", async () => {
    const calls: string[][] = []
    const runner: CommandRunner = {
      async run(command, args) {
        calls.push([...args])
        return { command, args: [...args], exitCode: 0, stdout: "", stderr: "" }
      },
    }
    const api = new GitWorktreeApi({ canonicalDirectory: "/tmp/canonical", runner })
    for (const name of ["../escape", "a/b", ".hidden", "..", "", undefined]) {
      await expect(api.create({ projectID: "project", name, from: "HEAD" })).rejects.toThrow(/worktree name/u)
    }
    for (const from of ["--upload-pack=evil", "-h", "main..HEAD", "refs/heads/main; touch pwned", "main/"]) {
      await expect(api.create({ projectID: "project", name: "safe", from })).rejects.toThrow(/revision/u)
    }
    expect(calls).toEqual([])
    expect(() => new GitWorktreeApi({
      canonicalDirectory: "/tmp/canonical", worktreeRoot: "/tmp/canonical/trees",
    })).toThrow(/outside/u)
  })

  it("refuses canonical, foreign and out-of-root removals", async () => {
    const f = await fixture()
    await expect(f.api.remove({ projectID: "project", directory: f.repo, force: false }))
      .rejects.toThrow(/canonical|outside/u)
    const root = path.join(f.root, ".taskfeed-worktrees", "repo")
    await mkdir(root, { recursive: true })
    const foreign = path.join(root, "foreign")
    await mkdir(foreign)
    await expect(f.api.remove({ projectID: "project", directory: foreign, force: false }))
      .rejects.toThrow(/inventory/u)

    const outside = path.join(f.root, "outside-worktree")
    await git(f.repo, "worktree", "add", "--detach", outside, "HEAD")
    await expect(f.api.remove({ projectID: "project", directory: outside, force: false }))
      .rejects.toThrow(/outside/u)
    expect(await git(f.repo, "worktree", "list", "--porcelain")).toContain(outside)
  })
})

describe("NativeWorkspaceProvider over real Git worktrees", () => {
  it("creates task worktrees and recovers them after restart despite remote advances", async () => {
    const f = await fixture()
    const first = await f.prepare({ jobID: "job-1", issueNumber: 1, title: "Portable worktree" })
    expect(first.branch).toMatch(/^taskfeed\/issue-1-/u)
    expect(await git(first.directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe(first.branch)
    expect((await f.provider.state(first)).clean).toBe(true)

    const advanced = await advanceRemote(f.repo, "origin", "advanced.txt")
    expect(advanced).not.toBe(first.baseSHA)

    const api = new GitWorktreeApi({ canonicalDirectory: f.repo, runner: f.runner })
    const restarted = providerFor(f.repo, api, f.runner)
    const recovered = await restarted.prepare({
      jobID: "job-1", issueNumber: 1, title: "Portable worktree", plan: planFor(first),
    })
    expect(recovered).toMatchObject({
      directory: first.directory, branch: first.branch,
      baseBranch: first.baseBranch, baseSHA: first.baseSHA,
    })
    expect(await git(recovered.directory, "rev-parse", "HEAD")).toBe(first.baseSHA)

    const secondPlans: NonNullable<Job["plan"]>[] = []
    const second = await restarted.prepare({
      jobID: "job-2", issueNumber: 2, title: "Second task",
      onPlan: async (plan) => { secondPlans.push(plan) },
    })
    expect(second.directory).not.toBe(first.directory)
    expect(second.baseSHA).toBe(advanced)
    expect(secondPlans).toHaveLength(1)
    const inventory = await Promise.all((await api.list({ projectID: "project" }))
      .map(async (entry) => await realpath(entry.directory)))
    expect(inventory).toContain(await realpath(first.directory))
    expect(inventory).toContain(await realpath(second.directory))
  })

  it("prepares, validates and replaces a conflict resolution in the assigned worktree", async () => {
    const f = await fixture()
    const workspace = await f.prepare({ jobID: "job-conflict", issueNumber: 34, title: "Resolve a target conflict" })
    await writeFile(path.join(workspace.directory, "README.md"), "implementation side\n")
    await git(workspace.directory, "add", "README.md")
    await git(workspace.directory, "commit", "-qm", "implementation")
    const implementation = await git(workspace.directory, "rev-parse", "HEAD")
    await writeFile(path.join(f.repo, "README.md"), "incoming side\n")
    await git(f.repo, "add", "README.md")
    await git(f.repo, "commit", "-qm", "target change")
    await git(f.repo, "push", "-q", "origin", "main")

    const job = {
      workspace,
      artifact: {
        number: 34, url: "https://example.test/pull/34", sha: implementation,
        branch: workspace.branch, base: "main",
      },
      plan: planFor(workspace),
      conflict: { deliveryID: "pr-comment:34", agent: "build", automatic: false },
    } as Job
    let targetSHA = ""
    await f.provider.prepareConflict(job, (sha) => { targetSHA = sha })
    expect(targetSHA).toMatch(/^[0-9a-f]{40}$/u)
    expect(targetSHA).not.toBe(implementation)
    await expect(f.provider.canReplaceConflict(job)).resolves.toBe(true)
    await expect(exec("git", ["merge", "--no-edit", targetSHA], { cwd: workspace.directory })).rejects.toBeDefined()
    await expect(f.provider.validateConflict(
      { ...job, conflict: { ...job.conflict!, targetSHA } }, implementation,
    )).rejects.toThrow(/clean|unmerged|unfinished/u)

    await writeFile(path.join(workspace.directory, "README.md"), "implementation side\nincoming side\n")
    await git(workspace.directory, "add", "README.md")
    await git(workspace.directory, "commit", "-qm", "resolve target conflict")
    const resolved = await git(workspace.directory, "rev-parse", "HEAD")
    await expect(f.provider.validateConflict(
      { ...job, conflict: { ...job.conflict!, targetSHA } }, resolved,
    )).resolves.toBeUndefined()
    await expect(f.provider.canReplaceConflict(
      { ...job, conflict: { ...job.conflict!, targetSHA } },
    )).resolves.toBe(false)
  })

  it("refuses dirty, untracked and ignored worktrees and removes clean ones without deleting branches", async () => {
    const f = await fixture()
    const workspace = await f.prepare({ jobID: "job-clean", issueNumber: 8, title: "Safe removal" })

    await writeFile(path.join(workspace.directory, "README.md"), "dirty\n")
    await expect(f.provider.cleanup(workspace)).rejects.toThrow(/uncommitted/u)
    await git(workspace.directory, "checkout", "--", "README.md")

    await writeFile(path.join(workspace.directory, "untracked.txt"), "keep\n")
    await expect(f.provider.cleanup(workspace)).rejects.toThrow(/uncommitted/u)
    await rm(path.join(workspace.directory, "untracked.txt"))

    const excludes = path.join(f.root, "excludes")
    await writeFile(excludes, "ignored.txt\n")
    await git(f.repo, "config", "core.excludesFile", excludes)
    await writeFile(path.join(workspace.directory, "ignored.txt"), "ignored\n")
    expect((await f.provider.state(workspace)).clean).toBe(true)
    await expect(f.provider.cleanup(workspace)).rejects.toThrow(/unpreserved/u)
    await rm(path.join(workspace.directory, "ignored.txt"))

    await f.provider.cleanup(workspace)
    expect(await git(f.repo, "branch", "--list", workspace.branch)).toContain(workspace.branch)
    expect(await readFile(path.join(f.repo, "README.md"), "utf8")).toBe("hello\n")
    await expect(lstat(workspace.directory)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(f.provider.cleanup(workspace)).rejects.toThrow(/no longer exists/u)
  })
})
