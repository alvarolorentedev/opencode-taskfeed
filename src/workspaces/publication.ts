import path from "node:path"
import { parseGitHubRemote } from "../config/repository.js"
import type { CommandOptions, CommandRunner, CommandResult } from "../util/process.js"
import { CommandFailure } from "../util/process.js"
import type { Logger } from "../util/logger.js"
import type { PublicationResult } from "../core/types.js"
import type { PublicationIdentity, PublicationInput } from "../core/ports.js"
import { GitHubClient, GitHubError, repositoryPath } from "../sources/github/client.js"
import { redact } from "../util/redact.js"
import { scanSecrets, unapprovedFinding, type SecretException } from "./secrets.js"

export interface GitHubPublisherOptions {
  readonly runner: CommandRunner
  readonly client: GitHubClient
  readonly logger: Logger
  readonly repository: string
  readonly canonicalDirectory: string
  readonly baseBranch?: string
  readonly remote: string
  readonly branchPrefix: string
  /** Internal credential scan. Disable to delegate to external pre-push tooling or GitHub push protection. */
  readonly protectedPaths?: readonly string[]
  readonly secretExceptions?: readonly SecretException[]
  readonly enabled: boolean
  readonly isLeader?: () => Promise<boolean>
}

interface PullRequest {
  readonly number: number
  readonly html_url: string
  readonly state?: string
  readonly draft: boolean
  readonly merged?: boolean
  readonly node_id?: string
  readonly user?: { readonly login: string }
  readonly body?: string | null
  readonly head: { readonly ref: string; readonly sha: string; readonly repo?: { readonly full_name: string } | null }
  readonly base: { readonly ref: string }
}

interface ChangedFile {
  readonly path: string
  readonly mode: string
  readonly previousMode: string
  readonly sha: string
}

const GITHUB_MAX_FILE_BYTES = 100 * 1024 * 1024
const SHA = /^[0-9a-f]{40}$/u

export class GitHubPublisher {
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
      const baseBranch = await this.resolveBaseBranch(input.baseBranch, Boolean(input.existingPullRequest))
      if (input.repository !== this.options.repository ||
          !input.branch.startsWith(this.options.branchPrefix) || input.branch === baseBranch ||
          input.workspace.branch !== input.branch) {
        return { status: "failed", branch: input.branch, error: "Branch is not a Taskfeed-owned branch" }
      }
      await this.assertDestination()
      const ref = await this.run(this.options.canonicalDirectory, ["rev-parse", "--verify", `refs/heads/${input.branch}^{commit}`])
      if (ref.exitCode !== 0 || (!input.refreshOnly && ref.stdout.trim() !== input.headSHA)) {
        return { status: "failed", reason: "candidate_changed", branch: input.branch, error: "The assigned branch no longer points at the saved candidate" }
      }
      const candidate = input.headSHA
      const { remoteHead, remoteBase } = await this.remoteBaseline(input, candidate, baseBranch)
      if (input.refreshOnly && (remoteHead !== candidate || input.existingPullRequest?.headSHA !== candidate)) {
        return { status: "failed", reason: "candidate_changed", error: "The review candidate no longer matches the original remote commit" }
      }
      const reviewBase = await this.trustedScanBase(input, candidate, baseBranch, remoteBase)
      const baseAdvanced = remoteBase !== reviewBase
      let guard: Pick<PublicationResult, "reason" | "error"> | undefined
      try {
        guard = await this.scanOutgoing(reviewBase, candidate)
      } catch {
        return { status: "failed", reason: "scanner_unavailable", branch: input.branch,
          error: "Outgoing history could not be scanned completely. Verify Git objects and the installed Secretlint package, then continue publication." }
      }
      if (guard) return { status: "local_only", branch: input.branch, ...guard }

      const existing = await this.existingPullRequest(input, candidate, baseBranch)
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
        baseBranch,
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

