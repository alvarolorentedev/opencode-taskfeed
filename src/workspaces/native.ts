import path from "node:path"
import { lstat, realpath } from "node:fs/promises"
import type { CommandRunner } from "../util/process.js"
import { CommandFailure } from "../util/process.js"
import type { Logger } from "../util/logger.js"
import type { Workspace } from "../core/types.js"
import type { WorkspaceProvider, WorkspaceState } from "../core/ports.js"
import { stableHash, slug } from "../util/ids.js"

export interface NativeWorktreeApi {
  create(input: { projectID: string; name?: string; branch?: string; from?: string }): Promise<{ directory: string }>
  list(input: { projectID: string }): Promise<readonly { directory: string }[]>
  remove(input: { projectID: string; directory: string; force: boolean }): Promise<void>
}

export interface NativeWorkspaceProviderOptions {
  readonly worktree: NativeWorktreeApi
  readonly runner: CommandRunner
  readonly logger: Logger
  readonly projectID: string
  readonly canonicalDirectory: string
  readonly branchPrefix: string
  readonly remote?: string
  readonly now?: () => number
}

export class NativeWorkspaceProvider implements WorkspaceProvider {
  private readonly options: NativeWorkspaceProviderOptions
  private readonly now: () => number

  constructor(options: NativeWorkspaceProviderOptions) {
    this.options = options
    this.now = options.now ?? Date.now
  }

