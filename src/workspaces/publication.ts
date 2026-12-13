import { realpath } from "node:fs/promises"
import path from "node:path"
import { parseGitHubRemote } from "../config/repository.js"
import type { Job, Artifact } from "../core/job.js"
import type { CommandOptions, CommandRunner, CommandResult } from "../util/process.js"
import { CommandFailure } from "../util/process.js"
import type { Logger } from "../util/logger.js"
import { GitHubClient, GitHubError, repositoryPath } from "../sources/github/client.js"
import { redact } from "../util/redact.js"

export interface GitHubPublisherOptions {
  readonly runner: CommandRunner
  readonly client: GitHubClient
  readonly logger: Logger
  readonly repository: string
  readonly canonicalDirectory: string
  readonly remote: string
  readonly branchPrefix: string
}

interface PullRequest {
  readonly number: number
  readonly html_url: string
  readonly state: string
  readonly merged?: boolean
  readonly body?: string | null
  readonly head: { readonly ref: string; readonly sha: string; readonly repo?: { readonly full_name: string } | null }
  readonly base: { readonly ref: string }
}

const SHA = /^[0-9a-f]{40}$/u

export class GitHubPublisher {
  constructor(private readonly options: GitHubPublisherOptions) {}

  async publish(job: Job, verify: () => Promise<void>): Promise<Artifact> {
    const workspace = job.workspace
    const candidate = job.candidate
    const base = workspace?.baseBranch
    if (!workspace || !candidate || !base || !SHA.test(candidate) || job.issue.repository !== this.options.repository ||
        !workspace.branch.startsWith(this.options.branchPrefix) || workspace.branch === base) {
      throw new Error("The recorded publication identity is incomplete")
    }

    await this.verifyWorktree(workspace.directory, workspace.branch, candidate)
    await this.verifyDestination()
    const existing = await this.findPullRequest(job, base)
    if (existing && existing.state !== "open") throw new GitHubError(`Associated pull request #${existing.number} is ${existing.state}`, "unknown")

    const remoteHead = await this.remoteSHA(workspace.branch)
    if (remoteHead !== candidate) {
      await verify()
      await this.verifyDestination()
      const pushed = await this.run(this.options.canonicalDirectory, [
        "push", "--recurse-submodules=no", "--no-follow-tags", this.options.remote,
        `${candidate}:refs/heads/${workspace.branch}`,
      ], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: "0" } })
      if (pushed.exitCode !== 0) throw new CommandFailure(pushed)
    }
    if (await this.remoteSHA(workspace.branch) !== candidate) {
      throw new GitHubError("GitHub has not reported the pushed commit on the assigned branch", "network", true)
    }

    const pull = existing
      ? await this.pullRequest(existing.number)
      : await this.createPullRequest(job, base, verify)
    this.assertPullIdentity(job, pull, base)
    if (pull.state !== "open") throw new GitHubError(`Associated pull request #${pull.number} is ${pull.state}`, "unknown")
    if (pull.head.sha !== candidate) throw new GitHubError("GitHub pull request head has not reached the pushed commit", "network", true)
    return { number: pull.number, url: pull.html_url, sha: candidate, branch: workspace.branch, base }
  }

  private async run(cwd: string, args: readonly string[], options: CommandOptions = {}): Promise<CommandResult> {
    const result = await this.options.runner.run("git", args, {
      cwd, timeoutMs: 30_000, ...options, env: { GIT_NO_REPLACE_OBJECTS: "1", ...options.env },
    })
    if (result.truncated) throw new Error(`Git output was truncated while running ${args[0]}`)
    return result
  }

  private async value(cwd: string, args: readonly string[]): Promise<string> {
    const result = await this.run(cwd, args)
    if (result.exitCode !== 0) throw new CommandFailure(result)
    return result.stdout.trim()
  }

  private async verifyWorktree(directory: string, branch: string, candidate: string): Promise<void> {
    const root = await this.value(directory, ["rev-parse", "--show-toplevel"])
    if (await realpath(root) !== await realpath(directory)) throw new Error("The assigned path is not the recorded Git worktree")
    const actualBranch = await this.value(directory, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    const actualSHA = await this.value(directory, ["rev-parse", "--verify", "HEAD^{commit}"])
    const canonicalGit = await this.value(this.options.canonicalDirectory, ["rev-parse", "--git-common-dir"])
    const worktreeGit = await this.value(directory, ["rev-parse", "--git-common-dir"])
    if (actualBranch !== branch || actualSHA !== candidate ||
        await realpath(path.resolve(this.options.canonicalDirectory, canonicalGit)) !==
        await realpath(path.resolve(directory, worktreeGit))) {
      throw new Error("The assigned worktree, branch, or committed candidate changed")
    }
  }

  private async verifyDestination(): Promise<void> {
    for (const flags of [[], ["--push"]]) {
      const result = await this.run(this.options.canonicalDirectory, ["remote", "get-url", "--all", ...flags, this.options.remote])
      if (result.exitCode !== 0) throw new CommandFailure(result)
      const urls = result.stdout.trim().split(/\r?\n/u)
      if (urls.length !== 1 || parseGitHubRemote(urls[0]!)?.toLowerCase() !== this.options.repository.toLowerCase()) {
        throw new Error("The configured Git remote does not point to the Taskfeed destination repository")
      }
    }
  }

  private async remoteSHA(branch: string): Promise<string | undefined> {
    const result = await this.run(this.options.canonicalDirectory, ["ls-remote", this.options.remote, `refs/heads/${branch}`], {
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: "0" },
    })
    if (result.exitCode !== 0) throw new CommandFailure(result)
    const line = result.stdout.trim()
    if (!line) return undefined
    const sha = line.split(/\s+/u)[0]
    if (!sha || !SHA.test(sha)) throw new Error("Git returned an invalid remote commit reference")
    return sha
  }

  private async findPullRequest(job: Job, base: string): Promise<PullRequest | undefined> {
    const artifact = job.artifact
    if (artifact) {
      const pull = await this.pullRequest(artifact.number)
      this.assertPullIdentity(job, pull, base)
      if (pull.html_url !== artifact.url) throw new Error("The recorded pull request URL no longer matches GitHub")
      return pull
    }
    const owner = this.options.repository.split("/")[0]!
    const query = new URLSearchParams({ state: "all", head: `${owner}:${job.workspace!.branch}`, base })
    const pulls = await this.options.client.api<PullRequest[]>(`${repositoryPath(this.options.repository)}/pulls?${query}`)
    if (pulls.length > 1) throw new Error("Multiple pull requests use the assigned Taskfeed branch")
    if (!pulls.length) return undefined
    const pull = await this.pullRequest(pulls[0]!.number)
    this.assertPullIdentity(job, pull, base)
    if (!pull.body?.includes(`<!-- taskfeed:publication:${job.id} -->`)) {
      throw new Error("A pull request already uses the assigned branch without the Taskfeed job reference")
    }
    return pull
  }

  private async pullRequest(number: number): Promise<PullRequest> {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid recorded pull request number")
    return await this.options.client.api<PullRequest>(`${repositoryPath(this.options.repository)}/pulls/${number}`)
  }

  private assertPullIdentity(job: Job, pull: PullRequest, base: string): void {
    const workspace = job.workspace!
    if (!Number.isSafeInteger(pull.number) || pull.number < 1 ||
        pull.html_url.toLowerCase() !== `https://github.com/${this.options.repository}/pull/${pull.number}`.toLowerCase() ||
        pull.head.ref !== workspace.branch || pull.base.ref !== base ||
        pull.head.repo?.full_name.toLowerCase() !== this.options.repository.toLowerCase()) {
      throw new Error(`Pull request #${pull.number} does not match the recorded repository, branch, and base`)
    }
  }

  private async createPullRequest(job: Job, base: string, verify: () => Promise<void>): Promise<PullRequest> {
    const workspace = job.workspace!
    await verify()
    try {
      return await this.options.client.api<PullRequest>(`${repositoryPath(this.options.repository)}/pulls`, {
        method: "POST",
        body: { title: redact(`[Taskfeed] #${job.issue.number} ${job.issue.title}`).slice(0, 240),
          head: workspace.branch, base, body: this.body(job) },
      })
    } catch (error) {
      const existing = await this.findPullRequest(job, base)
      if (existing) return existing
      throw error
    }
  }

  private body(job: Job): string {
    const summary = redact(job.summary ?? "").slice(0, 8000).trim()
    return [
      `Closes #${job.issue.number} (${job.issue.url})`, "", `Commit: \`${job.candidate}\``, "",
      ...summary.split(/\r?\n/u).filter(Boolean).map((line) => `    ${line}`), "",
      `<!-- taskfeed:publication:${job.id} -->`,
    ].join("\n")
  }
}
