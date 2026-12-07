import type { CommandOptions, CommandRunner, CommandResult } from "../util/process.js"
import { CommandFailure } from "../util/process.js"
import type { Logger } from "../util/logger.js"
import type { ExecutionEvidence, PublicationResult, Workspace } from "../core/types.js"
import type { PublicationInput, Publisher } from "../core/ports.js"
import { GitHubClient, GitHubError, repositoryPath } from "../sources/github/client.js"
import { redact } from "../util/redact.js"

export interface GitHubPublisherOptions {
  readonly runner: CommandRunner
  readonly client: GitHubClient
  readonly logger: Logger
  readonly repository: string
  readonly canonicalDirectory: string
  readonly baseBranch?: string
  readonly remote: string
  /** Controls draft status only when Taskfeed creates a pull request. */
  readonly draftPullRequest: boolean
  readonly branchPrefix: string
  readonly protectedPaths: readonly string[]
  readonly generatedArtifacts?: readonly string[]
  readonly maxFileBytes?: number
  readonly enabled: boolean
  readonly isLeader?: () => Promise<boolean>
}

interface PullRequest {
  readonly number: number
  readonly html_url: string
  readonly state?: string
  readonly draft: boolean
  readonly body?: string | null
  readonly head: { readonly ref: string; readonly sha: string }
  readonly base: { readonly ref: string }
}

interface ChangedFile {
  readonly status: string
  readonly path: string
  readonly oldPath?: string
}

