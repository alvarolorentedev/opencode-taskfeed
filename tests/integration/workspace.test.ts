import { execFile } from "node:child_process"
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { NativeWorkspaceProvider, type NativeWorktreeApi } from "../../src/workspaces/native.js"
import { WorkspacePreparationError } from "../../src/core/ports.js"
import type { Job } from "../../src/core/job.js"
import type { WorkspacePlan } from "../../src/core/types.js"
import { CommandFailure, ExecaCommandRunner, type CommandRunner, type CommandResult } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"

const exec = promisify(execFile)
const dirs: string[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd })
  return result.stdout.trim()
}

interface PrepareInput {
  jobID: string
  issueNumber: number
  title: string
  baseBranch?: string
  plan?: WorkspacePlan
  onPlan?: (plan: WorkspacePlan) => Promise<void>
}

interface FixtureOptions {
  remote?: boolean
  remoteName?: string
  providerRemote?: string
  localOnly?: boolean
  createdDirectory?: (repo: string, worktree: string) => Promise<string>
  onCreate?: () => void
  failCreate?: number
  runner?: CommandRunner
}

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-workspace-"))
  dirs.push(root)
  const repo = path.join(root, "repo")
  const remote = path.join(root, "remote.git")
  const trees = path.join(root, "trees")
  await mkdir(repo)
  await mkdir(trees)
  await git(repo, "init", "-q", "--initial-branch=main")
  await git(repo, "config", "user.name", "Test")
  await git(repo, "config", "user.email", "test@example.invalid")
  await writeFile(path.join(repo, "README.md"), "hello\n")
  await git(repo, "add", "README.md")
  await git(repo, "commit", "-q", "-m", "initial")
  const remoteName = options.remoteName ?? "origin"
  if (options.remote !== false) {
    await mkdir(remote)
    await git(remote, "init", "--bare", "-q", "--initial-branch=main")
    await git(repo, "remote", "add", remoteName, remote)
    await git(repo, "push", "-q", "-u", remoteName, "main")
    await git(repo, "remote", "set-head", remoteName, "main")
  }
  const runner = options.runner ?? new ExecaCommandRunner()
  const worktrees = makeWorktrees(repo, trees, options)
  const provider = makeProvider(
    repo,
    worktrees,
    runner,
    options.providerRemote ?? (options.remote === false ? "origin" : remoteName),
    options.localOnly ?? false,
  )
  const plans: WorkspacePlan[] = []
  const prepare = async (input: PrepareInput) =>
    await provider.prepare({
      ...input,
      onPlan: input.onPlan ?? (async (plan) => {
        plans.push(plan)
      }),
    })
  return { root, repo, remote, trees, runner, worktrees, provider, prepare, plans, remoteName }
}

function makeWorktrees(repo: string, trees: string, options: FixtureOptions = {}): NativeWorktreeApi {
  let remainingFailures = options.failCreate ?? 0
  return {
    async create(input) {
      options.onCreate?.()
      if (remainingFailures > 0) {
        remainingFailures--
        throw new Error("simulated worktree creation failure")
      }
      const worktree = path.join(trees, input.name ?? "worktree")
      const directory = options.createdDirectory ? await options.createdDirectory(repo, worktree) : worktree
      if (!options.createdDirectory) await git(repo, "worktree", "add", "--detach", directory, input.branch ?? "HEAD")
      return { directory }
    },
    async list() {
      const output = await git(repo, "worktree", "list", "--porcelain")
      return output
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => ({ directory: line.slice("worktree ".length) }))
    },
    async remove(input) {
      await git(repo, "worktree", "remove", ...(input.force ? ["--force"] : []), input.directory)
    },
  }
}

