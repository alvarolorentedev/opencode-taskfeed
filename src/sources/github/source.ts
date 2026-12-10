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
import type { ConversationTarget, DecisionReadPurpose, DependencyIssueSnapshot, ReadyListing, SourceValidation, WorkSource } from "../../core/ports.js"
import { GitHubClient, GitHubError, issuePath, repositoryPath } from "./client.js"
import { z } from "zod"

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
  readonly labels?: readonly GhLabel[]
  readonly base?: { readonly ref?: string; readonly repo?: { readonly full_name?: string } | null }
  readonly head?: { readonly sha?: string; readonly ref?: string; readonly repo?: { readonly full_name?: string } | null }
}

interface GhComment {
  readonly id: number
  readonly user?: { readonly login?: string } | null
  readonly body?: string | null
  readonly issue_url?: string
  readonly html_url?: string
  readonly created_at: string
  readonly updated_at: string
}

const GhCommentSnapshotSchema = z.object({
  id: z.number().int().positive(),
  user: z.object({ login: z.string().optional() }).nullable().optional(),
  body: z.string().nullable().optional(),
  issue_url: z.string().url(),
  html_url: z.string().url().optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).passthrough()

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
  readonly snapshotCacheMs?: number
  readonly now?: () => number
}

interface ObservationWindow {
  readonly issues: Map<number, Promise<GhIssue | undefined>>
  readonly pulls: Map<number, Promise<PullRequestInfo | undefined>>
  readonly timelines: Map<number, Promise<TimelineEvent[]>>
}

export class GitHubSource implements WorkSource {
  readonly repository: string
  private readonly client: GitHubClient
  private readonly logger: Logger
  private readonly maxPages: number
  private readonly snapshotCacheMs: number
  private readonly now: () => number
  private readonly timelines = new Map<number, { updatedAt: string; labels: string; at: number; value: TimelineEvent[] }>()
  private readonly dependencies = new Map<number, { at: number; value: DependencyIssueSnapshot }>()
  private readonly commentSnapshots = new Map<number, { at: number; latestUpdatedAt: string; value: GhComment[] }>()
  private decisionComments?: { fetchedAt: number; cursorAt: number; startAt: number; value: GhComment[] }
  private publisherLogin?: string
  private observation?: ObservationWindow

  constructor(options: GitHubSourceOptions) {
    this.client = options.client
    this.repository = options.repository
    this.logger = options.logger
    this.maxPages = options.maxPages ?? 10
    this.snapshotCacheMs = options.snapshotCacheMs ?? 0
    this.now = options.now ?? Date.now
  }

  async validate(): Promise<SourceValidation> {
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
    const existing = await this.client.apiPages<{ name: string }>(`${repositoryPath(this.repository)}/labels`, Math.max(10, this.maxPages))
    const names = new Set(existing.map((label) => label.name))
    for (const label of labels) {
      if (names.has(label)) continue
      await this.client.api(`${repositoryPath(this.repository)}/labels`, {
        method: "POST",
        body: {
          name: label,
          color: LABEL_COLORS[label] ?? "ededed",
          description: label === "agent-ready"
            ? "Taskfeed: authorized developer marked this issue ready for automation"
            : "Taskfeed automation status",
        },
      })
      this.logger.info("created GitHub label", { label })
    }
  }

