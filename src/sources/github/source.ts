import type { Logger } from "../../util/logger.js"
import { redact } from "../../util/redact.js"
import { stableHash } from "../../util/ids.js"
import type {
  AdmissionAuthorization,
  DecisionComment,
  IssueComment,
  IssueState,
  IssueSummary,
  IssueContext,
  LinkedPullRequest,
  PublishedComment,
  PullRequestInfo,
} from "../../core/types.js"
import type { DependencyIssueSnapshot, ReadyListing, SourceValidation, WorkSource } from "../../core/ports.js"
import { GitHubClient, GitHubError, issuePath, repositoryPath } from "./client.js"

interface GhLabel {
  readonly name: string
}

interface GhIssue {
  readonly number: number
  readonly title: string
  readonly html_url: string
  readonly body?: string | null
  readonly state?: string
  readonly state_reason?: string | null
  readonly updated_at: string
  readonly labels: readonly (GhLabel | string)[]
  readonly pull_request?: unknown
}

interface GhPullRequest {
  readonly number: number
  readonly html_url: string
  readonly state?: string
  readonly merged_at?: string | null
  readonly draft?: boolean
  readonly head?: { readonly sha?: string; readonly ref?: string }
}

interface GhComment {
  readonly id: number
  readonly user?: { readonly login?: string }
  readonly body?: string | null
  readonly issue_url?: string
  readonly html_url?: string
  readonly created_at: string
  readonly updated_at: string
}

interface TimelineEvent {
  readonly id?: number | string
  readonly event?: string
  readonly actor?: { readonly login?: string }
  readonly label?: { readonly name?: string }
  readonly created_at?: string
  readonly source?: {
    readonly issue?: {
      readonly number?: number
      readonly html_url?: string
      readonly state?: string
      readonly pull_request?: unknown
    }
  }
}

interface ReadyAuthorization {
  readonly ok: boolean
  readonly reason?: string
  readonly actor?: string
  readonly at?: string
  readonly labels?: ReadonlyArray<{
    readonly name: string
    readonly actor: string
    readonly at: string
    readonly eventID?: number | string
  }>
}

/**
 * Authorization is evaluated from timeline state, not from discovery output.
 * A label only counts while its latest event is an authorized application.
 */
function authorizeReady(input: {
  timeline: readonly TimelineEvent[]
  currentLabels: readonly string[]
  triggerLabels: readonly string[]
  enqueueUsers: readonly string[]
}): ReadyAuthorization {
  const allowed = new Set(input.enqueueUsers.map((value) => value.toLowerCase()))
  const active = new Map<
    string,
    { actor: string; at: string; eventID?: number | string }
  >()
  for (const event of input.timeline) {
    const label = event.label?.name
    if (!label || !input.triggerLabels.includes(label)) continue
    if (event.event === "labeled") {
      active.delete(label)
      if (typeof event.actor?.login === "string" && typeof event.created_at === "string") {
        active.set(label, {
          actor: event.actor.login,
          at: event.created_at,
          ...(event.id === undefined ? {} : { eventID: event.id }),
        })
      }
      continue
    }
    if (event.event === "unlabeled") active.delete(label)
  }
  for (const label of input.triggerLabels) {
    if (!input.currentLabels.includes(label)) {
      return { ok: false, reason: `ready label ${label} is no longer present` }
    }
    const applied = active.get(label)
    if (!applied) {
      return { ok: false, reason: `no active ready-label history for ${label}` }
    }
    if (!allowed.has(applied.actor.toLowerCase())) {
      return { ok: false, reason: `ready label ${label} was applied by unauthorized user ${applied.actor}` }
    }
  }
  const values = [...active.values()]
  if (values.some((value) => !Number.isFinite(Date.parse(value.at)))) {
    return { ok: false, reason: "the active ready-label timestamp is invalid" }
  }
  const latest = values.sort((left, right) => Date.parse(right.at) - Date.parse(left.at))[0]
  if (!latest) return { ok: false, reason: "no active ready-label application" }
  return {
    ok: true,
    actor: latest.actor,
    at: latest.at,
    labels: input.triggerLabels.map((name) => {
      const value = active.get(name)!
      return { name, actor: value.actor, at: value.at, ...(value.eventID === undefined ? {} : { eventID: value.eventID }) }
    }),
  }
}