const SHA = /^[0-9a-f]{40}$/u
const pem = (label: string) => new RegExp(`-----${"BEGIN"} ${label}-----`, "u")
const SECRET_CONTENT = [
  pem("(?:RSA |DSA |EC |OPENSSH |PGP )?PRIVATE KEY"),
  pem("CERTIFICATE"),
  /PuTTY-User-Key-File-\d+:/u,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bASIA[0-9A-Z]{16}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bnpm_[A-Za-z0-9]{30,}\b/u,
  /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}\b/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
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
    if (!SHA.test(input.headSHA)) {
      return { status: "failed", branch: input.branch, error: "Candidate commit SHA is invalid" }
    }
    try {
      await this.options.client.assertAvailable()
      const baseBranch = await this.resolveBaseBranch(input.baseBranch)
      if (input.repository !== this.options.repository ||
          !input.branch.startsWith(this.options.branchPrefix) || input.branch === baseBranch ||
          input.workspace.branch !== input.branch) {
        return { status: "failed", branch: input.branch, error: "Branch is not a Taskfeed-owned branch" }
      }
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
      const candidate = input.headSHA
      const { remoteHead, baseline, remoteBase } = await this.remoteBaseline(input, candidate, baseBranch)
      // After a lost push response or external pre-push, the remote branch can
      // already equal the candidate. A zero-length scan cannot validate it.
      const scanBaseline = input.scanFromBase || baseline === candidate
        ? await this.trustedScanBase(input, candidate, baseBranch, remoteBase)
        : input.existingPullRequest?.headSHA === baseline
          ? baseline
          : await this.trustedScanBase(input, candidate, baseBranch, remoteBase)
      if (!scanBaseline || !(await this.isAncestor(scanBaseline, candidate))) {
        throw new Error("Candidate commit is not a fast-forward of the trusted remote base")
      }
      const baseAdvanced = remoteBase !== scanBaseline && !(await this.isAncestor(remoteBase, candidate))
      const guard = await this.scanOutgoing(input, scanBaseline, candidate)
      if (guard) return { status: "local_only", branch: input.branch, error: guard }

      const existing = await this.existingPullRequest(input, candidate, baseBranch)
      await this.requireLeader()
      await this.options.client.assertAvailable()
      if (remoteHead !== candidate) await this.push(input, candidate)
      const remoteSHA = await this.remoteSHA(input.branch)
      if (remoteSHA !== candidate) {
        return {
          status: "failed",
          branch: input.branch,
          headSHA: remoteSHA,
          error: "Remote branch does not point at the validated commit",
        }
      }

      await this.requireLeader()
      const pullRequest = await this.ensurePullRequest(input, candidate, baseBranch, existing)
      return {
        status: "published",
        branch: input.branch,
        remote: this.options.remote,
        pullRequestNumber: pullRequest.number,
        pullRequestURL: pullRequest.html_url,
        headSHA: candidate,
        ...(baseAdvanced ? { baseAdvanced: true } : {}),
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
        retryable: error instanceof GitHubError ? error.retryable : error instanceof CommandFailure &&
          /timed out|timeout|connection reset|could not resolve host|temporary failure|remote end hung up|early EOF|HTTP (?:408|429|50[0234])/iu
            .test(error.message),
        ...(error instanceof GitHubError && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
      }
    }
  }

  private async requireLeader(): Promise<void> {
    if (this.options.isLeader && !(await this.options.isLeader())) throw new Error("The Taskfeed publication lease expired")
  }

  private async run(
    cwd: string,
    args: readonly string[],
    options: CommandOptions = {},
  ): Promise<CommandResult> {
    const result = await this.options.runner.run("git", args, {
      cwd,
      timeoutMs: 30_000,
      ...options,
      env: { GIT_NO_REPLACE_OBJECTS: "1", ...options.env },
    })
    if (result.truncated === true) {
      throw new Error(`Git publication scanner output was truncated while running ${args[0]}`)
    }
    return result
  }

  private async state(input: PublicationInput): Promise<{ clean: boolean; headSHA: string; dirtyFiles: string[] }> {
    const status = await this.run(input.workspace.directory, ["status", "--porcelain=v1", "--untracked-files=all"])
    if (status.exitCode !== 0) throw new CommandFailure(status)
    const branch = await this.run(input.workspace.directory, ["symbolic-ref", "--quiet", "HEAD"])
    if (branch.stdout.trim() !== `refs/heads/${input.branch}` || branch.exitCode !== 0) {
      throw new Error("The publication worktree is no longer on the assigned branch")
    }
    const head = await this.run(input.workspace.directory, ["rev-parse", "HEAD"])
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

  private async ensureObject(sha: string): Promise<void> {
    if (!SHA.test(sha)) throw new Error(`Invalid Git object SHA ${sha}`)
    const local = await this.run(this.options.canonicalDirectory, ["cat-file", "-e", `${sha}^{commit}`])
    if (local.exitCode === 0) return
    const fetched = await this.run(this.options.canonicalDirectory, ["fetch", "--no-tags", "--no-write-fetch-head", this.options.remote, sha], {
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: "0" },
    })
    if (fetched.exitCode !== 0) throw new CommandFailure(fetched)
    const verified = await this.run(this.options.canonicalDirectory, ["cat-file", "-e", `${sha}^{commit}`])
    if (verified.exitCode !== 0) throw new CommandFailure(verified)
  }

  private async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    await this.ensureObject(ancestor)
    await this.ensureObject(descendant)
    const result = await this.run(this.options.canonicalDirectory, ["merge-base", "--is-ancestor", ancestor, descendant])
    if (result.exitCode === 0) return true
    if (result.exitCode === 1) return false
    throw new CommandFailure(result)
  }

  private async remoteBaseline(input: PublicationInput, candidate: string, baseBranch: string): Promise<{
    remoteHead?: string; baseline: string; remoteBase: string
  }> {
    const branchSHA = await this.remoteSHA(input.branch)
    const baseSHA = await this.remoteSHA(baseBranch)
    if (!baseSHA) throw new Error(`Remote base branch ${baseBranch} does not exist`)
    if (branchSHA) {
      if (branchSHA === candidate) return { remoteHead: branchSHA, baseline: branchSHA, remoteBase: baseSHA }
      if (!(await this.isAncestor(branchSHA, candidate))) {
        const behind = await this.isAncestor(candidate, branchSHA)
        throw new Error(
          behind
            ? "The Taskfeed branch is behind the current remote branch. Taskfeed does not rebase, merge or reset existing work; update it manually before retrying publication."
            : "The Taskfeed branch has diverged from the current remote branch. Taskfeed does not rebase, merge, reset or force-push existing work; reconcile it manually before retrying publication.",
        )
      }
      return { remoteHead: branchSHA, baseline: branchSHA, remoteBase: baseSHA }
    }
    // A new task branch may fork before the current base tip. Its outgoing
    // commits must still descend from the recorded, trusted workspace base.
    return { baseline: await this.trustedScanBase(input, candidate, baseBranch, baseSHA), remoteBase: baseSHA }
  }

  private async trustedScanBase(input: PublicationInput, candidate: string, baseBranch: string, currentBase?: string): Promise<string> {
    const remoteBase = currentBase ?? await this.remoteSHA(baseBranch)
    if (!remoteBase) throw new Error("The trusted remote base is unavailable")
    if (await this.isAncestor(remoteBase, candidate)) return remoteBase
    if (await this.isAncestor(input.baseSHA, remoteBase) && await this.isAncestor(input.baseSHA, candidate)) return input.baseSHA
    throw new Error("The candidate has diverged from the trusted workspace base. Taskfeed does not rebase, merge or reset existing work; reconcile it manually before retrying publication.")
  }

  private async scanOutgoing(input: PublicationInput, baseline: string, candidate: string): Promise<string | undefined> {
    const commits = await this.run(this.options.canonicalDirectory, [
      "rev-list",
      "--reverse",
      `${baseline}..${candidate}`,
    ])
    if (commits.exitCode !== 0) throw new CommandFailure(commits)
    const commitIDs = commits.stdout.split(/\r?\n/u).filter(Boolean)
    if (commitIDs.some((sha) => !SHA.test(sha))) throw new Error("Could not enumerate the complete outgoing commit history")
    if (commitIDs.length === 0) return undefined
    const objects = await this.run(
      this.options.canonicalDirectory,
      ["rev-list", "--objects", "--no-object-names", `${baseline}..${candidate}`],
      { maxBytes: 16 * 1024 * 1024 },
    )
    if (objects.exitCode !== 0) throw new CommandFailure(objects)
    const objectIDs = objects.stdout.split(/\r?\n/u).filter(Boolean)
    if (objectIDs.some((sha) => !SHA.test(sha))) throw new Error("Could not enumerate all newly reachable Git objects")
    const types = await this.run(
      this.options.canonicalDirectory,
      ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      { stdin: `${objectIDs.join("\n")}\n`, maxBytes: 16 * 1024 * 1024 },
    )
    if (types.exitCode !== 0) throw new CommandFailure(types)
    const rows = types.stdout.split(/\r?\n/u).filter(Boolean)
    if (rows.length !== objectIDs.length) throw new Error("Git object inspection was incomplete")
    const protectedPatterns = this.options.protectedPaths.map(globToRegExp)
    const generatedPatterns = (this.options.generatedArtifacts ?? []).map(globToRegExp)
    const maxFileBytes = this.options.maxFileBytes ?? 1_048_576
    const scannedBlobs = new Set<string>()
    for (const row of rows) {
      const [sha, type, sizeText] = row.split(" ")
      if (!sha || !SHA.test(sha) || !type || !sizeText) throw new Error("Git object inspection returned an invalid record")
      const size = Number(sizeText)
      if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Could not determine the size of Git object ${sha}`)
      if (type === "tag") throw new Error("Annotated tags are not supported in Taskfeed publication history")
      if (type !== "blob" && type !== "tree" && type !== "commit") {
        throw new Error(`Unsupported Git object type ${type}`)
      }
      if (type !== "blob" || scannedBlobs.has(sha)) continue
      scannedBlobs.add(sha)
      if (size > maxFileBytes) return `Publication blocked: Git object ${sha} exceeds the ${maxFileBytes} byte review file limit`
      const content = await this.run(this.options.canonicalDirectory, ["cat-file", "blob", sha], {
        maxBytes: maxFileBytes + 1,
      })
      if (content.exitCode !== 0) throw new CommandFailure(content)
      if (SECRET_CONTENT.some((pattern) => pattern.test(content.stdout))) {
        return `Publication blocked: Git object ${sha} contains a probable secret`
      }
    }
    for (const commit of commitIDs) {
      const message = await this.run(this.options.canonicalDirectory, [
        "show",
        "-s",
        "--format=%an%n%ae%n%cn%n%ce%n%B",
        commit,
      ])
      if (message.exitCode !== 0) throw new CommandFailure(message)
      if (SECRET_CONTENT.some((pattern) => pattern.test(message.stdout))) {
        return `Publication blocked: commit ${commit} message contains a probable secret`
      }
      const changed = await this.changedFiles(commit)
      for (const file of changed) {
        const paths = [file.path, ...(file.oldPath ? [file.oldPath] : [])]
        if (paths.some((filePath) => protectedPatterns.some((pattern) => pattern.test(filePath)))) {
          return `Publication blocked: protected path changed in commit ${commit} (${paths.join(", ")})`
        }
        const allPaths = [file.path, ...(file.oldPath ? [file.oldPath] : [])]
        if (allPaths.some((filePath) => generatedPatterns.some((pattern) => pattern.test(filePath)))) {
          return `Publication blocked: generated artifacts changed in commit ${commit} (${allPaths.join(", ")})`
        }
        if (file.status === "D") continue
        const tree = await this.run(this.options.canonicalDirectory, ["ls-tree", "-z", commit, "--", file.path])
        if (tree.exitCode !== 0) throw new CommandFailure(tree)
        const record = tree.stdout.split("\0").find((entry) => entry.length > 0)
        if (!record) throw new Error(`Could not inspect ${file.path} in commit ${commit}`)
        const mode = record.split("\t")[0]?.split(" ")[0]
        if (mode === "120000") return `Publication blocked: ${file.path} is a symbolic link in commit ${commit}`
        if (mode === "160000") return `Publication blocked: ${file.path} is a Git submodule in commit ${commit}`
      }
    }
    return undefined
  }

  private async changedFiles(commit: string): Promise<ChangedFile[]> {
    const result = await this.run(
      this.options.canonicalDirectory,
      ["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "-m", "--root", commit],
      { maxBytes: 8 * 1024 * 1024 },
    )
    if (result.exitCode !== 0) throw new CommandFailure(result)
    const tokens = result.stdout.split("\0")
    const files: ChangedFile[] = []
    for (let index = 0; index < tokens.length; ) {
      const status = tokens[index++]?.trim()
      if (!status) break
      if (status.startsWith("R") || status.startsWith("C")) {
        const oldPath = tokens[index++]
        const newPath = tokens[index++]
        if (!oldPath || !newPath) throw new Error("Could not parse the renamed publication path")
        this.assertSafePath(oldPath)
        this.assertSafePath(newPath)
        files.push({ status: status[0]!, path: newPath, oldPath })
        continue
      }
      const file = tokens[index++]
      if (!file) throw new Error("Could not parse the changed publication path")
      this.assertSafePath(file)
      files.push({ status: status[0]!, path: file })
    }
    return files
  }

  private assertSafePath(file: string): void {
    if (file.startsWith("/") || file.split("/").some((segment) => segment === ".." || segment === "")) {
      throw new Error(`Publication blocked: unsafe Git path ${file}`)
    }
  }

  private async existingPullRequest(
    input: PublicationInput,
    candidate: string,
    baseBranch: string,
  ): Promise<PullRequest | undefined> {
    const pulls = await this.openPullRequests(input)
    if (pulls.length === 0) {
      if (input.existingPullRequest) throw new Error("Previously reviewed pull request is no longer open on the assigned branch")
      return undefined
    }
    if (pulls.length > 1) throw new Error("Multiple open pull requests use the Taskfeed branch")
    const found = await this.pullRequestDetail(input, pulls[0]!.number)
    this.assertReusablePull(input, found, baseBranch)
    if (input.existingPullRequest) {
      if (
        found.number !== input.existingPullRequest.number ||
        found.html_url !== input.existingPullRequest.url ||
        !SHA.test(input.existingPullRequest.headSHA) ||
        (found.head.sha !== input.existingPullRequest.headSHA &&
          !(await this.isAncestor(input.existingPullRequest.headSHA, found.head.sha)))
      ) {
        throw new Error("Existing pull request no longer matches the previously reviewed Taskfeed artifact")
      }
    }
    if (found.head.sha !== candidate && !(await this.isAncestor(found.head.sha, candidate))) {
      throw new Error("Existing pull request head is not a fast-forward ancestor of the validated commit")
    }
    return found
  }

  private assertReusablePull(input: PublicationInput, pull: PullRequest, baseBranch: string): void {
    if (pull.state !== undefined && pull.state !== "open") {
      throw new Error(`Existing pull request #${pull.number} is not open; Taskfeed will not modify its branch`)
    }
    if (pull.head.ref !== input.branch || pull.base.ref !== baseBranch) {
      throw new Error(`Existing pull request #${pull.number} does not target the expected Taskfeed branch and base`)
    }
  }

  private async push(input: PublicationInput, candidate: string): Promise<void> {
    const ref = `refs/heads/${input.branch}`
    const result = await this.run(input.workspace.directory, ["push", this.options.remote, `${candidate}:${ref}`], {
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: "0" },
    })
    if (result.exitCode !== 0) {
      throw new CommandFailure(result)
    }
  }

  private async remoteSHA(branch: string): Promise<string | undefined> {
    const result = await this.run(this.options.canonicalDirectory, ["ls-remote", this.options.remote, `refs/heads/${branch}`], {
      env: { GIT_TERMINAL_PROMPT: "0" },
    })
    if (result.exitCode !== 0) throw new CommandFailure(result)
    const line = result.stdout.trim().split(/\s+/u)[0]
    return line || undefined
  }

  private async resolveBaseBranch(preferred?: string): Promise<string> {
    if (this.options.baseBranch) return this.options.baseBranch
    if (preferred) return preferred
    const repo = await this.options.client.api<{ default_branch?: string }>(
      `${repositoryPath(this.options.repository)}`,
    )
    if (!repo.default_branch) throw new Error("Could not resolve the GitHub default branch")
    return repo.default_branch
  }

  private async openPullRequests(input: PublicationInput): Promise<readonly PullRequest[]> {
    const owner = this.options.repository.split("/")[0]!
    return await this.options.client.api<PullRequest[]>(
      `${repositoryPath(this.options.repository)}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.branch}`)}`,
    )
  }

  private async pullRequestDetail(input: PublicationInput, number: number): Promise<PullRequest> {
    return await this.options.client.api<PullRequest>(`${repositoryPath(this.options.repository)}/pulls/${number}`)
  }

  private async ensurePullRequest(
    input: PublicationInput,
    headSHA: string,
    baseBranch: string,
    existing: PullRequest | undefined,
  ): Promise<PullRequest> {
    if (existing) {
      let found = await this.pullRequestDetail(input, existing.number)
      for (let attempt = 0; found.head.sha !== headSHA && attempt < 4; attempt++) {
        this.assertReusablePull(input, found, baseBranch)
        if (found.number !== existing.number || found.html_url !== existing.html_url || found.head.sha !== existing.head.sha) {
          throw new Error("The pull request changed after the validated push")
        }
        await new Promise((resolve) => setTimeout(resolve, 500))
        found = await this.pullRequestDetail(input, existing.number)
      }
      this.assertReusablePull(input, found, baseBranch)
      if (found.head.sha !== headSHA) {
        throw new GitHubError("GitHub pull request head is temporarily behind the validated commit", "network", true)
      }
      const body = this.body(input, found.number)
      if (!input.preserveExistingPullRequestBody && found.body !== body) {
        await this.requireLeader()
        await this.updatePullRequestBody(found.number, body)
      }
      return found
    }
    const created = await this.options.client.api<PullRequest>(`${repositoryPath(this.options.repository)}/pulls`, {
      method: "POST",
      body: {
        title: this.title(input),
        head: input.branch,
        base: baseBranch,
        body: this.body(input),
        draft: this.options.draftPullRequest,
      },
    })
    this.assertReusablePull(input, created, baseBranch)
    if (created.head.sha !== headSHA) throw new Error("Created pull request head does not match the validated commit")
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
      `Taskfeed review for #${input.issueNumber}`,
      "",
      `- Issue: ${input.issueURL}`,
      `- Branch: \`${input.branch}\``,
      `- Commit: \`${input.headSHA}\``,
      ...(number === undefined ? [] : [`- Pull request: #${number}`]),
      "",
      "## Summary",
      "",
      redact(input.summary.trim() || "The execution completed without a textual summary."),
      "",
      "## Evidence",
      "",
      redact(evidence || "- No evidence supplied."),
      "",
      "Taskfeed does not merge or deploy this pull request. Merge remains a human decision.",
      `<!-- taskfeed:publication:${input.jobID} -->`,
    ].join("\n")
  }
}