function makeProvider(repo: string, worktree: NativeWorktreeApi, runner: CommandRunner, remote: string, localOnly: boolean) {
  return new NativeWorkspaceProvider({
    worktree,
    runner,
    logger: new MemoryLogger(),
    projectID: "project",
    canonicalDirectory: repo,
    branchPrefix: "taskfeed/",
    remote,
    localOnly,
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

function planFor(workspace: { branch: string; directory: string; baseBranch?: string; baseSHA: string }): WorkspacePlan {
  return {
    branch: workspace.branch,
    name: path.basename(workspace.directory),
    baseBranch: workspace.baseBranch!,
    baseSHA: workspace.baseSHA,
    remote: "origin",
    plannedAt: 1,
  }
}

async function pushExternalRevision(input: { root: string; remote: string; workspace: { directory: string; branch: string } }) {
  const { workspace, root, remote } = input
  await writeFile(path.join(workspace.directory, "candidate.txt"), "Taskfeed candidate\n")
  await git(workspace.directory, "add", "candidate.txt")
  await git(workspace.directory, "commit", "-qm", "Taskfeed candidate")
  const original = await git(workspace.directory, "rev-parse", "HEAD")
  await git(workspace.directory, "push", "-q", "origin", `HEAD:refs/heads/${workspace.branch}`)

  const maintainer = path.join(root, "maintainer")
  await exec("git", ["clone", "--quiet", remote, maintainer], { cwd: root })
  await git(maintainer, "fetch", "-q", "origin", `${workspace.branch}:refs/remotes/origin/${workspace.branch}`)
  await git(maintainer, "switch", "-q", "--track", "-c", workspace.branch, `origin/${workspace.branch}`)
  await git(maintainer, "config", "user.name", "Maintainer")
  await git(maintainer, "config", "user.email", "maintainer@example.invalid")
  await writeFile(path.join(maintainer, "maintainer-fix.txt"), "External correction\n")
  await git(maintainer, "add", "maintainer-fix.txt")
  await git(maintainer, "commit", "-qm", "Maintainer correction")
  const updated = await git(maintainer, "rev-parse", "HEAD")
  await git(maintainer, "push", "-q", "origin", `HEAD:refs/heads/${workspace.branch}`)
  return { original, updated }
}

async function rejection(promise: Promise<unknown>): Promise<WorkspacePreparationError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof WorkspacePreparationError) return error
    throw error
  }
  throw new Error("expected workspace preparation to fail")
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("native worktree isolation", () => {

  it("leaves a different existing linked worktree untouched when OpenCode returns it", async () => {
    const { repo, trees, prepare } = await fixture({
      createdDirectory: async (_repo, requested) => path.join(path.dirname(requested), "other-job"),
    })
    const other = path.join(trees, "other-job")
    await git(repo, "worktree", "add", "-b", "taskfeed/other-job", other)
    const head = await git(other, "rev-parse", "HEAD")

    await expect(prepare({ jobID: "job-new", issueNumber: 9, title: "Protect another job" }))
      .rejects.toMatchObject({ code: "workspace_conflict" })
    expect(await git(other, "branch", "--show-current")).toBe("taskfeed/other-job")
    expect(await git(other, "rev-parse", "HEAD")).toBe(head)
    expect(await git(repo, "branch", "--list", "taskfeed/issue-9-*")).toBe("")
  })

  it("rejects a foreign repository that matches the requested worktree name", async () => {
    let foreign = ""
    const { prepare } = await fixture({
      createdDirectory: async (repo, requested) => {
        await git(repo, "clone", "--quiet", repo, requested)
        foreign = requested
        return requested
      },
    })

    await expect(prepare({ jobID: "job-new", issueNumber: 9, title: "Protect foreign Git checkout" }))
      .rejects.toMatchObject({ code: "workspace_conflict" })
    expect(await git(foreign, "branch", "--show-current")).toBe("main")
  })

  it("creates a branch in a linked worktree and preserves the canonical checkout", async () => {
    const { repo, prepare, provider } = await fixture()
    const before = await readFile(path.join(repo, "README.md"), "utf8")
    const workspace = await prepare({ jobID: "job-1", issueNumber: 7, title: "Fix timeout" })
    expect(workspace.branch).toMatch(/^taskfeed\/issue-7-/)
    expect(workspace.directory).not.toBe(repo)
    expect(await git(workspace.directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe(workspace.branch)
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe(before)
    expect((await provider.state(workspace)).clean).toBe(true)
  })

  it("starts from the latest fetched remote commit when local main and its tracking ref are stale", async () => {
    const { repo, prepare } = await fixture()
    const stale = await git(repo, "rev-parse", "main")
    const latest = await advanceRemote(repo, "origin", "remote-1.txt")
    expect(await git(repo, "rev-parse", "HEAD")).toBe(stale)
    expect(await git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(stale)

    const first = await prepare({ jobID: "job-latest", issueNumber: 10, title: "Fresh base" })
    expect(first).toMatchObject({ baseBranch: "main", baseSHA: latest })
    expect(await git(first.directory, "rev-parse", "HEAD")).toBe(latest)
    expect(await git(repo, "rev-parse", "HEAD")).toBe(stale)

    const next = await advanceRemote(repo, "origin", "remote-2.txt")
    const second = await prepare({ jobID: "job-next", issueNumber: 11, title: "Next base" })
    expect(second.baseSHA).toBe(next)
    expect(second.baseSHA).not.toBe(first.baseSHA)
    expect(await git(second.directory, "rev-parse", "HEAD")).toBe(next)
    expect(await git(first.directory, "rev-parse", "HEAD")).toBe(latest)
  })

  it("fast-forwards a clean assigned worktree to an externally updated PR revision", async () => {
    const f = await fixture()
    const workspace = await f.prepare({ jobID: "job-external-revision", issueNumber: 45, title: "Accept maintainer changes" })
    const { original, updated } = await pushExternalRevision({ root: f.root, remote: f.remote, workspace })
    const job = {
      workspace, plan: planFor(workspace), artifact: {
        number: 45, url: "https://github.com/example/repo/pull/45", sha: updated,
        branch: workspace.branch, base: "main",
      },
    } as Job

    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(original)
    await f.provider.syncRevision(job)
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(updated)
    expect((await f.provider.state(workspace)).clean).toBe(true)
    expect(await readFile(path.join(workspace.directory, "maintainer-fix.txt"), "utf8")).toBe("External correction\n")
  })

  it("preserves local work and explains why an external revision cannot be fast-forwarded", async () => {
    const f = await fixture()
    const workspace = await f.prepare({ jobID: "job-dirty-external-revision", issueNumber: 46, title: "Preserve local work" })
    const { original, updated } = await pushExternalRevision({ root: f.root, remote: f.remote, workspace })
    await writeFile(path.join(workspace.directory, "local-work.txt"), "Keep this work\n")
    const job = {
      workspace, plan: planFor(workspace), artifact: {
        number: 46, url: "https://github.com/example/repo/pull/46", sha: updated,
        branch: workspace.branch, base: "main",
      },
    } as Job

    await expect(f.provider.syncRevision(job)).rejects.toThrow(/uncommitted work: local-work.txt/u)
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(original)
    expect(await readFile(path.join(workspace.directory, "local-work.txt"), "utf8")).toBe("Keep this work\n")
  })

  it("pins the target commit and validates a publishable conflict resolution in the same worktree", async () => {
    const { repo, prepare, provider } = await fixture()
    const workspace = await prepare({ jobID: "job-conflict", issueNumber: 34, title: "Resolve a target conflict" })
    await writeFile(path.join(workspace.directory, "README.md"), "implementation side\n")
    await git(workspace.directory, "add", "README.md")
    await git(workspace.directory, "commit", "-qm", "implementation")
    const implementation = await git(workspace.directory, "rev-parse", "HEAD")

    await writeFile(path.join(repo, "README.md"), "incoming side\n")
    await git(repo, "add", "README.md")
    await git(repo, "commit", "-qm", "target change")
    await git(repo, "push", "-q", "origin", "main")

    const job = {
      workspace, artifact: { number: 34, url: "https://github.com/example/repo/pull/34", sha: implementation,
        branch: workspace.branch, base: "main" },
      plan: planFor(workspace), conflict: { deliveryID: "pr-comment:34", agent: "build", automatic: false },
    } as Job
    let targetSHA = ""
    await provider.prepareConflict(job, (sha) => { targetSHA = sha })
    expect(targetSHA).toMatch(/^[0-9a-f]{40}$/u)
    expect(targetSHA).not.toBe(implementation)
    await expect(provider.canReplaceConflict(job)).resolves.toBe(true)
    await expect(exec("git", ["merge", "--no-edit", targetSHA], { cwd: workspace.directory })).rejects.toBeDefined()
    await expect(provider.validateConflict({ ...job, conflict: { ...job.conflict!, targetSHA } }, implementation)).rejects.toThrow(/clean|unmerged|unfinished/u)

    await writeFile(path.join(workspace.directory, "README.md"), "implementation side\nincoming side\n")
    await git(workspace.directory, "add", "README.md")
    await git(workspace.directory, "commit", "-qm", "resolve target conflict")
    const resolved = await git(workspace.directory, "rev-parse", "HEAD")
    await expect(provider.validateConflict({ ...job, conflict: { ...job.conflict!, targetSHA } }, resolved)).resolves.toBeUndefined()
    await expect(provider.canReplaceConflict({ ...job, conflict: { ...job.conflict!, targetSHA } })).resolves.toBe(false)
  })

  it("starts the next task from the commit that merged the previous task branch", async () => {
    const { repo, prepare } = await fixture()
    const first = await prepare({ jobID: "job-merged-1", issueNumber: 27, title: "First task" })
    await writeFile(path.join(first.directory, "merged.txt"), "merged work\n")
    await git(first.directory, "add", "merged.txt")
    await git(first.directory, "commit", "-qm", "task implementation")
    const branchTip = await git(first.directory, "rev-parse", "HEAD")
    const remoteTip = await git(repo, "rev-parse", "refs/remotes/origin/main")
    const merge = await git(repo, "commit-tree", `${branchTip}^{tree}`, "-p", remoteTip, "-m", "Merge reviewed task branch")
    await git(repo, "push", "-q", "origin", `${merge}:refs/heads/main`)
    await git(repo, "update-ref", "refs/remotes/origin/main", remoteTip)

    const second = await prepare({ jobID: "job-merged-2", issueNumber: 28, title: "Second task" })
    expect(second.baseSHA).toBe(merge)
    expect(await git(second.directory, "rev-parse", "HEAD")).toBe(merge)
    expect(await readFile(path.join(second.directory, "merged.txt"), "utf8")).toBe("merged work\n")
  })

  it("resolves an omitted base from the remote default instead of local main or a guessed branch", async () => {
    const { repo, prepare, remote } = await fixture()
    const main = await git(repo, "rev-parse", "main")
    await git(repo, "switch", "-q", "-c", "trunk")
    await writeFile(path.join(repo, "trunk.txt"), "trunk\n")
    await git(repo, "add", "trunk.txt")
    await git(repo, "commit", "-q", "-m", "trunk tip")
    const trunk = await git(repo, "rev-parse", "HEAD")
    await git(repo, "push", "-q", "-u", "origin", "trunk")
    await git(repo, "switch", "-q", "main")
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/trunk")
    expect(main).not.toBe(trunk)

    const workspace = await prepare({ jobID: "job-default", issueNumber: 12, title: "Remote default" })
    expect(workspace).toMatchObject({ baseBranch: "trunk", baseSHA: trunk })
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(trunk)
  })

  it("honours a custom remote and custom base branch", async () => {
    const { repo, prepare } = await fixture({ remoteName: "upstream" })
    await git(repo, "switch", "-q", "-c", "develop")
    await writeFile(path.join(repo, "develop.txt"), "develop\n")
    await git(repo, "add", "develop.txt")
    await git(repo, "commit", "-q", "-m", "develop tip")
    const develop = await git(repo, "rev-parse", "HEAD")
    await git(repo, "push", "-q", "-u", "upstream", "develop")
    await git(repo, "switch", "-q", "main")

    const workspace = await prepare({
      jobID: "job-custom",
      issueNumber: 13,
      title: "Custom base",
      baseBranch: "develop",
    })
    expect(workspace).toMatchObject({ baseBranch: "develop", baseSHA: develop })
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(develop)
  })

  it.each(["--upload-pack=evil", "-h", "main..HEAD", "refs/heads/main; touch pwned", "main/"])(
    "rejects a hostile configured base branch %s before touching Git",
    async (baseBranch) => {
      const { prepare, plans } = await fixture()
      const error = await rejection(prepare({
        jobID: "job-hostile-ref", issueNumber: 31, title: "Hostile ref", baseBranch,
      }))
      expect(error.code).toBe("base_branch_missing")
      expect(plans).toHaveLength(0)
    },
  )

  it("refuses a missing configured remote and a missing base branch without creating anything", async () => {    const missingRemote = await fixture({ providerRemote: "missing" })
    const remoteError = await rejection(missingRemote.prepare({
      jobID: "job-missing-remote", issueNumber: 14, title: "Missing remote",
    }))
    expect(remoteError.code).toBe("remote_unavailable")
    expect(await git(missingRemote.repo, "branch", "--list", "taskfeed/*")).toBe("")

    const { repo, prepare } = await fixture()
    const missingBranch = await rejection(prepare({
      jobID: "job-missing-branch", issueNumber: 15, title: "Missing branch", baseBranch: "does-not-exist",
    }))
    expect(missingBranch.code).toBe("base_branch_missing")
    expect(await git(repo, "branch", "--list", "taskfeed/*")).toBe("")
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gmu)).toHaveLength(1)
  })

  it.each(["ls-remote", "fetch"])("retries a rejected %s timeout before worktree creation", async (operation) => {
    const real = new ExecaCommandRunner()
    let timeout = true
    const runner: CommandRunner = {
      async run(command, args, options) {
        if (timeout && args[0] === operation) {
          timeout = false
          throw new CommandFailure({ command, args, exitCode: 124, stdout: "", stderr: "command timed out" })
        }
        return await real.run(command, args, options)
      },
    }
    const { prepare, plans } = await fixture({ runner })
    const task = { jobID: "job-timeout", issueNumber: 16, title: "Retry timed-out fetch" }

    await expect(prepare(task)).rejects.toMatchObject({ code: "fetch_failed", transient: true })
    expect(plans).toHaveLength(0)
    await expect(prepare(task)).resolves.toMatchObject({ baseBranch: "main" })
  })

  it("does not use stale refs when fetching fails, and succeeds on retry", async () => {
    let failed = false
    class FailFetchOnce implements CommandRunner {
      private readonly inner = new ExecaCommandRunner()
      async run(command: string, args: readonly string[], options?: Parameters<CommandRunner["run"]>[2]): Promise<CommandResult> {
        if (!failed && command === "git" && args[0] === "fetch") {
          failed = true
          return { command, args, exitCode: 128, stdout: "", stderr: "fatal: unable to access remote: Could not resolve host" }
        }
        return await this.inner.run(command, args, options)
      }
    }
    const { repo, prepare } = await fixture({ runner: new FailFetchOnce() })
    const latest = await advanceRemote(repo, "origin", "remote-fetch.txt")
    const error = await rejection(prepare({ jobID: "job-fetch", issueNumber: 16, title: "Fetch retry" }))
    expect(error).toMatchObject({ code: "fetch_failed", transient: true })
    expect(await git(repo, "branch", "--list", "taskfeed/*")).toBe("")

    const workspace = await prepare({ jobID: "job-fetch", issueNumber: 16, title: "Fetch retry" })
    expect(workspace.baseSHA).toBe(latest)
  })

  it("persists the plan before the worktree side effect", async () => {
    let planWasPersisted = false
    const { prepare, plans } = await fixture({
      onCreate: () => {
        planWasPersisted = plans.length === 1
      },
    })
    await prepare({ jobID: "job-order", issueNumber: 17, title: "Plan order" })
    expect(planWasPersisted).toBe(true)
    expect(plans[0]).toMatchObject({ baseBranch: "main" })
  })

  it("recovers an interrupted preparation from the recorded base even after the remote advances", async () => {
    const first = await fixture({ failCreate: 1 })
    const error = await rejection(first.prepare({
      jobID: "job-interrupted", issueNumber: 18, title: "Interrupted create",
    }))
    expect(error).toMatchObject({ code: "worktree_invalid", transient: true })
    const plan = first.plans[0]!
    const advanced = await advanceRemote(first.repo, "origin", "remote-later.txt")
    expect(advanced).not.toBe(plan.baseSHA)

    const workspace = await first.prepare({
      jobID: "job-interrupted", issueNumber: 18, title: "Interrupted create", plan,
    })
    expect(workspace).toMatchObject({ baseBranch: plan.baseBranch, baseSHA: plan.baseSHA })
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(plan.baseSHA)
  })

  it("adopts a clean reserved worktree left detached by an interrupted creation", async () => {
    const { repo, trees, prepare, plans } = await fixture({ failCreate: 1 })
    await rejection(prepare({ jobID: "job-detached", issueNumber: 19, title: "Detached recovery" }))
    const plan = plans[0]!
    const directory = path.join(trees, plan.name)
    await git(repo, "worktree", "add", "--detach", directory, plan.baseSHA)

    const workspace = await prepare({ jobID: "job-detached", issueNumber: 19, title: "Detached recovery", plan })
    expect(workspace.directory).toBe(await realpath(directory))
    expect(await git(workspace.directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe(workspace.branch)
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(plan.baseSHA)
  })

  it("adopts an existing dirty worktree by its recorded branch and preserves commits and untracked files", async () => {
    const { prepare, provider } = await fixture()
    const request = { jobID: "job-recover", issueNumber: 20, title: "Recover work" }
    const original = await prepare(request)
    await writeFile(path.join(original.directory, "committed.txt"), "preserved commit\n")
    await git(original.directory, "add", "committed.txt")
    await git(original.directory, "commit", "-qm", "implementation checkpoint")
    const commit = await git(original.directory, "rev-parse", "HEAD")
    await writeFile(path.join(original.directory, "untracked.txt"), "preserved user work\n")
    const recovered = await prepare({ ...request, plan: planFor(original) })
    expect(recovered).toMatchObject({
      directory: original.directory,
      branch: original.branch,
      baseSHA: original.baseSHA,
      baseBranch: original.baseBranch,
    })
    expect(await provider.state(recovered)).toMatchObject({ clean: false, headSHA: commit, dirtyFiles: ["untracked.txt"] })
    expect(await readFile(path.join(recovered.directory, "untracked.txt"), "utf8")).toBe("preserved user work\n")
    expect(await git(recovered.directory, "branch", "--list", original.branch)).toContain(original.branch)
  })

  it("blocks a legacy branch without a recorded base and preserves it", async () => {
    const { prepare } = await fixture()
    const original = await prepare({ jobID: "job-legacy", issueNumber: 21, title: "Legacy" })
    await writeFile(path.join(original.directory, "legacy.txt"), "keep me\n")
    const error = await rejection(prepare({ jobID: "job-legacy", issueNumber: 21, title: "Legacy" }))
    expect(error.code).toBe("base_unrecorded")
    expect(await git(original.directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe(original.branch)
    expect(await readFile(path.join(original.directory, "legacy.txt"), "utf8")).toBe("keep me\n")
  })

  it("blocks a legacy branch ref without a worktree and does not invent a new base", async () => {
    const { repo, prepare, plans, provider } = await fixture()
    const request = { jobID: "job-branch-only", issueNumber: 27, title: "Branch only" }
    const original = await prepare(request)
    const tip = await git(repo, "rev-parse", `refs/heads/${original.branch}`)
    await provider.cleanup(original)
    const plansBefore = plans.length

    const error = await rejection(prepare(request))
    expect(error.code).toBe("base_unrecorded")
    expect(await git(repo, "rev-parse", `refs/heads/${original.branch}`)).toBe(tip)
    expect(plans).toHaveLength(plansBefore)
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gmu)).toHaveLength(1)
  })

  it("fails closed when recorded history does not descend from the original base", async () => {
    const { repo, prepare } = await fixture()
    const original = await prepare({ jobID: "job-mismatch", issueNumber: 22, title: "Mismatch" })
    await writeFile(path.join(original.directory, "preserved.txt"), "preserved\n")
    const tree = await git(original.directory, "rev-parse", "HEAD^{tree}")
    const unrelated = await git(repo, "commit-tree", tree, "-m", "unrelated history")
    await git(repo, "update-ref", `refs/heads/${original.branch}`, unrelated)
    const error = await rejection(prepare({
      jobID: "job-mismatch", issueNumber: 22, title: "Mismatch", plan: planFor(original),
    }))
    expect(error.code).toBe("base_mismatch")
    expect(await readFile(path.join(original.directory, "preserved.txt"), "utf8")).toBe("preserved\n")
    expect(await git(repo, "rev-parse", `refs/heads/${original.branch}`)).toBe(unrelated)
  })

  it("does not duplicate branches or worktrees when recovery runs repeatedly", async () => {
    const { repo, prepare } = await fixture()
    const request = { jobID: "job-duplicate", issueNumber: 23, title: "No duplicates" }
    const original = await prepare(request)
    const recovered = await prepare({ ...request, plan: planFor(original) })
    expect(recovered.directory).toBe(original.directory)
    expect(await git(repo, "branch", "--list", original.branch)).toContain(original.branch)
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gmu)).toHaveLength(2)
  })

  it("leaves a dirty canonical checkout untouched while creating from fresh remote code", async () => {
    const { repo, prepare, provider } = await fixture()
    await advanceRemote(repo, "origin", "remote-dirty.txt")
    await writeFile(path.join(repo, "README.md"), "local dirty change\n")
    await writeFile(path.join(repo, "untracked-local.txt"), "untracked\n")
    const status = await git(repo, "status", "--porcelain")
    const head = await git(repo, "rev-parse", "HEAD")

    const workspace = await prepare({ jobID: "job-dirty", issueNumber: 24, title: "Dirty canonical" })
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe("local dirty change\n")
    expect(await git(repo, "status", "--porcelain")).toBe(status)
    expect(await git(repo, "rev-parse", "HEAD")).toBe(head)
    expect(await provider.state(workspace)).toMatchObject({ clean: true, headSHA: workspace.baseSHA })
  })

  it("refuses to guess a base when the remote reports no default branch", async () => {
    const { repo, remote, prepare } = await fixture()
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/not-yet-published")
    const error = await rejection(prepare({ jobID: "job-no-default", issueNumber: 26, title: "No default" }))
    expect(error.code).toBe("default_branch_unresolved")
    expect(await git(repo, "branch", "--list", "taskfeed/*")).toBe("")
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gmu)).toHaveLength(1)
  })

  it("fails closed when the last remote disappears from a remote-backed project", async () => {
    const { repo, prepare, plans } = await fixture()
    const inventory = await git(repo, "worktree", "list", "--porcelain")
    await git(repo, "remote", "remove", "origin")

    const error = await rejection(prepare({ jobID: "job-no-remote", issueNumber: 29, title: "No remote" }))
    expect(error).toMatchObject({ code: "remote_unavailable", transient: false })
    expect(error.message).toContain("workspace.local_only")
    expect(plans).toHaveLength(0)
    expect(await git(repo, "branch", "--list", "taskfeed/*")).toBe("")
    expect(await git(repo, "worktree", "list", "--porcelain")).toBe(inventory)
  })

  it("uses the local base without fetching when workspace.local_only is explicit", async () => {
    const { repo, prepare, plans } = await fixture({ localOnly: true })
    const head = await git(repo, "rev-parse", "HEAD")
    const latest = await advanceRemote(repo, "origin", "local-only-remote.txt")
    expect(latest).not.toBe(head)

    const workspace = await prepare({ jobID: "job-explicit-local", issueNumber: 30, title: "Explicit local" })
    expect(workspace).toMatchObject({ baseBranch: "main", baseSHA: head })
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(head)
    expect(plans[0]).not.toHaveProperty("remote")
  })

  it("uses the current local branch without fetching when local-only is explicit and there is no remote", async () => {
    const { repo, prepare } = await fixture({ remote: false, localOnly: true })
    const head = await git(repo, "rev-parse", "HEAD")
    const workspace = await prepare({ jobID: "job-local", issueNumber: 25, title: "Local only" })
    expect(workspace).toMatchObject({ baseBranch: "main", baseSHA: head })
    expect(await git(workspace.directory, "rev-parse", "HEAD")).toBe(head)
  })

  it("refuses to delete a dirty worktree and deletes a clean one without deleting the branch", async () => {
    const { repo, prepare, provider } = await fixture()
    const workspace = await prepare({ jobID: "job-2", issueNumber: 8, title: "Dirty safety" })
    await writeFile(path.join(workspace.directory, "new.txt"), "uncommitted\n")
    await expect(provider.cleanup(workspace)).rejects.toThrow(/uncommitted/)
    await rm(path.join(workspace.directory, "new.txt"))
    await provider.cleanup(workspace)
    expect(await git(repo, "branch", "--list", workspace.branch)).toContain(workspace.branch)
    await expect(provider.cleanup(workspace)).rejects.toThrow(/no longer exists/)
  })
})