const LABEL_COLORS: Record<string, string> = {
  "agent-ready": "0e8a16",
  "agent-running": "1d76db",
  "agent-review": "fbca04",
  "agent-blocked": "d93f0b",
  "agent-completed": "5319e7",
}

export interface GitHubSourceOptions {
  readonly client: GitHubClient
  readonly repository: string
  readonly logger: Logger
  readonly maxPages?: number
}

export class GitHubSource implements WorkSource {
  readonly repository: string
  private readonly client: GitHubClient
  private readonly logger: Logger
  private readonly maxPages: number
  private publisherLogin?: string

  constructor(options: GitHubSourceOptions) {
    this.client = options.client
    this.repository = options.repository
    this.logger = options.logger
    this.maxPages = options.maxPages ?? 10
  }

  async validate(): Promise<SourceValidation> {
    await this.client.raw(["auth", "status"])
    await this.commentPublisher()
    const repo = await this.client.api<{
      full_name: string
      default_branch: string
      permissions?: { push?: boolean; admin?: boolean; maintain?: boolean }
    }>(repositoryPath(this.repository))
    const canWrite = repo.permissions?.push || repo.permissions?.admin || repo.permissions?.maintain
    if (!canWrite) {
      throw new GitHubError(
        `GitHub token does not have write access to ${repo.full_name}; Taskfeed needs label and comment access`,
        "forbidden",
      )
    }
    return { defaultBranch: repo.default_branch, repository: repo.full_name }
  }

  async ensureLabels(labels: readonly string[], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return
    const existing = await this.client.gh<readonly { name: string }[]>([
      "label",
      "list",
      "--repo",
      this.repository,
      "--limit",
      "1000",
      "--json",
      "name",
    ])
    const names = new Set(existing.map((label) => label.name))
    for (const label of labels) {
      if (names.has(label)) continue
      await this.client.raw([
        "label",
        "create",
        label,
        "--repo",
        this.repository,
        "--color",
        LABEL_COLORS[label] ?? "ededed",
        "--description",
        label === "agent-ready"
          ? "Taskfeed: authorized developer marked this issue ready for automation"
          : "Taskfeed automation status",
      ])
      this.logger.info("created GitHub label", { label })
    }
  }

  async listReady(input: {
    triggerLabels: readonly string[]
    enqueueUsers: readonly string[]
    signal?: AbortSignal
  }): Promise<ReadyListing> {
    const issues: IssueSummary[] = []
    const skipped: { number: number; reason: string }[] = []
    for (let page = 1; page <= this.maxPages; page++) {
      if (input.signal?.aborted) break
      const query = new URLSearchParams({
        state: "open",
        labels: input.triggerLabels.join(","),
        per_page: "100",
        page: String(page),
        sort: "created",
        direction: "asc",
      })
      const batch = await this.client.api<GhIssue[]>(`${repositoryPath(this.repository)}/issues?${query.toString()}`)
      for (const issue of batch) {
        if (issue.pull_request) continue
        const labels = issue.labels.map((label) => (typeof label === "string" ? label : label.name))
        let timeline: TimelineEvent[]
        try {
          timeline = await this.timeline(issue.number)
        } catch (error) {
          if (error instanceof GitHubError && (error.code === "rate_limit" || error.code === "auth")) throw error
          skipped.push({ number: issue.number, reason: error instanceof Error ? error.message : String(error) })
          continue
        }
        const authorization = authorizeReady({
          timeline,
          currentLabels: labels,
          triggerLabels: input.triggerLabels,
          enqueueUsers: input.enqueueUsers,
        })
        if (!authorization.ok) {
          skipped.push({ number: issue.number, reason: authorization.reason ?? "unauthorized ready label" })
          this.logger.warn("ignored ready label", { issue: issue.number, reason: authorization.reason })
          continue
        }
        issues.push({
          repository: this.repository,
          number: issue.number,
          title: issue.title,
          url: issue.html_url,
          updatedAt: issue.updated_at,
          labels,
        })
      }
      if (batch.length < 100) break
    }
    return { issues, skipped }
  }

