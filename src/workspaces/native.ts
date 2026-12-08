import path from "node:path"
import { lstat, realpath } from "node:fs/promises"
import type { CommandRunner } from "../util/process.js"
import { CommandFailure } from "../util/process.js"
import type { Logger } from "../util/logger.js"
import type { PolicyFiles, Workspace, WorkspacePlan } from "../core/types.js"
import type { WorkspaceProvider, WorkspaceState } from "../core/ports.js"
import { WorkspacePreparationError } from "../core/ports.js"
import { stableHash, slug } from "../util/ids.js"
import { redact } from "../util/redact.js"

import { isWorkflowFile, readWorkflowFiles, syncWorkflowFiles, workflowPolicyRoot } from "./workflow-policy.js"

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
  /** Explicit trusted-config opt-in for a repository that never fetches. */
  readonly localOnly: boolean
  readonly now?: () => number
}

const SHA = /^[0-9a-f]{40}$/u
const SAFE_REF = /^[A-Za-z0-9._/-]+$/u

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
    plan?: WorkspacePlan
    onPlan?: (plan: WorkspacePlan) => Promise<void>
  }): Promise<Workspace> {
    const short = stableHash(`${this.options.projectID}:${input.jobID}`, 8)
    const branch = `${this.options.branchPrefix}issue-${input.issueNumber}-${short}`
    const name = `taskfeed-${input.issueNumber}-${slug(input.title, 20)}-${short}`
    if (input.plan) return await this.recover(input.plan, branch, name)

    if (await this.branchDirectory(branch)) {
      throw new WorkspacePreparationError(
        "base_unrecorded",
        `Task branch ${branch} already exists but its original base was never recorded. Taskfeed will not recompute the base from a mutable ref or the task HEAD.`,
        false,
      )
    }
    // A branch without a registered worktree is an interrupted or legacy task.
    // Never fetch a new base and adopt it: that would invent a new original base.
    if (await this.branchExists(branch)) {
      throw new WorkspacePreparationError(
        "base_unrecorded",
        `Task branch ${branch} already exists without a recorded base plan. Inspect it and restore the job record; Taskfeed will not recompute its original base or create a new worktree.`,
        false,
      )
    }
    const reserved = (await this.options.worktree.list({ projectID: this.options.projectID }))
      .filter((item) => path.basename(item.directory) === name)
    if (reserved.length > 1) {
      throw new WorkspacePreparationError("workspace_conflict", `Multiple OpenCode worktrees have the reserved Taskfeed name ${name}`, false)
    }
    if (reserved.length === 1) {
      throw new WorkspacePreparationError(
        "workspace_conflict",
        `Reserved worktree directory ${reserved[0]!.directory} exists without a recorded Taskfeed base plan. Inspect it and retry after restoring the job record; Taskfeed will not delete or reset it.`,
        false,
      )
    }

    const remote = await this.effectiveRemote()
    const baseBranch = input.baseBranch
      ? assertSafeRef(input.baseBranch, "configured workspace base branch")
      : remote
        ? await this.remoteDefaultBranch(remote)
        : await this.localDefaultBranch()
    if (remote) {
      await this.fetchBase(remote, baseBranch)
    }
    const baseCommit = await this.baseSHA(
      remote ? `refs/remotes/${remote}/${baseBranch}` : `refs/heads/${baseBranch}`,
      remote
        ? `Fetched base ${remote}/${baseBranch} did not resolve to a commit`
        : `Local-only base branch ${baseBranch} is unavailable in the canonical checkout`,
    )
    const plan: WorkspacePlan = {
      branch,
      name,
      baseBranch,
      baseSHA: baseCommit,
      ...(remote === undefined ? {} : { remote }),
      plannedAt: this.now(),
    }
    // Persist the selected base before any worktree side effect so an
    // interrupted preparation can never invent a different original base.
    if (!input.onPlan) throw new Error("Taskfeed requires the workspace plan to be persisted before worktree creation")
    await input.onPlan(plan)
    const directory = await this.createAndSwitch(name, branch, plan.baseSHA)
    return { directory, branch, baseBranch: plan.baseBranch, baseSHA: plan.baseSHA, strategy: "opencode-worktree", createdAt: this.now() }
  }

  async state(workspace: Workspace, workflowPolicy?: PolicyFiles): Promise<WorkspaceState> {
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
    if (status.truncated || head.truncated) throw new Error("Worktree inspection was incomplete")
    const files = status.stdout.split(/\r?\n/u).filter(Boolean)
    const tracked = files.filter((line) => !line.startsWith("?? "))
    const injected = workflowPolicy && tracked.some((line) => line.startsWith(" M ") && isWorkflowFile(line.slice(3)))
      ? await readWorkflowFiles(workspace.directory) : undefined
    return {
      exists: true,
      clean: files.length === 0,
      headSHA: head.stdout.trim(),
      dirtyFiles: files.map((line) => line.slice(3).trim()),
      trackedDirtyFiles: tracked.filter((line) => {
        const file = line.slice(3)
        return !line.startsWith(" M ") || !workflowPolicy?.[file] || injected?.get(file)?.digest !== workflowPolicy[file]
      }).map((line) => line.slice(3).trim()),
    }
  }

  async workflowPolicy(): Promise<PolicyFiles> {
    return Object.fromEntries([...await readWorkflowFiles(this.options.canonicalDirectory)].map(([file, value]) => [file, value.digest]))
  }

  async installWorkflowPolicy(workspace: Workspace, previous: PolicyFiles | undefined, expected: PolicyFiles): Promise<void> {
    await this.assertOwned(workspace.directory, workspace.branch)
    const entries = async (ref: string) => {
      const output = await this.git(workspace.directory, ["ls-tree", "-rz", ref, "--", workflowPolicyRoot])
      return Object.fromEntries(output.split("\0").flatMap((record) => {
        const match = /^(\d+) \w+ ([0-9a-f]{40})\t([\s\S]+)$/u.exec(record)
        return match && isWorkflowFile(match[3]!) ? [[match[3]!, `${match[1]}:${match[2]}`]] : []
      }))
    }
    const [base, head, staged] = await Promise.all([
      entries(workspace.baseSHA), entries("HEAD"),
      this.git(workspace.directory, ["diff", "--cached", "--name-only", "-z", "--", workflowPolicyRoot]),
    ])
    await syncWorkflowFiles({ canonical: this.options.canonicalDirectory, worktree: workspace.directory,
      base, head, previous, expected, staged: new Set(staged.split("\0").filter(isWorkflowFile)) })
  }

  async candidateSHA(workspace: Workspace): Promise<string | undefined> {
    const branch = assertSafeRef(workspace.branch, "assigned branch")
    if (!branch.startsWith(this.options.branchPrefix)) throw new Error("The branch is not Taskfeed-owned")
    const sha = await this.revParse(this.options.canonicalDirectory, `refs/heads/${branch}`, true)
    return SHA.test(sha) ? sha : undefined
  }

  async integrateBase(workspace: Workspace, headSHA: string, baseBranch: string, baseSHA: string): Promise<string> {
    if (!SHA.test(headSHA) || !SHA.test(baseSHA)) throw new Error("Integration requires exact commit SHAs")
    const state = await this.state(workspace)
    if (!state.exists || !state.clean) throw new Error("Integration requires a clean assigned worktree")
    if (state.headSHA !== headSHA) {
      const parents = (await this.git(workspace.directory, ["rev-list", "--parents", "-1", "HEAD"])).trim().split(" ")
      if (parents.length === 3 && parents[1] === headSHA && parents[2] === baseSHA && SHA.test(parents[0]!)) return parents[0]!
      throw new Error("The assigned branch changed during integration")
    }
    const remote = await this.effectiveRemote()
    if (!remote) throw new Error("Integration requires the configured remote")
    const branch = assertSafeRef(baseBranch, "integration base")
    await this.fetchBase(remote, branch)
    if (await this.baseSHA(`refs/remotes/${remote}/${branch}`, "Integration base is unavailable") !== baseSHA) {
      throw new Error("The remote base advanced again. Continue after refreshing the pull request.")
    }
    const merge = await this.options.runner.run("git", ["merge-tree", "--write-tree", headSHA, baseSHA], {
      cwd: workspace.directory, timeoutMs: 30_000,
    })
    if (merge.exitCode !== 0 || merge.truncated) throw new Error("Git could not prepare a clean base integration")
    const latest = await this.state(workspace)
    if (!latest.clean || latest.headSHA !== headSHA) throw new Error("The assigned worktree changed during integration")
    await this.git(workspace.directory, ["merge", "--no-edit", "--no-ff", "--no-autostash", baseSHA])
    const parents = (await this.git(workspace.directory, ["rev-list", "--parents", "-1", "HEAD"])).trim().split(" ")
    if (parents.length !== 3 || parents[1] !== headSHA || parents[2] !== baseSHA || !SHA.test(parents[0]!)) {
      throw new Error("Git integration did not produce the expected parents")
    }
    return parents[0]!
  }

  async restore(workspace: Workspace, reviewedSHA: string): Promise<Workspace> {
    if (!SHA.test(reviewedSHA) || !SHA.test(workspace.baseSHA) ||
        !workspace.branch.startsWith(this.options.branchPrefix)) {
      throw new Error("Cannot verify the recorded worktree and reviewed commit")
    }
    const branch = assertSafeRef(workspace.branch, "recorded task branch")
    const directory = await this.branchDirectory(branch)
    if (directory) {
      const existing = { ...workspace, directory }
      const state = await this.state(existing)
      if (state.exists && state.clean && state.headSHA === reviewedSHA) return existing
      throw new Error("The recorded branch still has a registered worktree. Restore access or resolve its registration.")
    }
    if (await this.revParse(this.options.canonicalDirectory, `refs/heads/${branch}`, true) !== reviewedSHA) {
      throw new Error("The saved Taskfeed branch must point at the reviewed commit before restoring its worktree")
    }
    await this.assertAncestor(workspace.baseSHA, reviewedSHA, this.options.canonicalDirectory)
    const name = `taskfeed-review-${stableHash(branch, 12)}`
    const restored = await this.createAndSwitch(name, branch, workspace.baseSHA)
    return { ...workspace, directory: restored }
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
    const ignored = await this.git(entry.directory, ["status", "--porcelain=v1", "--ignored=matching", "--untracked-files=normal"])
    if (ignored.trim()) throw new Error("Refusing to remove a worktree containing unpreserved files")
    await this.options.worktree.remove({
      projectID: this.options.projectID,
      directory: entry.directory,
      force: false,
    })
  }

  private async recover(plan: WorkspacePlan, branch: string, name: string): Promise<Workspace> {
    if (plan.branch !== branch) {
      throw new WorkspacePreparationError(
        "workspace_conflict",
        `Recorded workspace branch ${plan.branch} does not match the assigned branch ${branch}`,
        false,
      )
    }
    await this.assertCommitExists(plan.baseSHA)

    const registered = await this.branchDirectory(branch)
    if (registered) {
      await this.assertOwned(registered, branch)
      await this.assertAncestor(plan.baseSHA, "HEAD", registered)
      return this.workspace(registered, plan)
    }

    const reserved = (await this.options.worktree.list({ projectID: this.options.projectID }))
      .filter((item) => path.basename(item.directory) === plan.name)
    if (reserved.length > 1) {
      throw new WorkspacePreparationError("workspace_conflict", `Multiple worktrees use the recorded Taskfeed name ${plan.name}`, false)
    }
    if (reserved.length === 1) {
      const entry = reserved[0]!
      const directory = await this.validateDirectory(entry.directory)
      if (!(await this.isLinkedWorktree(directory))) {
        throw new WorkspacePreparationError(
          "workspace_conflict",
          `Reserved directory ${directory} is not a linked Git worktree of the canonical checkout. Inspect it manually; nothing was deleted.`,
          false,
        )
      }
      const head = await this.revParse(directory, "HEAD")
      const status = await this.git(directory, ["status", "--porcelain=v1", "--untracked-files=all"])
      if (head !== plan.baseSHA || status.trim() !== "") {
        throw new WorkspacePreparationError(
          "workspace_conflict",
          `Reserved worktree ${directory} is not a clean checkout of the recorded base ${plan.baseSHA}. Inspect it manually; nothing was deleted.`,
          false,
        )
      }
      await this.switchToBranch(directory, branch, plan.baseSHA)
      return this.workspace(directory, plan)
    }

    // A branch without a worktree means an earlier creation was interrupted
    // after the branch was written. Attach it without recreating or moving it.
    if (await this.branchExists(branch)) {
      await this.assertAncestor(plan.baseSHA, `refs/heads/${branch}`, this.options.canonicalDirectory)
    }
    const directory = await this.createAndSwitch(name, branch, plan.baseSHA)
    if (!(await this.branchExists(branch))) {
      throw new WorkspacePreparationError("worktree_invalid", `Recovered worktree for ${branch} is missing its branch`, false)
    }
    await this.assertOwned(directory, branch)
    await this.assertAncestor(plan.baseSHA, "HEAD", directory)
    return this.workspace(directory, plan)
  }

  private workspace(directory: string, plan: WorkspacePlan): Workspace {
    return {
      directory,
      branch: plan.branch,
      baseBranch: plan.baseBranch,
      baseSHA: plan.baseSHA,
      strategy: "opencode-worktree",
      createdAt: this.now(),
    }
  }

  /**
   * Resolve the remote a fresh workspace may start from. Only the explicit
   * `workspace.local_only` policy disables fetching; a remote-backed project
   * with no remotes fails closed instead of silently using a local branch.
   */
  private async effectiveRemote(): Promise<string | undefined> {
    if (this.options.localOnly) return undefined
    const remotes = (await this.git(this.options.canonicalDirectory, ["remote"]))
      .split(/\r?\n/u)
      .map((value) => value.trim())
      .filter(Boolean)
    const remote = this.options.remote ?? "origin"
    if (remotes.length === 0) {
      throw new WorkspacePreparationError(
        "remote_unavailable",
        `Repository ${this.options.canonicalDirectory} has no Git remotes, but workspace.local_only is false and the configured remote is "${remote}". Add the "${remote}" remote, or set workspace.local_only: true to explicitly base new worktrees on the canonical checkout.`,
        false,
      )
    }
    if (!remotes.includes(remote)) {
      throw new WorkspacePreparationError(
        "remote_unavailable",
        `Configured workspace remote "${remote}" is not available in ${this.options.canonicalDirectory}. Add the remote or set publication.remote; Taskfeed will not create the task branch from a local branch or stale tracking ref.`,
        false,
      )
    }
    return remote
  }

  private async runRemote(args: string[]) {
    try {
      return await this.options.runner.run("git", args, {
        cwd: this.options.canonicalDirectory,
        timeoutMs: 30_000,
        env: { GIT_TERMINAL_PROMPT: "0" },
      })
    } catch (error) {
      // The runner rejects on timeout; classify that result with other remote failures.
      if (error instanceof CommandFailure && error.result.exitCode === 124) return error.result
      throw error
    }
  }

  private async remoteDefaultBranch(remote: string): Promise<string> {
    const result = await this.runRemote(["ls-remote", "--symref", remote, "HEAD"])
    if (result.exitCode !== 0 || result.truncated) {
      const detail = redact(result.stderr).trim().slice(0, 500) || "git ls-remote failed"
      throw /does not appear to be a git repository/iu.test(result.stderr)
        ? new WorkspacePreparationError(
            "remote_unavailable",
            `Configured workspace remote "${remote}" is not a Git repository: ${detail}`,
            false,
          )
        : new WorkspacePreparationError(
            "fetch_failed",
            `Could not resolve the default branch of remote "${remote}": ${detail}`,
            true,
          )
    }
    const match = result.stdout.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/mu)
    if (!match?.[1]) {
      throw new WorkspacePreparationError(
        "default_branch_unresolved",
        `Remote "${remote}" did not report a default HEAD branch. Set workspace.base_branch explicitly; Taskfeed will not guess main or use a stale tracking ref.`,
        false,
      )
    }
    return assertSafeRef(match[1], `default branch of remote "${remote}"`)
  }

  private async localDefaultBranch(): Promise<string> {
    const result = await this.options.runner.run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 10_000,
    })
    const branch = result.stdout.trim()
    if (result.exitCode === 0 && branch && branch !== "HEAD") return assertSafeRef(branch, "local checkout branch")
    throw new WorkspacePreparationError(
      "default_branch_unresolved",
      "This repository is configured with workspace.local_only: true, and the canonical checkout has no current branch. Configure workspace.base_branch explicitly.",
      false,
    )
  }

  private async fetchBase(remote: string, baseBranch: string): Promise<void> {
    const tracking = `refs/remotes/${remote}/${baseBranch}`
    const fetched = await this.runRemote([
      "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--",
      remote, `+refs/heads/${baseBranch}:${tracking}`,
    ])
    if (fetched.exitCode === 0 && !fetched.truncated) return
    const detail = redact(fetched.stderr).trim().slice(0, 500) || "git fetch failed"
    if (/couldn't find remote ref|remote ref does not exist/iu.test(fetched.stderr)) {
      throw new WorkspacePreparationError(
        "base_branch_missing",
        `Remote "${remote}" has no branch ${baseBranch}. Configure workspace.base_branch or the remote's default branch; Taskfeed will not fall back to a local ref.`,
        false,
      )
    }
    if (/does not appear to be a git repository/iu.test(fetched.stderr)) {
      throw new WorkspacePreparationError(
        "remote_unavailable",
        `Configured workspace remote "${remote}" is not a Git repository: ${detail}`,
        false,
      )
    }
    throw new WorkspacePreparationError(
      "fetch_failed",
      `Could not fetch ${baseBranch} from remote "${remote}": ${detail}`,
      true,
    )
  }

  private async baseSHA(ref: string, missingMessage: string): Promise<string> {
    const sha = await this.revParse(this.options.canonicalDirectory, `${ref}^{commit}`, true)
    if (!SHA.test(sha)) throw new WorkspacePreparationError("base_branch_missing", missingMessage, false)
    return sha
  }

  private async createAndSwitch(name: string, branch: string, baseSHA: string): Promise<string> {
    const previous = await this.linkedWorktrees()
    let created: { directory: string }
    try {
      created = await this.options.worktree.create({ projectID: this.options.projectID, name, branch: baseSHA })
    } catch (error) {
      throw new WorkspacePreparationError(
        "worktree_invalid",
        `Could not create the Taskfeed worktree: ${redact(error instanceof Error ? error.message : String(error)).slice(0, 500)}`,
        true,
        { cause: error },
      )
    }
    const directory = await this.validateDirectory(path.resolve(created.directory))
    if (path.basename(directory) !== name ||
        await findSameDirectory(previous, directory) ||
        !(await this.isLinkedWorktree(directory))) {
      // Leave ambiguous artifacts intact for persisted-plan recovery.
      throw new WorkspacePreparationError(
        "workspace_conflict",
        `OpenCode returned ${directory} instead of a new linked worktree named ${name}. Nothing was removed.`,
        false,
      )
    }
    if (await this.revParse(directory, "HEAD") !== baseSHA ||
        (await this.git(directory, ["status", "--porcelain=v1", "--untracked-files=all"])).trim() !== "") {
      throw new WorkspacePreparationError("worktree_invalid", "Created worktree is not a clean checkout of the recorded base", false)
    }
    const existing = await this.switchToBranch(directory, branch, baseSHA)
    await this.assertOwned(directory, branch)
    if (!existing && await this.revParse(directory, "HEAD") !== baseSHA) {
      throw new WorkspacePreparationError("worktree_invalid", "Created worktree HEAD does not match the fetched base commit", false)
    }
    return directory
  }

  private async switchToBranch(directory: string, branch: string, baseSHA: string): Promise<boolean> {
    const existing = await this.branchExists(branch)
    if (existing) {
      await this.assertAncestor(baseSHA, `refs/heads/${branch}`, this.options.canonicalDirectory)
      await this.git(directory, ["switch", branch])
      return true
    }
    await this.git(directory, ["switch", "-c", branch, baseSHA])
    return false
  }

  private async validateDirectory(requestedDirectory: string): Promise<string> {
    if (await sameDirectory(requestedDirectory, this.options.canonicalDirectory).catch(() => false)) {
      throw new WorkspacePreparationError("worktree_invalid", "OpenCode returned the canonical checkout instead of a worktree", false)
    }
    const directoryInfo = await lstat(requestedDirectory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new WorkspacePreparationError("worktree_invalid", "OpenCode reported a worktree path that does not exist", false)
      }
      throw error
    })
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new WorkspacePreparationError("worktree_invalid", "OpenCode returned a worktree path that is not a real directory", false)
    }
    return await realpath(requestedDirectory)
  }

  private async assertCommitExists(sha: string): Promise<void> {
    const result = await this.options.runner.run("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 10_000,
    })
    if (result.exitCode !== 0) {
      throw new WorkspacePreparationError(
        "base_mismatch",
        `The recorded original base ${sha} is no longer present in the repository. Restore the object before recovering this worktree.`,
        false,
      )
    }
  }

  private async assertAncestor(ancestor: string, descendant: string, cwd: string): Promise<void> {
    const result = await this.options.runner.run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd,
      timeoutMs: 10_000,
    })
    if (result.exitCode === 0) return
    if (result.exitCode === 1) {
      throw new WorkspacePreparationError(
        "base_mismatch",
        `Existing task history does not descend from the recorded original base ${ancestor}. Taskfeed will not rebase, merge or reset the worktree; inspect it manually.`,
        false,
      )
    }
    throw new CommandFailure(result)
  }

  private async revParse(cwd: string, ref: string, optional = false): Promise<string> {
    const result = await this.options.runner.run("git", ["rev-parse", "--verify", ref], { cwd, timeoutMs: 10_000 })
    if (result.exitCode === 0) return result.stdout.trim()
    if (optional) return ""
    throw new CommandFailure(result)
  }

  private async linkedWorktrees(): Promise<Array<{ directory: string }>> {
    const raw = await this.git(this.options.canonicalDirectory, ["worktree", "list", "--porcelain", "-z"])
    return raw.split("\0\0").flatMap((record) => {
      const first = record.split("\0")[0]
      return first?.startsWith("worktree ") ? [{ directory: first.slice("worktree ".length) }] : []
    })
  }

  private async isLinkedWorktree(directory: string): Promise<boolean> {
    return Boolean(await findSameDirectory(await this.linkedWorktrees(), directory))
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

}

function assertSafeRef(value: string, label: string): string {
  if (!SAFE_REF.test(value) || value.startsWith("/") || value.endsWith("/") || value.includes("..")) {
    throw new WorkspacePreparationError("base_branch_missing", `Invalid ${label}: ${value}`, false)
  }
  return value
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