  async prepare(input: {
    jobID: string
    issueNumber: number
    title: string
    baseBranch?: string
  }): Promise<Workspace> {
    const short = stableHash(`${this.options.projectID}:${input.jobID}`, 8)
    const branch = `${this.options.branchPrefix}issue-${input.issueNumber}-${short}`
    const name = `taskfeed-${input.issueNumber}-${slug(input.title, 20)}-${short}`
    const registered = await this.branchDirectory(branch)
    if (registered) {
      await this.assertOwned(registered, branch)
      const baseSHA = await this.mergeBaseForExisting(input.baseBranch, branch, registered)
      return { directory: registered, branch, baseSHA, strategy: "opencode-worktree", createdAt: this.now() }
    }
    const inventory = await this.options.worktree.list({ projectID: this.options.projectID })
    const existing = inventory.filter((item) => path.basename(item.directory) === name)
    if (existing.length > 1) throw new Error("Multiple OpenCode worktrees have the reserved Taskfeed name")
    const adoptedExisting = Boolean(existing[0])
    // A task branch that already exists is recovery of an interrupted/assigned
    // branch: never refresh or move its base.
    const branchAlreadyExists = await this.branchExists(branch)

    let baseBranchName: string | undefined
    let baseSHA: string | undefined
    if (!adoptedExisting && !branchAlreadyExists) {
      // Resolve and fetch the configured base before creating anything. A missing
      // remote/branch or failed fetch throws here, before worktree creation.
      baseBranchName = await this.resolveBaseName(input.baseBranch)
      await this.fetchBase(baseBranchName)
      baseSHA = await this.resolveBaseSHA(baseBranchName)
    }

    const created = existing[0] ?? await this.options.worktree.create({
      projectID: this.options.projectID,
      name,
      ...(baseSHA === undefined ? {} : { branch: baseSHA }),
    })
    const requestedDirectory = path.resolve(created.directory)
    if (await sameDirectory(requestedDirectory, this.options.canonicalDirectory)) {
      throw new Error("OpenCode returned the canonical checkout instead of a worktree")
    }
    const directoryInfo = await lstat(requestedDirectory)
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new Error("OpenCode returned a worktree path that is not a real directory")
    }
    const directory = await realpath(requestedDirectory)
    try {
      const exists = branchAlreadyExists || await this.branchExists(branch)
      const args = exists
        ? ["switch", branch]
        : baseSHA === undefined
          ? ["switch", "-c", branch]
          : ["switch", "-c", branch, baseSHA]
      const switched = await this.options.runner.run("git", args, {
        cwd: directory,
        timeoutMs: 30_000,
        env: { GIT_TERMINAL_PROMPT: "0" },
      })
      if (switched.exitCode !== 0) throw new CommandFailure(switched)
      await this.assertOwned(directory, branch)
      const head = (await this.git(directory, ["rev-parse", "HEAD"])).trim()
      const currentBranch = (await this.git(directory, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
      if (currentBranch !== branch) {
        throw new Error(`Created worktree is on ${currentBranch}, expected ${branch}`)
      }
      if (!adoptedExisting && !branchAlreadyExists && baseSHA !== undefined && head !== baseSHA) {
        throw new Error("Created worktree HEAD does not match the resolved base commit")
      }
      if (baseSHA === undefined) {
        baseSHA = await this.mergeBaseForExisting(input.baseBranch, branch, directory, head)
      }
      return {
        directory,
        branch,
        baseSHA,
        strategy: "opencode-worktree",
        createdAt: this.now(),
      }
    } catch (error) {
      if (!existing[0]) await this.removeOwned(directory).catch(() => undefined)
      throw error
    }
  }

  async state(workspace: Workspace): Promise<WorkspaceState> {
    try {
      const info = await lstat(workspace.directory)
      if (!info.isDirectory() || info.isSymbolicLink()) return { exists: false, clean: false, dirtyFiles: [] }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, clean: false, dirtyFiles: [] }
      throw error
    }
    await this.assertOwned(workspace.directory, workspace.branch)
    const status = await this.options.runner.run("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: workspace.directory,
      timeoutMs: 20_000,
    })
    if (status.exitCode !== 0) throw new CommandFailure(status)
    const head = await this.options.runner.run("git", ["rev-parse", "HEAD"], {
      cwd: workspace.directory,
      timeoutMs: 10_000,
    })
    if (head.exitCode !== 0) throw new CommandFailure(head)
    return {
      exists: true,
      clean: status.stdout.trim() === "",
      headSHA: head.stdout.trim(),
      dirtyFiles: status.stdout
        .split(/\r?\n/u)
        .map((line) => line.slice(3).trim())
        .filter(Boolean),
    }
  }

  async cleanup(workspace: Workspace): Promise<void> {
    const state = await this.state(workspace)
    if (!state.exists) throw new Error("Workspace no longer exists; nothing was deleted")
    if (!state.clean) {
      throw new Error(`Refusing to delete a worktree with uncommitted work: ${state.dirtyFiles.slice(0, 10).join(", ")}`)
    }
    if (!workspace.branch.startsWith(this.options.branchPrefix)) {
      throw new Error("Refusing to remove a worktree whose branch is not Taskfeed-owned")
    }
    const inventory = await this.options.worktree.list({ projectID: this.options.projectID })
    const entry = await findSameDirectory(inventory, workspace.directory)
    if (!entry) throw new Error("Refusing to remove a directory absent from worktree inventory")
    if (await sameDirectory(workspace.directory, this.options.canonicalDirectory)) {
      throw new Error("Refusing to remove the canonical checkout")
    }
    await this.options.worktree.remove({
      projectID: this.options.projectID,
      directory: entry.directory,
      force: false,
    })
  }

  private async resolveBaseName(baseBranch?: string): Promise<string> {
    if (baseBranch) return baseBranch
    const remote = this.options.remote
    if (remote) {
      if (!(await this.gitRemoteExists(remote))) {
        throw new Error(`Configured workspace remote is unavailable: ${remote}`)
      }
      try {
        const ref = (await this.git(this.options.canonicalDirectory, ["symbolic-ref", `refs/remotes/${remote}/HEAD`])).trim()
        const prefix = `refs/remotes/${remote}/`
        if (ref.startsWith(prefix)) return ref.slice(prefix.length)
      } catch {
        // Fall through to common default branch names below.
      }
      for (const candidate of ["main", "master"]) {
        if (await this.refExists(`refs/remotes/${remote}/${candidate}`)) return candidate
      }
      // No local tracking ref yet: ask the remote for its HEAD/default branch.
      try {
        const result = await this.options.runner.run("git", ["ls-remote", "--symref", remote, "HEAD"], {
          cwd: this.options.canonicalDirectory,
          timeoutMs: 15_000,
          env: { GIT_TERMINAL_PROMPT: "0" },
        })
        if (result.exitCode === 0) {
          const match = result.stdout.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/mu)
          if (match?.[1]) return match[1]
        }
      } catch {
        // Fall through to the final default guess below.
      }
      // Let fetchBase/resolveBaseSHA report a precise error if this guess is wrong.
      return "main"
    }
    // Intentionally local-only repository: resolve from the local checkout without
    // fetching. This is the only mode that does not require a remote.
    try {
      const branch = (await this.git(this.options.canonicalDirectory, ["symbolic-ref", "--short", "HEAD"])).trim()
      if (branch && branch !== "HEAD") return branch
    } catch {
      // Fall through to common default branch names below.
    }
    for (const candidate of ["main", "master"]) {
      if (await this.refExists(`refs/heads/${candidate}`)) return candidate
    }
    throw new Error("Could not resolve a default base branch from the local checkout")
  }

  private async fetchBase(baseBranch: string): Promise<void> {
    const remote = this.options.remote
    if (!remote) return
    if (!(await this.gitRemoteExists(remote))) {
      throw new Error(`Configured workspace remote is unavailable: ${remote}`)
    }
    const tracking = `refs/remotes/${remote}/${baseBranch}`
    const fetched = await this.options.runner.run(
      "git",
      ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", remote, `refs/heads/${baseBranch}:${tracking}`],
      { cwd: this.options.canonicalDirectory, timeoutMs: 30_000, env: { GIT_TERMINAL_PROMPT: "0" } },
    )
    if (fetched.exitCode !== 0 || fetched.truncated) throw new CommandFailure(fetched)
  }

  private async resolveBaseSHA(baseBranch: string): Promise<string> {
    const remote = this.options.remote
    const ref = remote ? `refs/remotes/${remote}/${baseBranch}` : `refs/heads/${baseBranch}`
    const result = await this.options.runner.run("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 10_000,
    })
    if (result.exitCode !== 0) throw new Error(`Configured workspace base branch is unavailable: ${baseBranch}`)
    return result.stdout.trim()
  }

  private async mergeBaseForExisting(
    baseBranch: string | undefined,
    taskBranch: string,
    directory?: string,
    head?: string,
  ): Promise<string> {
    try {
      const baseName = await this.resolveBaseName(baseBranch)
      const ref = this.options.remote
        ? `refs/remotes/${this.options.remote}/${baseName}`
        : `refs/heads/${baseName}`
      // Ensure the ref exists before using it; otherwise fall back to HEAD.
      const refCheck = await this.options.runner.run("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd: this.options.canonicalDirectory,
        timeoutMs: 10_000,
      })
      if (refCheck.exitCode !== 0) throw new Error("base ref unavailable")
      const mergeBase = (await this.git(this.options.canonicalDirectory, ["merge-base", ref, taskBranch])).trim()
      return mergeBase
    } catch {
      if (head) return head
      if (directory) {
        const result = await this.options.runner.run("git", ["rev-parse", "HEAD"], { cwd: directory, timeoutMs: 10_000 })
        if (result.exitCode === 0) return result.stdout.trim()
      }
      throw new Error("Could not resolve the original base commit for the existing worktree")
    }
  }

  private async gitRemoteExists(remote: string): Promise<boolean> {
    try {
      const output = await this.git(this.options.canonicalDirectory, ["remote"])
      return output.split(/\r?\n/u).map((value) => value.trim()).includes(remote)
    } catch {
      return false
    }
  }

  private async refExists(ref: string): Promise<boolean> {
    const result = await this.options.runner.run("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 10_000,
    })
    return result.exitCode === 0
  }

  private async branchExists(branch: string): Promise<boolean> {
    const result = await this.options.runner.run("git", ["show-ref", "--verify", `refs/heads/${branch}`], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 10_000,
    })
    return result.exitCode === 0
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    const result = await this.options.runner.run("git", args, { cwd, timeoutMs: 20_000 })
    if (result.exitCode !== 0 || result.truncated) throw new CommandFailure(result)
    return result.stdout
  }

  private async branchDirectory(branch: string): Promise<string | undefined> {
    const raw = await this.git(this.options.canonicalDirectory, ["worktree", "list", "--porcelain", "-z"])
    const match = raw.split("\0\0").find((record) => record.split("\0").includes(`branch refs/heads/${branch}`))
    return match?.split("\0")[0]?.slice("worktree ".length)
  }

  private async assertOwned(directory: string, branch: string): Promise<void> {
    if (!branch.startsWith(this.options.branchPrefix) || await sameDirectory(directory, this.options.canonicalDirectory)) {
      throw new Error("Workspace does not belong to an assigned Taskfeed branch")
    }
    const expected = await this.branchDirectory(branch)
    if (!expected || !(await sameDirectory(expected, directory))) {
      throw new Error("The assigned worktree no longer has the expected Taskfeed branch")
    }
  }

  private async removeOwned(directory: string): Promise<void> {
    if (await sameDirectory(directory, this.options.canonicalDirectory)) {
      throw new Error("Refusing to remove the canonical checkout")
    }
    const inventory = await this.options.worktree.list({ projectID: this.options.projectID })
    const entry = await findSameDirectory(inventory, directory)
    if (!entry) return
    await this.options.worktree.remove({ projectID: this.options.projectID, directory: entry.directory, force: false })
  }
}

async function sameDirectory(first: string, second: string): Promise<boolean> {
  return (await realpath(first)) === (await realpath(second))
}

async function findSameDirectory(
  inventory: readonly { directory: string }[],
  directory: string,
): Promise<{ directory: string } | undefined> {
  for (const entry of inventory) {
    if (await sameDirectory(entry.directory, directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false
      throw error
    })) return entry
  }
  return undefined
}