  async authorizeAdmission(
    summary: IssueSummary,
    policy: { triggerLabels: readonly string[]; enqueueUsers: readonly string[] },
    signal?: AbortSignal,
  ): Promise<AdmissionAuthorization> {
    if (signal?.aborted) throw new Error("issue admission cancelled")
    const issue = await this.client.api<GhIssue>(issuePath(this.repository, summary.number))
    if (issue.pull_request) throw new GitHubError(`issue #${summary.number} is a pull request`, "forbidden")
    if (issue.state !== undefined && issue.state !== "open") {
      throw new GitHubError(`issue #${summary.number} is not open`, "forbidden")
    }
    const labels = issue.labels.map((label) => (typeof label === "string" ? label : label.name))
    const timeline = await this.timeline(summary.number)
    const authorization = authorizeReady({
      timeline,
      currentLabels: labels,
      triggerLabels: policy.triggerLabels,
      enqueueUsers: policy.enqueueUsers,
    })
    if (!authorization.ok || !authorization.actor || !authorization.at || !authorization.labels) {
      throw new GitHubError(
        `issue #${summary.number} is not authorized for enqueue: ${authorization.reason ?? "unknown reason"}`,
        "forbidden",
      )
    }
    const admittedAt = Date.parse(authorization.at)
    if (!Number.isFinite(admittedAt)) {
      throw new GitHubError(`issue #${summary.number} has an invalid ready-label timestamp`, "unknown")
    }
    return {
      repository: this.repository,
      issueNumber: issue.number,
      issueURL: issue.html_url,
      actor: authorization.actor,
      admittedAt,
      labels: [...authorization.labels],
    }
  }

  async loadContext(summary: IssueSummary, signal?: AbortSignal): Promise<IssueContext> {
    if (signal?.aborted) throw new Error("issue load cancelled")
    const issue = await this.client.api<GhIssue>(issuePath(this.repository, summary.number))
    if (issue.pull_request) throw new GitHubError(`issue #${summary.number} is a pull request`, "forbidden")
    if (issue.state !== undefined && issue.state !== "open") {
      throw new GitHubError(`issue #${summary.number} is not open`, "forbidden")
    }
    if (issue.number !== summary.number || issue.html_url !== summary.url) {
      throw new GitHubError(`issue #${summary.number} context identity changed`, "unknown")
    }
    const labels = issue.labels.map((label) => (typeof label === "string" ? label : label.name))
    const timeline = await this.timeline(summary.number)
    const comments = await this.comments(summary.number)
    const body = issue.body ?? ""
    return {
      repository: this.repository,
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      body: body.slice(0, 32_000),
      bodyHash: bodyHash(body),
      labels,
      updatedAt: issue.updated_at,
      comments: this.relevantComments(comments),
      linkedPullRequests: this.linkedPullRequestsFrom(timeline),
    }
  }

  async getIssueState(task: { repository: string; issueNumber: number; issueURL: string }): Promise<IssueState> {
    if (task.repository !== this.repository) throw new Error("issue repository does not match the configured source")
    try {
      const issue = await this.client.api<GhIssue>(issuePath(task.repository, task.issueNumber))
      if (issue.pull_request || issue.number !== task.issueNumber || issue.html_url !== task.issueURL ||
          (issue.state !== "open" && issue.state !== "closed")) {
        throw new Error(`Could not verify the state and identity of issue #${task.issueNumber}`)
      }
      return {
        state: issue.state,
        labels: issue.labels.map((label) => (typeof label === "string" ? label : label.name)),
      }
    } catch (error) {
      if (error instanceof GitHubError && error.code === "not_found") return { state: "missing", labels: [] }
      throw error
    }
  }

  async getDependencyIssue(
    repository: string,
    issueNumber: number,
    signal?: AbortSignal,
  ): Promise<DependencyIssueSnapshot> {
    if (signal?.aborted) throw new Error("dependency lookup cancelled")
    const invalid = (state: DependencyIssueSnapshot["state"]): DependencyIssueSnapshot => ({
      repository,
      number: issueNumber,
      state,
      stateReason: null,
      body: "",
    })
    // Dependencies are same-repository only. A malformed or foreign reference
    // fails closed instead of being used for cross-repository traversal.
    if (repository !== this.repository || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      return invalid("invalid")
    }
    try {
      const issue = await this.client.api<GhIssue>(issuePath(repository, issueNumber))
      const expectedURL = `https://github.com/${repository}/issues/${issueNumber}`.toLowerCase()
      if (issue.pull_request || issue.number !== issueNumber ||
          typeof issue.html_url !== "string" || issue.html_url.toLowerCase() !== expectedURL ||
          (issue.state !== "open" && issue.state !== "closed")) {
        return invalid("invalid")
      }
      return {
        repository,
        number: issueNumber,
        state: issue.state,
        stateReason: stateReason(issue.state, issue.state_reason),
        body: (issue.body ?? "").slice(0, 32_000),
      }
    } catch (error) {
      if (error instanceof GitHubError && error.code === "not_found") return invalid("missing")
      throw error
    }
  }

