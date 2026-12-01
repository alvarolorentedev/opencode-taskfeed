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
    const baseRef = await this.resolveBase(input.baseBranch)
    let created: { directory: string }
    try {
      created = await this.options.worktree.create({
        projectID: this.options.projectID,
        name,
        ...(baseRef === undefined ? {} : { branch: baseRef }),
      })
    } catch (error) {
      throw new Error(`Could not create isolated worktree: ${error instanceof Error ? error.message : String(error)}`)
    }
    const directory = path.resolve(created.directory)
    if (await sameDirectory(directory, this.options.canonicalDirectory)) {
      throw new Error("OpenCode returned the canonical checkout instead of a worktree")
    }
    const directoryInfo = await lstat(directory)
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new Error("OpenCode returned a worktree path that is not a real directory")
    }
    try {
      const exists = await this.branchExists(branch)
      const args = exists ? ["switch", branch] : ["switch", "-c", branch]
      const switched = await this.options.runner.run("git", args, {
        cwd: directory,
        timeoutMs: 30_000,
        env: { GIT_TERMINAL_PROMPT: "0" },
      })
      if (switched.exitCode !== 0) throw new CommandFailure(switched)
      const head = await this.options.runner.run("git", ["rev-parse", "HEAD"], {
        cwd: directory,
        timeoutMs: 10_000,
      })
      if (head.exitCode !== 0) throw new CommandFailure(head)
      return {
        directory,
        branch,
        baseSHA: head.stdout.trim(),
        strategy: "opencode-worktree",
        createdAt: this.now(),
      }
    } catch (error) {
      await this.removeOwned(directory, true).catch(() => undefined)
      throw error
    }
  }

  async state(workspace: Workspace): Promise<WorkspaceState> {
    try {
      const info = await lstat(workspace.directory)
      if (!info.isDirectory() || info.isSymbolicLink()) return { exists: false, clean: false, dirtyFiles: [] }
    } catch {
      return { exists: false, clean: false, dirtyFiles: [] }
    }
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

  private async resolveBase(baseBranch?: string): Promise<string | undefined> {
    if (!baseBranch) return undefined
    for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`, baseBranch]) {
      const result = await this.options.runner.run("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd: this.options.canonicalDirectory,
        timeoutMs: 10_000,
      })
      if (result.exitCode === 0) return result.stdout.trim()
    }
    throw new Error(`Configured workspace base branch is unavailable: ${baseBranch}`)
  }

  private async branchExists(branch: string): Promise<boolean> {
    const result = await this.options.runner.run("git", ["show-ref", "--verify", `refs/heads/${branch}`], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 10_000,
    })
    return result.exitCode === 0
  }

  private async removeOwned(directory: string, force: boolean): Promise<void> {
    if (await sameDirectory(directory, this.options.canonicalDirectory)) {
      throw new Error("Refusing to remove the canonical checkout")
    }
    const inventory = await this.options.worktree.list({ projectID: this.options.projectID })
    const entry = await findSameDirectory(inventory, directory)
    if (!entry) return
    await this.options.worktree.remove({ projectID: this.options.projectID, directory: entry.directory, force })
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
    if (await sameDirectory(entry.directory, directory)) return entry
  }
  return undefined
}
