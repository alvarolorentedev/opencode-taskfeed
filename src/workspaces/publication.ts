import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { parseGitHubRemote } from "../config/repository.js"
import type { CommandOptions, CommandRunner, CommandResult } from "../util/process.js"
import { CommandFailure } from "../util/process.js"
import type { Logger } from "../util/logger.js"
import type { PublicationResult } from "../core/types.js"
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
  readonly head: { readonly ref: string; readonly sha: string; readonly repo?: { readonly full_name: string } | null }
  readonly base: { readonly ref: string }
}

interface ChangedFile {
  readonly status: string
  readonly path: string
  readonly oldPath?: string
}

const GITHUB_MAX_FILE_BYTES = 100 * 1024 * 1024

function sensitiveHostPath(file: string): boolean {
  const segments = file.toLowerCase().split("/")
  const name = segments.at(-1)!
  return segments.includes(".ssh") || segments.includes(".aws") ||
    name === ".env" || (name.startsWith(".env.") && !/\.(?:example|sample|template|dist)$/u.test(name)) ||
    /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)$/u.test(name) || /\.(?:p12|pfx)$/u.test(name)
}

const SHA = /^[0-9a-f]{40}$/u
const pem = (label: string) => new RegExp(`-----${"BEGIN"} ${label}-----`, "u")
const SECRET_CONTENT = [
  pem("(?:RSA |DSA |EC |OPENSSH |PGP )?PRIVATE KEY"),
  /PuTTY-User-Key-File-\d+:/u,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /\bAKIA(?!IOSFODNN7EXAMPLE\b)[0-9A-Z]{16}\b/u,
  /\bASIA[0-9A-Z]{16}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bnpm_[A-Za-z0-9]{30,}\b/u,
  /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}\b/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /\bhttps?:\/\/[^\s:@/]+:[^\s@/]+@/iu,
  /(?:^|\n)\s*(?:[^\n=]*:_authToken|_auth|password)\s*=\s*(?!\$\{|<|changeme\b|placeholder\b|example\b)[^\s\n]{8,}/iu,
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
      await this.assertDestination()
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
      const { remoteHead, remoteBase } = await this.remoteBaseline(input, candidate, baseBranch)
      const reviewBase = await this.trustedScanBase(input, candidate, baseBranch, remoteBase)
      const baseAdvanced = remoteBase !== reviewBase
      const guard = await this.scanOutgoing(reviewBase, candidate)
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
    remoteHead?: string; remoteBase: string
  }> {
    const branchSHA = await this.remoteSHA(input.branch)
    const baseSHA = await this.remoteSHA(baseBranch)
    if (!baseSHA) throw new Error(`Remote base branch ${baseBranch} does not exist`)
    if (branchSHA) {
      if (branchSHA === candidate) return { remoteHead: branchSHA, remoteBase: baseSHA }
      if (!(await this.isAncestor(branchSHA, candidate))) {
        const behind = await this.isAncestor(candidate, branchSHA)
        throw new Error(
          behind
            ? "The Taskfeed branch is behind the current remote branch. Taskfeed does not rebase, merge or reset existing work; update it manually before retrying publication."
            : "The Taskfeed branch has diverged from the current remote branch. Taskfeed does not rebase, merge, reset or force-push existing work; reconcile it manually before retrying publication.",
        )
      }
      return { remoteHead: branchSHA, remoteBase: baseSHA }
    }
    // A new task branch may fork before the current base tip. Its outgoing
    // commits must still descend from the recorded, trusted workspace base.
    return { remoteBase: baseSHA }
  }

  private async trustedScanBase(input: PublicationInput, candidate: string, baseBranch: string, currentBase?: string): Promise<string> {
    const remoteBase = currentBase ?? await this.remoteSHA(baseBranch)
    if (!remoteBase) throw new Error("The trusted remote base is unavailable")
    if (await this.isAncestor(remoteBase, candidate)) return remoteBase
    if (await this.isAncestor(input.baseSHA, remoteBase) && await this.isAncestor(input.baseSHA, candidate)) {
      const common = await this.run(this.options.canonicalDirectory, ["merge-base", remoteBase, candidate])
      const sha = common.stdout.trim()
      if (common.exitCode !== 0 || !SHA.test(sha) || !await this.isAncestor(input.baseSHA, sha)) {
        throw new Error("Could not verify the common history of the candidate and the remote base")
      }
      return sha
    }
    throw new Error("The candidate has diverged from the trusted workspace base. Taskfeed does not rebase, merge or reset existing work; reconcile it manually before retrying publication.")
  }

  private async scanOutgoing(baseline: string, candidate: string): Promise<string | undefined> {
    const range = `${baseline}..${candidate}`
    const commits = await this.run(this.options.canonicalDirectory, ["rev-list", "--reverse", range])
    if (commits.exitCode !== 0) throw new CommandFailure(commits)
    const commitIDs = commits.stdout.split(/\r?\n/u).filter(Boolean)
    if (commitIDs.some((sha) => !SHA.test(sha))) throw new Error("Could not enumerate the complete outgoing commit history")
    if (commitIDs.length === 0) return undefined

    const objects = await this.run(
      this.options.canonicalDirectory,
      ["rev-list", "--objects", "--no-object-names", range],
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
    const scanned = new Set<string>()
    const rows = types.stdout.split(/\r?\n/u).filter(Boolean)
    if (rows.length !== objectIDs.length) throw new Error("Git object inspection was incomplete")
    for (const [index, row] of rows.entries()) {
      const match = /^([0-9a-f]{40}) (blob|tree|commit) (\d+)$/u.exec(row)
      if (!match || match[1] !== objectIDs[index]) throw new Error("Git object inspection returned an invalid record")
      const [, sha, type, sizeText] = match
      const size = Number(sizeText)
      if (!Number.isSafeInteger(size)) throw new Error("Could not determine the size of an outgoing Git object")
      if (type !== "blob") continue
      if (size > GITHUB_MAX_FILE_BYTES) return `Outgoing Git object ${sha} exceeds GitHub's 100 MiB file limit`
      scanned.add(sha!)
      if (await this.blobContainsSecret(sha!, size)) return `Publication blocked: Git object ${sha} contains a probable secret`
    }
    for (const commit of commitIDs) {
      const message = await this.run(this.options.canonicalDirectory, [
        "show", "-s", "--format=%an%n%ae%n%cn%n%ce%n%B", commit,
      ])
      if (message.exitCode !== 0) throw new CommandFailure(message)
      if (SECRET_CONTENT.some((pattern) => pattern.test(message.stdout))) {
        return `Publication blocked: commit ${commit} message contains a probable secret`
      }
      for (const file of await this.changedFiles(commit)) {
        if (file.status !== "D" && (sensitiveHostPath(file.path) || (file.oldPath && sensitiveHostPath(file.oldPath)))) {
          return `Publication blocked: sensitive host path changed in commit ${commit} (${file.path})`
        }
      }
    }

    const protectedPaths = this.options.protectedPaths.map(globToRegExp)
    const generatedPaths = (this.options.generatedArtifacts ?? []).map(globToRegExp)
    for (const file of await this.changedFiles(baseline, candidate)) {
      const paths = [file.path, ...(file.oldPath ? [file.oldPath] : [])]
      if (paths.some((name) => protectedPaths.some((pattern) => pattern.test(name)))) {
        return `Publication blocked: protected path in candidate (${paths.join(", ")})`
      }
      if (paths.some((name) => generatedPaths.some((pattern) => pattern.test(name)))) {
        return `Publication blocked: generated artifacts in candidate (${paths.join(", ")})`
      }
      if (file.status === "D") continue
      const tree = await this.run(this.options.canonicalDirectory, ["ls-tree", "-l", "-z", candidate, "--", `:(literal)${file.path}`])
      const record = /^(100644|100755|120000|160000) (?:blob|commit) ([0-9a-f]{40}) +([0-9]+|-)\t/u.exec(tree.stdout)
      if (tree.exitCode !== 0 || !record) throw new Error("Could not inspect a changed file in the candidate tree")
      const [, mode, sha, size] = record
      if (mode !== "160000" && !scanned.has(sha!) && await this.blobContainsSecret(sha!, Number(size))) {
        return `Publication blocked: Git object ${sha} contains a probable secret`
      }
      if (this.options.maxFileBytes !== undefined && Number(size) > this.options.maxFileBytes) {
        return `Publication blocked: ${file.path} exceeds the ${this.options.maxFileBytes} byte repository file limit`
      }
      if (mode === "120000") {
        const link = await this.run(this.options.canonicalDirectory, ["cat-file", "blob", sha!], { maxBytes: 4_096 })
        if (link.exitCode !== 0) throw new CommandFailure(link)
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), link.stdout))
        if (path.posix.isAbsolute(link.stdout) || target === ".." || target.startsWith("../") ||
            /[\\:\x00-\x1f]/u.test(link.stdout) || target.split("/").some((segment) => segment.toLowerCase() === ".git") ||
            sensitiveHostPath(target)) {
          return `Publication blocked: ${file.path} is a symbolic link outside the repository or to a sensitive path`
        }
      }
    }
    return undefined
  }

  private async blobContainsSecret(sha: string, size: number): Promise<boolean> {
    const decoder = new StringDecoder("utf8")
    let bytes = 0
    let tail = ""
    let found = false
    const result = await this.run(this.options.canonicalDirectory, ["cat-file", "blob", sha], {
      onStdout: (chunk) => {
        bytes += chunk.byteLength
        const window = tail + decoder.write(chunk)
        found ||= SECRET_CONTENT.some((pattern) => pattern.test(window))
        tail = window.slice(-4_096)
      },
    })
    if (result.exitCode !== 0) throw new CommandFailure(result)
    if (bytes !== size) throw new Error("Git blob inspection was incomplete")
    return found || SECRET_CONTENT.some((pattern) => pattern.test(tail + decoder.end()))
  }

  private async changedFiles(commit: string, candidate?: string): Promise<ChangedFile[]> {
    const result = await this.run(
      this.options.canonicalDirectory,
      ["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", ...(candidate ? [commit, candidate] : ["-m", "--root", commit])],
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
    if (/[\\\x00-\x1f]/u.test(file) || file.split("/").some((segment) =>
      segment === ".." || segment === "" || segment.toLowerCase() === ".git")) {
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
    if (pull.html_url !== `https://github.com/${this.options.repository}/pull/${pull.number}` ||
        pull.head.ref !== input.branch || pull.base.ref !== baseBranch ||
        (pull.head.repo !== undefined && pull.head.repo?.full_name.toLowerCase() !== this.options.repository.toLowerCase())) {
      throw new Error(`Existing pull request #${pull.number} does not target the expected Taskfeed branch and base`)
    }
  }

  private async assertDestination(): Promise<void> {
    for (const flags of [[], ["--push"]]) {
      const result = await this.run(this.options.canonicalDirectory, ["remote", "get-url", "--all", ...flags, this.options.remote])
      if (result.exitCode !== 0) throw new CommandFailure(result)
      const urls = result.stdout.trim().split(/\r?\n/u)
      const url = urls[0]!
      if (urls.length !== 1 || parseGitHubRemote(url)?.toLowerCase() !== this.options.repository.toLowerCase()) {
        throw new Error("Git remote does not match the authorized GitHub repository")
      }
    }
  }

  private async push(input: PublicationInput, candidate: string): Promise<void> {
    const ref = `refs/heads/${input.branch}`
    await this.assertDestination()
    await this.requireLeader()
    const result = await this.run(this.options.canonicalDirectory, ["push", "--recurse-submodules=no", this.options.remote, `${candidate}:${ref}`], {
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