  async applyLabels(input: {
    repository: string
    issueNumber: number
    add: readonly string[]
    remove: readonly string[]
  }): Promise<void> {
    if (input.add.length === 0 && input.remove.length === 0) return
    if (input.add.length > 0) {
      await this.client.api(`${issuePath(input.repository, input.issueNumber)}/labels`, {
        method: "POST",
        body: { labels: input.add },
      })
    }
    for (const label of input.remove) {
      await this.client.api(`${issuePath(input.repository, input.issueNumber)}/labels/${encodeURIComponent(label)}`, {
        method: "DELETE",
      }).catch((error) => {
        if (error instanceof GitHubError && error.code === "not_found") return
        throw error
      })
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
          timeline = await this.discoveryTimeline(issue.number, issue.updated_at, labels)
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
    // Admission is an authorization boundary: never reuse a timeline observed
    // earlier in the tick, even though observational reads share one.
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
    const timeline = await this.discoveryTimeline(summary.number, issue.updated_at, labels)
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

  async getIssueState(
    task: { repository: string; issueNumber: number; issueURL: string },
    options?: { fresh?: boolean },
  ): Promise<IssueState> {
    if (task.repository !== this.repository) throw new Error("issue repository does not match the configured source")
    try {
      const issue = options?.fresh || !this.observation
        ? await this.client.api<GhIssue>(issuePath(task.repository, task.issueNumber))
        : await this.observationIssue(task.issueNumber)
      if (issue === undefined) return { state: "missing", labels: [] }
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
    const cached = this.dependencies.get(issueNumber)
    if (cached && this.snapshotCacheMs > 0 && this.now() - cached.at < this.snapshotCacheMs) return cached.value
    try {
      const issue = this.observation
        ? await this.observationIssue(issueNumber)
        : await this.client.api<GhIssue>(issuePath(repository, issueNumber))
      if (issue === undefined) {
        const snapshot = invalid("missing")
        this.dependencies.set(issueNumber, { at: this.now(), value: snapshot })
        return snapshot
      }
      const expectedURL = `https://github.com/${repository}/issues/${issueNumber}`.toLowerCase()
      if (issue.pull_request || issue.number !== issueNumber ||
          typeof issue.html_url !== "string" || issue.html_url.toLowerCase() !== expectedURL ||
          (issue.state !== "open" && issue.state !== "closed")) {
        const snapshot = invalid("invalid")
        this.dependencies.set(issueNumber, { at: this.now(), value: snapshot })
        return snapshot
      }
      const snapshot = {
        repository,
        number: issueNumber,
        state: issue.state === "closed" ? "closed" as const : "open" as const,
        stateReason: stateReason(issue.state, issue.state_reason),
        body: (issue.body ?? "").slice(0, 32_000),
      }
      this.dependencies.set(issueNumber, { at: this.now(), value: snapshot })
      return snapshot
    } catch (error) {
      if (error instanceof GitHubError && error.code === "not_found") {
        const snapshot = invalid("missing")
        this.dependencies.set(issueNumber, { at: this.now(), value: snapshot })
        return snapshot
      }
      throw error
    }
  }

  async readDecisions(
    target: ConversationTarget & { since?: number },
    purpose?: DecisionReadPurpose,
  ): Promise<readonly DecisionComment[]> {
    const url = this.conversationURL(target.repository, target.conversationNumber)
    const snapshot = await this.recentDecisionComments(
      target.since,
      purpose === "approval" ? 5_000 : Math.max(5_000, this.snapshotCacheMs),
    )
    const comments = snapshot.filter((comment) => comment.issue_url?.toLowerCase() === url)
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
    conversationNumber: number,
    commentID: number,
  ): Promise<DecisionComment | undefined> {
    const url = this.conversationURL(repository, conversationNumber)
    if (!Number.isSafeInteger(commentID) || commentID < 1) throw new Error("invalid GitHub comment ID")
    try {
      const comment = GhCommentSnapshotSchema.parse(await this.client.api(`${repositoryPath(repository)}/issues/comments/${commentID}`))
      if (comment.id !== commentID || comment.issue_url.toLowerCase() !== url) return undefined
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

  private conversationURL(repository: string, conversationNumber: number): string {
    if (repository !== this.repository) throw new Error("comment repository does not match the configured source")
    return `https://api.github.com/${issuePath(repository, conversationNumber)}`.toLowerCase()
  }

  async upsertComment(input: ConversationTarget & {
    marker: string
    body: string
  }): Promise<PublishedComment> {
    if (input.repository !== this.repository) throw new Error("comment repository does not match the configured source")
    const endpoint = issuePath(input.repository, input.conversationNumber)
    const safeBody = redact(input.body.trim())
    if (input.marker.startsWith("<!-- taskfeed:artifact:") && safeBody !== input.body.trim()) {
      throw new Error("Review content appears to contain credentials. Remove them before requesting external review.")
    }
    const body = `${safeBody}\n\n${input.marker}`
    const login = await this.commentPublisher()
    const comments = await this.comments(input.conversationNumber)
    const previous = comments.find((comment) =>
      comment.user?.login?.toLowerCase() === login && comment.body?.trimEnd().endsWith(input.marker),
    )
    if (previous?.body === body) return { commentID: previous.id, url: previous.html_url }
    // A write can succeed even when its response is lost.
    this.commentSnapshots.delete(input.conversationNumber)
    const result = await this.client.api<{ id: number; html_url?: string }>(
      previous ? `${repositoryPath(input.repository)}/issues/comments/${previous.id}` : `${endpoint}/comments`,
      { method: previous ? "PATCH" : "POST", body: { body } },
    )
    return { commentID: result.id, ...(result.html_url === undefined ? {} : { url: result.html_url }) }
  }

  async listLinkedPullRequests(repository: string, issueNumber: number): Promise<readonly LinkedPullRequest[]> {
    if (repository !== this.repository) throw new Error("pull request repository does not match the configured source")
    const timeline = this.observation
      ? await this.observationTimeline(issueNumber)
      : await this.timeline(issueNumber)
    const found = this.linkedPullRequestsFrom(timeline)
    return await Promise.all(
      found.map(async (pull) => (await this.getPullRequest(repository, pull.number).catch(() => undefined)) ?? pull),
    )
  }

  async getPullRequest(
    repository: string,
    pullRequestNumber: number,
    options?: { fresh?: boolean },
  ): Promise<PullRequestInfo | undefined> {
    if (repository !== this.repository) throw new Error("pull request repository does not match the configured source")
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) {
      throw new Error("invalid pull request number")
    }
    const observation = options?.fresh ? undefined : this.observation
    const cached = observation?.pulls.get(pullRequestNumber)
    if (cached) return await cached
    const read = this.readPullRequest(repository, pullRequestNumber)
    observation?.pulls.set(pullRequestNumber, read)
    return await read
  }

  private async readPullRequest(repository: string, pullRequestNumber: number): Promise<PullRequestInfo | undefined> {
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
        baseRef: detail.base?.ref,
        ...(detail.base?.repo === undefined ? {} : { baseRepository: detail.base.repo?.full_name ?? null }),
        ...(detail.head.repo === undefined ? {} : { headRepository: detail.head.repo?.full_name ?? null }),
        draft: detail.draft === true,
        ...(Array.isArray(detail.labels) ? { labels: detail.labels.flatMap((label) => typeof label?.name === "string" ? [label.name] : []) } : {}),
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

  async remoteStatus() {
    const diagnostics = await this.client.diagnostics()
    const retryAt = Math.max(0, ...Object.values(diagnostics.resources).map((resource) => resource.cooldownUntil ?? 0))
    const activeRetryAt = retryAt > this.now() ? retryAt : undefined
    return {
      available: activeRetryAt === undefined,
      ...(activeRetryAt === undefined ? {} : { retryAt: activeRetryAt }),
      ...(activeRetryAt === undefined ? {} : {
        reason: Object.values(diagnostics.resources).some((resource) => resource.cooldownUntil === activeRetryAt && resource.cooldownReason === "rate_limit")
          ? "rate_limit" as const
          : "transient" as const,
      }),
      diagnostics,
    }
  }

  async assertRemoteAvailable(): Promise<void> {
    await this.client.assertAvailable()
  }

  refreshRemoteSnapshots(): void {
    this.timelines.clear()
    this.dependencies.clear()
    this.commentSnapshots.clear()
    this.decisionComments = undefined
    this.observation = undefined
  }

  beginObservation(): void {
    this.observation = { issues: new Map(), pulls: new Map(), timelines: new Map() }
  }

  endObservation(): void {
    this.observation = undefined
  }

  private async observationIssue(issueNumber: number): Promise<GhIssue | undefined> {
    const cached = this.observation?.issues.get(issueNumber)
    if (cached) return await cached
    const read = this.client.api<GhIssue>(issuePath(this.repository, issueNumber)).catch((error) => {
      if (error instanceof GitHubError && error.code === "not_found") return undefined
      throw error
    })
    this.observation?.issues.set(issueNumber, read)
    return await read
  }

  private async observationTimeline(issueNumber: number): Promise<TimelineEvent[]> {
    const cached = this.observation?.timelines.get(issueNumber)
    if (cached) return await cached
    const read = this.timeline(issueNumber)
    this.observation?.timelines.set(issueNumber, read)
    return await read
  }

  private async discoveryTimeline(
    issueNumber: number,
    updatedAt: string,
    labels: readonly string[],
  ): Promise<TimelineEvent[]> {
    const labelKey = [...labels].sort().join("\0")
    const cached = this.timelines.get(issueNumber)
    if (cached && this.snapshotCacheMs > 0 && cached.updatedAt === updatedAt && cached.labels === labelKey &&
        this.now() - cached.at < this.snapshotCacheMs) return cached.value
    const value = await this.timeline(issueNumber)
    this.timelines.set(issueNumber, { updatedAt, labels: labelKey, at: this.now(), value })
    return value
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
    const cached = this.commentSnapshots.get(issueNumber)
    if (cached && this.now() - cached.at < 5_000) return cached.value
    const comments = new Map<number, GhComment>((cached?.value ?? []).map((comment) => [comment.id, comment]))
    const since = cached?.latestUpdatedAt
      ? new Date(Math.max(0, Date.parse(cached.latestUpdatedAt) - 1_000)).toISOString()
      : undefined
    for (let page = 1; page <= this.maxPages; page++) {
      const query = new URLSearchParams({ per_page: "100", page: String(page), ...(since ? { since } : {}) })
      const batch = await this.client.api<GhComment[]>(
        `${issuePath(this.repository, issueNumber)}/comments?${query.toString()}`,
      )
      for (const comment of batch) comments.set(comment.id, comment)
      if (batch.length < 100) break
    }
    const value = [...comments.values()].sort((left, right) => left.id - right.id)
    const latestUpdatedAt = value.reduce((latest, comment) => comment.updated_at > latest ? comment.updated_at : latest, "")
    this.commentSnapshots.set(issueNumber, { at: this.now(), latestUpdatedAt, value })
    return value
  }

  private async recentDecisionComments(requiredSince?: number, maxAgeMs = 5_000): Promise<GhComment[]> {
    const now = this.now()
    const cached = this.decisionComments
    if (cached && now - cached.fetchedAt < maxAgeMs &&
        (requiredSince === undefined || requiredSince >= cached.startAt)) return cached.value

    const initialSince = Math.max(0, Math.min(now - 7 * 86_400_000, requiredSince ?? Number.POSITIVE_INFINITY))
    let sinceAt = cached ? Math.max(0, cached.cursorAt - 1_000) : initialSince
    if (cached && requiredSince !== undefined && requiredSince < cached.startAt) sinceAt = requiredSince
    const query = new URLSearchParams({ since: new Date(sinceAt).toISOString(), sort: "updated", direction: "asc" })
    const updated = await this.client.apiPages<GhComment>(`${repositoryPath(this.repository)}/issues/comments?${query}`, Math.max(100, this.maxPages))
    const comments = new Map<number, GhComment>((cached?.value ?? []).map((comment) => [comment.id, comment]))
    for (const value of updated) {
      const parsed = GhCommentSnapshotSchema.safeParse(value)
      if (!parsed.success || !Number.isFinite(Date.parse(parsed.data.created_at)) || !Number.isFinite(Date.parse(parsed.data.updated_at))) {
        throw new GitHubError("GitHub returned invalid issue comment data", "unknown")
      }
      comments.set(parsed.data.id, parsed.data)
    }
    const cutoff = now - 7 * 86_400_000
    const value = [...comments.values()]
      .filter((comment) => Date.parse(comment.updated_at) >= cutoff || isApprovalComment(comment.body ?? ""))
      .sort((left, right) => left.id - right.id)
      .slice(-10_000)
    const startAt = Math.min(cached?.startAt ?? initialSince, requiredSince ?? Number.POSITIVE_INFINITY)
    this.decisionComments = { fetchedAt: now, cursorAt: now, startAt, value }
    return value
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

function isApprovalComment(body: string): boolean {
  return /^\/taskfeed\s+(?:approve|request-changes|outcome)\b/iu.test(body.trim())
}

export function bodyHash(body: string): string {
  return stableHash(body, 64)
}
