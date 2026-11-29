import type { CommandRunner } from "../util/process.js"
import { CommandFailure } from "../util/process.js"
import type { Logger } from "../util/logger.js"
import type { ExecutionEvidence, PublicationResult, Workspace } from "../core/types.js"
import type { PublicationInput, Publisher } from "../core/ports.js"
import { GitHubClient, repositoryPath } from "../sources/github/client.js"
import { redact } from "../util/redact.js"

export interface GitHubPublisherOptions {
  readonly runner: CommandRunner
  readonly client: GitHubClient
  readonly logger: Logger
  readonly repository: string
  readonly canonicalDirectory: string
  readonly baseBranch?: string
  readonly remote: string
  readonly branchPrefix: string
  readonly draft: boolean
  readonly protectedPaths: readonly string[]
  readonly enabled: boolean
}

interface PullRequest {
  readonly number: number
  readonly html_url: string
  readonly draft: boolean
  readonly body?: string | null
  readonly head: { readonly ref: string; readonly sha: string }
  readonly base: { readonly ref: string }
}

const SECRET_CONTENT = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
]

function globToRegExp(pattern: string): RegExp {
  let source = "^"
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index++
        if (pattern[index + 1] === "/") index++
        source += ".*"
      } else {
        source += "[^/]*"
      }
    } else if (char === "?") {
      source += "[^/]"
    } else {
      source += char.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")
    }
  }
  return new RegExp(`${source}$`, "u")
}

export class GitHubPublisher implements Publisher {
  readonly enabled: boolean
  private readonly options: GitHubPublisherOptions

  constructor(options: GitHubPublisherOptions) {
    this.options = options
    this.enabled = options.enabled
  }

  async publish(input: PublicationInput): Promise<PublicationResult> {
    if (!this.enabled) {
      return { status: "disabled", branch: input.branch, error: "Taskfeed publication is disabled" }
    }
    const baseBranch = await this.resolveBaseBranch()
    if (!input.branch.startsWith(this.options.branchPrefix) || input.branch === baseBranch) {
      return { status: "failed", branch: input.branch, error: "Branch is not a Taskfeed-owned branch" }
    }
    try {
      const state = await this.state(input)
      if (!state.clean) {
        return {
          status: "local_only",
          branch: input.branch,
          error: `Worktree is not clean: ${state.dirtyFiles.slice(0, 10).join(", ")}`,
        }
      }
      if (state.headSHA !== input.headSHA) {
        return { status: "failed", branch: input.branch, error: "Workspace HEAD changed before publication" }
      }
      const guard = await this.guardDiff(input, state.headSHA)
      if (guard) return { status: "local_only", branch: input.branch, error: guard }

      await this.push(input, state.headSHA)
      const remoteSHA = await this.remoteSHA(input.branch)
      if (remoteSHA !== state.headSHA) {
        return {
          status: "failed",
          branch: input.branch,
          headSHA: remoteSHA,
          error: "Remote branch does not point at the reviewed commit",
        }
      }

      const pullRequest = await this.ensurePullRequest(input, state.headSHA, baseBranch)
      return {
        status: "published",
        branch: input.branch,
        remote: this.options.remote,
        pullRequestNumber: pullRequest.number,
        pullRequestURL: pullRequest.html_url,
        headSHA: state.headSHA,
      }
    } catch (error) {
      this.options.logger.warn("publication failed", {
        jobID: input.jobID,
        branch: input.branch,
        error: error instanceof Error ? error.message : String(error),
      })
      return {
        status: "failed",
        branch: input.branch,
        error: redact(error instanceof Error ? error.message : String(error)),
      }
    }
  }