  async readDecisions(job: { task: { repository: string; issueNumber: number } }): Promise<readonly DecisionComment[]> {
    const comments = await this.comments(job.task.issueNumber)
    return comments.slice(-100).map((comment) => ({
      id: comment.id,
      author: comment.user?.login ?? "unknown",
      body: comment.body ?? "",
      createdAt: comment.created_at,
      updatedAt: comment.updated_at,
    }))
  }

  async getComment(
    repository: string,
    issueNumber: number,
    commentID: number,
  ): Promise<DecisionComment | undefined> {
    if (repository !== this.repository) throw new Error("comment repository does not match the configured source")
    try {
      const comment = await this.client.api<GhComment>(`${repositoryPath(repository)}/issues/comments/${commentID}`)
      if (comment.id !== commentID || comment.issue_url?.toLowerCase() !== `https://api.github.com/${issuePath(repository, issueNumber)}`.toLowerCase()) return undefined
      return {
        id: comment.id,
        author: comment.user?.login ?? "unknown",
        body: comment.body ?? "",
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
      }
    } catch (error) {
      if (error instanceof GitHubError && error.code === "not_found") return undefined
      throw error
    }
  }

  async applyLabels(input: {
    repository: string
    issueNumber: number
    add: readonly string[]
    remove: readonly string[]
  }): Promise<void> {
    if (input.add.length === 0 && input.remove.length === 0) return
    const args = ["issue", "edit", String(input.issueNumber), "--repo", input.repository]
    for (const label of input.add) args.push("--add-label", label)
    for (const label of input.remove) args.push("--remove-label", label)
    await this.client.raw(args)
  }

  async upsertComment(input: {
    repository: string
    issueNumber: number
    marker: string
    body: string
    commentID?: number
  }): Promise<PublishedComment> {
    if (input.repository !== this.repository) throw new Error("comment repository does not match the configured source")
    const safeBody = redact(input.body.trim())
    if (input.marker.startsWith("<!-- taskfeed:artifact:") && safeBody !== input.body.trim()) {
      throw new Error("Review content appears to contain credentials. Remove them before requesting external review.")
    }
    const body = `${safeBody}\n\n${input.marker}`
    const login = await this.commentPublisher()
    const comments = await this.comments(input.issueNumber)
    const previous = comments.find((comment) =>
      comment.user?.login?.toLowerCase() === login && comment.body?.trimEnd().endsWith(input.marker),
    )
    if (previous) {
      if (previous.body === body) return { commentID: previous.id, url: previous.html_url }
      const result = await this.client.api<{ id: number; html_url?: string }>(
        `${repositoryPath(input.repository)}/issues/comments/${previous.id}`,
        { method: "PATCH", body: { body } },
      )
      return { commentID: result.id, ...(result.html_url === undefined ? {} : { url: result.html_url }) }
    }
    const result = await this.client.api<{ id: number; html_url?: string }>(
      `${issuePath(input.repository, input.issueNumber)}/comments`,
      { method: "POST", body: { body } },
    )
    return { commentID: result.id, ...(result.html_url === undefined ? {} : { url: result.html_url }) }
  }

  async listLinkedPullRequests(repository: string, issueNumber: number): Promise<readonly LinkedPullRequest[]> {
    if (repository !== this.repository) throw new Error("pull request repository does not match the configured source")
    const timeline = await this.timeline(issueNumber)
    const found = this.linkedPullRequestsFrom(timeline)
    return await Promise.all(
      found.map(async (pull) => (await this.getPullRequest(repository, pull.number).catch(() => undefined)) ?? pull),
    )
  }