  async recover(input: PublicationIdentity): Promise<
    | { kind: "published"; number: number; url: string }
    | { kind: "partial" | "absent" | "unknown" }
  > {
    if (!input.baseBranch || !SHA.test(input.headSHA) || input.repository !== this.options.repository ||
        !input.branch.startsWith(this.options.branchPrefix)) return { kind: "unknown" }
    await this.options.client.assertAvailable()
    await this.assertDestination()
    const [pull, branchSHA] = await Promise.all([
      this.findPullRequest(input, input.baseBranch), this.remoteSHA(input.branch),
    ])
    if (pull?.head.sha === input.headSHA) return { kind: "published", number: pull.number, url: pull.html_url }
    if (branchSHA === input.headSHA) return { kind: "partial" }
    const previousSHA = input.existingPullRequest?.headSHA
    if (previousSHA && branchSHA === previousSHA && pull?.head.sha === previousSHA) return { kind: "absent" }
    if (!pull && !branchSHA) return { kind: "absent" }
    return { kind: "unknown" }
  }

  private async requireLeader(): Promise<void> {
    if (this.options.isLeader && !await this.options.isLeader()) throw new Error("Publication claim is stale")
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

  private async scanOutgoing(baseline: string, candidate: string): Promise<Pick<PublicationResult, "reason" | "error"> | undefined> {
    const cwd = this.options.canonicalDirectory
    const range = `${baseline}..${candidate}`
    const [commits, objects] = await Promise.all([
      this.run(cwd, ["rev-list", "--reverse", range]),
      this.run(cwd, ["rev-list", "--objects", "--no-object-names", range], { maxBytes: 16 * 1024 * 1024 }),
    ])
    const ids = (result: CommandResult) => {
      const output = result.stdout.split(/\r?\n/u).filter(Boolean)
      if (result.exitCode !== 0 || output.some((sha) => !SHA.test(sha))) throw new Error("Git history is incomplete")
      return output
    }
    const commitIDs = ids(commits)
    if (!commitIDs.length) return undefined
    const objectIDs = ids(objects)
    const sizes = await this.blobSizes(objectIDs)
    for (const [sha, size] of sizes) {
      if (size > GITHUB_MAX_FILE_BYTES) return { reason: "artifact_policy", error: `Outgoing Git object ${sha} exceeds GitHub's 100 MiB file limit` }
    }

    const covered = new Set<string>()
    const scanned = new Set<string>()
    for (const commit of commitIDs) {
      const message = await this.run(cwd, ["show", "-s", "--format=%an%n%ae%n%cn%n%ce%n%B", commit])
      if (message.exitCode !== 0) throw new Error("Commit metadata could not be read")
      const metadata = (await scanSecrets("[commit metadata]", message.stdout))[0]
      if (metadata) return this.secret("[commit metadata]", commit, metadata)
      for (const { path: file, mode, previousMode, sha } of await this.changedFiles(commit)) {
        const name = (await scanSecrets("[Git path]", file))[0]
        if (name) return this.secret("[redacted path]", commit, name)
        if (this.options.protectedPaths?.some((prefix) => file === prefix || file.startsWith(`${prefix}/`)) ||
            mode === "160000" || previousMode === "160000" || file === ".gitmodules") {
          return { reason: "artifact_policy", error: `Publication blocked by protected path or submodule policy: ${redact(file)}` }
        }
        if (mode === "000000") continue
        if (mode === "120000") {
          covered.add(sha)
          const link = await this.run(cwd, ["cat-file", "blob", sha], { maxBytes: 4_096 })
          if (link.exitCode !== 0) throw new Error("Symbolic link could not be read")
          const target = link.stdout
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target))
          const sensitive = (value: string) => /(?:^|\/)(?:\.git|\.ssh|\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa)(?:\/|$)/iu.test(value)
          const entry = await this.run(cwd, ["--literal-pathspecs", "ls-tree", "-z", commit, "--", resolved], { maxBytes: 8192 })
          if (!target || path.posix.isAbsolute(target) || /[\\:\x00-\x1f]/u.test(target) || resolved === ".." ||
              resolved.startsWith("../") || sensitive(file) || sensitive(resolved) ||
              this.options.protectedPaths?.some((prefix) => resolved === prefix || resolved.startsWith(`${prefix}/`)) ||
              entry.exitCode !== 0 || !/^100(?:644|755) blob [0-9a-f]{40}\t[^\0]+\0$/u.test(entry.stdout)) {
            return { reason: "artifact_policy", error: `Publication blocked by unsafe symbolic link: ${redact(file)}` }
          }
          const finding = (await scanSecrets(file, link.stdout))[0]
          if (finding) return this.secret(file, commit, finding)
          continue
        }
        const key = `${sha}\0${file}`
        if (scanned.has(key)) continue
        scanned.add(key)
        covered.add(sha)
        const size = sizes.get(sha) ?? (await this.blobSizes([sha])).get(sha)
        if (size === undefined) throw new Error("Changed blob size could not be verified")
        if (size > GITHUB_MAX_FILE_BYTES) return { reason: "artifact_policy", error: `Outgoing Git object ${sha} exceeds GitHub's 100 MiB file limit` }
        const bytes = Buffer.allocUnsafe(size)
        let count = 0
        const blob = await this.run(cwd, ["cat-file", "blob", sha], { onStdout: (chunk) => {
          if (chunk.length > size - count) throw new Error("Unexpected Git blob length")
          count += chunk.copy(bytes, count)
        } })
        if (blob.exitCode !== 0 || count !== size) throw new Error("Changed blob could not be read completely")
        // Scan the full decoded view, including ASCII tokens stored in binary files.
        const findings = await scanSecrets(file, bytes.toString("utf8"))
        const finding = unapprovedFinding(findings, this.options.secretExceptions ?? [], file, sha)
        if (finding) return this.secret(file, commit, finding)
      }
    }
    if ([...sizes.keys()].some((sha) => !covered.has(sha))) throw new Error("An outgoing blob was not covered")
    return undefined
  }

  private async blobSizes(ids: readonly string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>()
    if (!ids.length) return sizes
    const types = await this.run(this.options.canonicalDirectory, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], {
      stdin: `${ids.join("\n")}\n`, maxBytes: 16 * 1024 * 1024,
    })
    const rows = types.stdout.split(/\r?\n/u).filter(Boolean)
    if (types.exitCode !== 0 || rows.length !== ids.length) throw new Error("Git object inspection was incomplete")
    for (const [index, row] of rows.entries()) {
      const match = /^([0-9a-f]{40}) (blob|tree|commit) (\d+)$/u.exec(row)
      if (!match || match[1] !== ids[index] || !Number.isSafeInteger(Number(match[3]))) throw new Error("Invalid Git object record")
      if (match[2] === "blob") sizes.set(match[1]!, Number(match[3]))
    }
    return sizes
  }

  private async changedFiles(commit: string, candidate?: string): Promise<ChangedFile[]> {
    const result = await this.run(this.options.canonicalDirectory, ["diff-tree", "--no-commit-id", "--raw", "--no-renames", "-r", "-z",
      ...(candidate ? [commit, candidate] : ["-m", "--root", commit])])
    if (result.exitCode !== 0) throw new Error("Git changed paths could not be read")
    const entries = result.stdout.split("\0")
    if (entries.pop() !== "" || entries.length % 2 !== 0) throw new Error("Invalid changed path records")
    const files: ChangedFile[] = []
    for (let index = 0; index < entries.length; index += 2) {
      const meta = /^:([0-7]{6}) (000000|100644|100755|120000|160000) [0-9a-f]{40} ([0-9a-f]{40}) [ADMT]$/u.exec(entries[index]!)
      const file = entries[index + 1]!
      if (!meta || /[\\\x00-\x1f]/u.test(file) || file.split("/").some((part) => !part || part === ".." || part.toLowerCase() === ".git")) {
        throw new Error("An outgoing Git path or mode could not be safely read")
      }
      files.push({ path: file, previousMode: meta[1]!, mode: meta[2]!, sha: meta[3]! })
    }
    return files
  }

  private secret(file: string, commit: string, finding: { rule: string; line: number }) {
    return { reason: "secret_finding" as const,
      error: `Publication blocked: probable secret in ${redact(file)} at ${commit} (line ${finding.line}, ${finding.rule}): [redacted]` }
  }

  private async existingPullRequest(
    input: PublicationInput,
    candidate: string,
    baseBranch: string,
  ): Promise<PullRequest | undefined> {
    const found = await this.findPullRequest(input, baseBranch)
    if (!found) return
    this.assertOpen(found)
    if (found.draft) throw new Error("The associated pull request is a draft")
    if (found.head.sha !== candidate && found.head.sha !== input.existingPullRequest?.headSHA) {
      throw new Error("Existing pull request head differs from the recorded candidate")
    }
    if (found.head.sha !== candidate && !(await this.isAncestor(found.head.sha, candidate))) {
      throw new Error("Existing pull request head is not a fast-forward ancestor of the validated commit")
    }
    return found
  }

  private assertOpen(pull: PullRequest): void {
    if (pull.state !== "open" || pull.merged === true || typeof pull.draft !== "boolean") {
      throw new Error(`Existing pull request #${pull.number} is not open; Taskfeed will not modify its branch`)
    }
  }

  private assertPullIdentity(input: PublicationIdentity, pull: PullRequest, baseBranch: string): void {
    if (!Number.isSafeInteger(pull.number) || pull.number < 1 ||
        (input.existingPullRequest && (pull.number !== input.existingPullRequest.number || pull.html_url !== input.existingPullRequest.url)) ||
        pull.html_url.toLowerCase() !== `https://github.com/${this.options.repository}/pull/${pull.number}`.toLowerCase() ||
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
    const result = await this.run(this.options.canonicalDirectory, ["push", "--recurse-submodules=no", "--no-follow-tags", this.options.remote, `${candidate}:${ref}`], {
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

  private async resolveBaseBranch(preferred?: string, pinned = false): Promise<string> {
    if (pinned && preferred) return preferred
    if (this.options.baseBranch) return this.options.baseBranch
    if (preferred) return preferred
    const repo = await this.options.client.api<{ default_branch?: string }>(
      `${repositoryPath(this.options.repository)}`,
    )
    if (!repo.default_branch) throw new Error("Could not resolve the GitHub default branch")
    return repo.default_branch
  }

  private async findPullRequest(input: PublicationIdentity, baseBranch: string): Promise<PullRequest | undefined> {
    if (input.existingPullRequest) {
      const { number } = input.existingPullRequest
      if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid recorded pull request number")
      const pull = await this.pullRequestDetail(input, number)
      this.assertPullIdentity(input, pull, baseBranch)
      return pull
    }
    const owner = this.options.repository.split("/")[0]!
    const pulls = await this.options.client.api<PullRequest[]>(
      `${repositoryPath(this.options.repository)}/pulls?state=all&head=${encodeURIComponent(`${owner}:${input.branch}`)}`,
    )
    if (pulls.length === 0) return
    if (pulls.length > 1) throw new Error("Multiple pull requests use the Taskfeed branch")
    const pull = await this.pullRequestDetail(input, pulls[0]!.number)
    this.assertPullIdentity(input, pull, baseBranch)
    const publisher = await this.options.client.api<{ login: string }>("user")
    if (!pull.body?.includes(`<!-- taskfeed:publication:${input.jobID} -->`) ||
        !pull.user?.login || pull.user.login.toLowerCase() !== publisher.login?.toLowerCase()) {
      throw new Error("The pull request on the assigned branch has no verified Taskfeed association")
    }
    return pull
  }

  private async pullRequestDetail(input: PublicationIdentity, number: number): Promise<PullRequest> {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid pull request number")
    return await this.options.client.api<PullRequest>(`${repositoryPath(this.options.repository)}/pulls/${number}`)
  }

  private async ensurePullRequest(
    input: PublicationInput,
    headSHA: string,
    baseBranch: string,
    existing: PullRequest | undefined,
  ): Promise<PullRequest> {
    let pull = existing && existing.head.sha !== headSHA ? await this.pullRequestDetail(input, existing.number) : existing
    await this.requireLeader()
    pull ??= await this.options.client.api<PullRequest>(`${repositoryPath(this.options.repository)}/pulls`, {
      method: "POST",
      body: {
        title: this.title(input),
        head: input.branch,
        base: baseBranch,
        body: this.body(input),
        draft: false,
      },
    })
    this.assertPullIdentity(input, pull, baseBranch)
    this.assertOpen(pull)
    if (pull.head.sha !== headSHA) {
      throw new GitHubError("GitHub pull request head has not reached the validated commit", "network", true)
    }
    if (pull.draft) throw new Error("The associated pull request is a draft")
    return pull
  }

  private title(input: PublicationInput): string {
    return redact(`[Taskfeed] #${input.issueNumber} ${input.title}`).slice(0, 240)
  }

  private body(input: PublicationInput): string {
    const summary = redact(input.summary).slice(0, 8000).trim()
    return [
      `Refs #${input.issueNumber} (${input.issueURL})`,
      "",
      `Scanned commit: \`${input.headSHA}\``,
      "",
      ...summary.split(/\r?\n/u).filter(Boolean).map((line) => `    ${line}`),
      "",
      `<!-- taskfeed:publication:${input.jobID} -->`,
    ].join("\n")
  }
}