  private async state(input: PublicationInput): Promise<{ clean: boolean; headSHA: string; dirtyFiles: string[] }> {
    const status = await this.options.runner.run("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: input.workspace.directory,
      timeoutMs: 20_000,
    })
    if (status.exitCode !== 0) throw new CommandFailure(status)
    const head = await this.options.runner.run("git", ["rev-parse", "HEAD"], {
      cwd: input.workspace.directory,
      timeoutMs: 10_000,
    })
    if (head.exitCode !== 0) throw new CommandFailure(head)
    return {
      clean: status.stdout.trim() === "",
      headSHA: head.stdout.trim(),
      dirtyFiles: status.stdout
        .split(/\r?\n/u)
        .map((line) => line.slice(3).trim())
        .filter(Boolean),
    }
  }

  private async guardDiff(input: PublicationInput, headSHA: string): Promise<string | undefined> {
    const paths = await this.options.runner.run("git", ["diff", "--name-only", `${input.baseSHA}...${headSHA}`], {
      cwd: input.workspace.directory,
      timeoutMs: 20_000,
    })
    if (paths.exitCode !== 0) throw new CommandFailure(paths)
    const changed = paths.stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean)
    const patterns = this.options.protectedPaths.map(globToRegExp)
    const protectedFiles = changed.filter((file) => patterns.some((pattern) => pattern.test(file)))
    if (protectedFiles.length > 0) {
      return `Publication blocked: protected paths changed (${protectedFiles.slice(0, 10).join(", ")})`
    }
    for (const file of changed) {
      const size = await this.options.runner.run("git", ["cat-file", "-s", `${headSHA}:${file}`], {
        cwd: input.workspace.directory,
        timeoutMs: 10_000,
      })
      if (size.exitCode === 0 && Number(size.stdout.trim()) > 1_048_576) {
        return `Publication blocked: ${file} exceeds the 1 MiB review file limit`
      }
    }
    const diff = await this.options.runner.run(
      "git",
      ["diff", "--unified=0", `${input.baseSHA}...${headSHA}`],
      { cwd: input.workspace.directory, timeoutMs: 30_000, maxBytes: 16 * 1024 * 1024 },
    )
    if (diff.exitCode !== 0) throw new CommandFailure(diff)
    if (SECRET_CONTENT.some((pattern) => pattern.test(diff.stdout))) {
      return "Publication blocked: the committed diff contains a probable secret"
    }
    return undefined
  }

  private async push(input: PublicationInput, headSHA: string): Promise<void> {
    const ref = `refs/heads/${input.branch}`
    const result = await this.options.runner.run("git", ["push", this.options.remote, `HEAD:${ref}`], {
      cwd: input.workspace.directory,
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: "0" },
    })
    if (result.exitCode !== 0) {
      throw new Error(`Git push failed; refusing to overwrite the remote branch: ${redact(result.stderr).trim()}`)
    }
    const current = await this.remoteSHA(input.branch)
    if (current !== undefined && current !== headSHA) {
      throw new Error("Remote branch moved; refusing to overwrite a commit that was not reviewed")
    }
  }

  private async remoteSHA(branch: string): Promise<string | undefined> {
    const result = await this.options.runner.run("git", ["ls-remote", this.options.remote, `refs/heads/${branch}`], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 30_000,
      env: { GIT_TERMINAL_PROMPT: "0" },
    })
    if (result.exitCode !== 0) throw new CommandFailure(result)
    const line = result.stdout.trim().split(/\s+/u)[0]
    return line || undefined
  }

  private async resolveBaseBranch(): Promise<string> {
    if (this.options.baseBranch) return this.options.baseBranch
    const local = await this.options.runner.run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: this.options.canonicalDirectory,
      timeoutMs: 10_000,
    })
    if (local.exitCode === 0) {
      const ref = local.stdout.trim().replace(/^origin\//u, "")
      if (ref) return ref
    }
    const repo = await this.options.client.api<{ default_branch?: string }>(
      `${repositoryPath(this.options.repository)}`,
    )
    if (!repo.default_branch) throw new Error("Could not resolve the GitHub default branch")
    return repo.default_branch
  }

  private async ensurePullRequest(input: PublicationInput, headSHA: string, baseBranch: string): Promise<PullRequest> {
    const owner = this.options.repository.split("/")[0]!
    const existing = await this.options.client.api<PullRequest[]>(
      `${repositoryPath(this.options.repository)}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.branch}`)}`,
    )
    if (existing.length > 1) throw new Error("Multiple open pull requests use the Taskfeed branch")
    if (existing.length === 1) {
      const found = await this.options.client.api<PullRequest>(
        `${repositoryPath(this.options.repository)}/pulls/${existing[0]!.number}`,
      )
      if (found.head.sha !== headSHA) throw new Error("Open pull request head does not match the reviewed commit")
      await this.updatePullRequestBody(found.number, this.body(input, found.number))
      return found
    }

    const created = await this.options.client.api<PullRequest>(`${repositoryPath(this.options.repository)}/pulls`, {
      method: "POST",
      body: {
        title: this.title(input),
        head: input.branch,
        base: baseBranch,
        body: this.body(input),
        draft: this.options.draft,
      },
    })
    if (created.head.sha !== headSHA) throw new Error("Created pull request head does not match the reviewed commit")
    return created
  }

  private async updatePullRequestBody(number: number, body: string): Promise<void> {
    await this.options.client.api(`${repositoryPath(this.options.repository)}/pulls/${number}`, {
      method: "PATCH",
      body: { body },
    })
  }

  private title(input: PublicationInput): string {
    return `[Taskfeed] #${input.issueNumber} ${input.title}`.slice(0, 240)
  }

  private body(input: PublicationInput, number?: number): string {
    const evidence = input.evidence
      .map((item) => `- **${item.kind}**: ${item.value}`)
      .join("\n")
    return [
      `Taskfeed draft review for #${input.issueNumber}`,
      "",
      `- Issue: ${input.issueURL}`,
      `- Branch: \`${input.branch}\``,
      `- Commit: \`${input.headSHA}\``,
      ...(number === undefined ? [] : [`- Pull request: #${number}`]),
      "",
      "## Summary",
      "",
      input.summary.trim() || "The configured agent completed without a textual summary.",
      "",
      "## Evidence",
      "",
      evidence || "- No evidence supplied.",
      "",
      "Taskfeed does not merge or deploy this pull request. Merge remains a human decision.",
      `<!-- taskfeed:publication:${input.jobID} -->`,
    ].join("\n")
  }
}