  async getPullRequest(
    repository: string,
    pullRequestNumber: number,
  ): Promise<PullRequestInfo | undefined> {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) {
      throw new Error("invalid pull request number")
    }
    try {
      const detail = await this.client.api<GhPullRequest>(`${repositoryPath(repository)}/pulls/${pullRequestNumber}`)
      if (detail.number !== pullRequestNumber || detail.html_url !== `https://github.com/${repository}/pull/${pullRequestNumber}` ||
          (detail.state !== "open" && detail.state !== "closed") ||
          typeof detail.head?.sha !== "string" || !/^[0-9a-f]{40,64}$/u.test(detail.head.sha) || typeof detail.head.ref !== "string") {
        throw new Error(`Could not verify the state and identity of pull request #${pullRequestNumber}`)
      }
      return {
        number: detail.number,
        url: detail.html_url,
        state: detail.merged_at ? "merged" : detail.state === "closed" ? "closed" : "open",
        headSHA: detail.head.sha,
        headRef: detail.head.ref,
        draft: detail.draft === true,
      }
    } catch (error) {
      if (error instanceof GitHubError && error.code === "not_found") return undefined
      throw error
    }
  }

  private async commentPublisher(): Promise<string> {
    if (this.publisherLogin) return this.publisherLogin
    const user = await this.client.api<{ login: string }>("user")
    if (typeof user?.login !== "string" || !user.login) throw new Error("Could not verify the authenticated GitHub account")
    this.publisherLogin = user.login.toLowerCase()
    return this.publisherLogin
  }

  private async timeline(issueNumber: number): Promise<TimelineEvent[]> {
    const events: TimelineEvent[] = []
    for (let page = 1; page <= 10; page++) {
      const batch = await this.client.api<TimelineEvent[]>(
        `${issuePath(this.repository, issueNumber)}/timeline?per_page=100&page=${page}`,
      )
      events.push(...batch)
      if (batch.length < 100) return events
    }
    throw new Error(`The timeline for issue #${issueNumber} exceeded the authorization history limit`)
  }

  private async comments(issueNumber: number): Promise<GhComment[]> {
    const comments: GhComment[] = []
    for (let page = 1; page <= this.maxPages; page++) {
      const batch = await this.client.api<GhComment[]>(
        `${issuePath(this.repository, issueNumber)}/comments?per_page=100&page=${page}`,
      )
      comments.push(...batch)
      if (batch.length < 100) break
    }
    return comments
  }

  private relevantComments(comments: readonly GhComment[]): IssueComment[] {
    const selected: IssueComment[] = []
    let bytes = 0
    for (const comment of comments.slice(-20)) {
      const body = (comment.body ?? "").slice(0, 8_000)
      bytes += Buffer.byteLength(body)
      if (bytes > 32_000) break
      selected.push({
        id: comment.id,
        author: comment.user?.login ?? "unknown",
        body,
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
      })
    }
    return selected
  }

  private linkedPullRequestsFrom(timeline: readonly TimelineEvent[]): LinkedPullRequest[] {
    const found = new Map<number, LinkedPullRequest>()
    const prefix = `https://github.com/${this.repository.toLowerCase()}/pull/`
    for (const event of timeline) {
      if (event.event !== "cross-referenced") continue
      const issue = event.source?.issue
      if (!issue?.pull_request || typeof issue.number !== "number" || typeof issue.html_url !== "string") continue
      // Cross-references from another repository are not part of this issue's
      // implementation and must never be traversed or associated.
      const url = issue.html_url.toLowerCase()
      if (!url.startsWith(prefix)) continue
      const tail = url.slice(prefix.length)
      if (!/^\d+$/u.test(tail) || Number(tail) !== issue.number || issue.number <= 0) continue
      found.set(issue.number, {
        number: issue.number,
        url: issue.html_url,
        state: issue.state === "closed" ? "closed" : "open",
      })
    }
    return [...found.values()]
  }
}

function stateReason(
  state: "open" | "closed",
  reason: string | null | undefined,
): DependencyIssueSnapshot["stateReason"] {
  if (state === "open") return reason === "reopened" ? "reopened" : null
  if (reason === "completed" || reason === "not_planned" || reason === "duplicate" || reason === "reopened") {
    return reason
  }
  return reason ? "unknown" : null
}

export function bodyHash(body: string): string {
  return stableHash(body, 64)
}
