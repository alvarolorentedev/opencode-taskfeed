import type { Logger } from "../../util/logger.js"
import { stableHash } from "../../util/ids.js"
import type {
  DecisionComment,
  IssueComment,
  IssueSummary,
  IssueTask,
  LinkedPullRequest,
  PublishedComment,
} from "../../core/types.js"
import type { ReadyListing, SourceValidation, WorkSource } from "../../core/ports.js"
import { GitHubClient, GitHubError, issuePath, repositoryPath } from "./client.js"

interface GhLabel {
  readonly name: string
}

interface GhIssue {
  readonly number: number
  readonly title: string
  readonly html_url: string
  readonly body?: string | null
  readonly updated_at: string
  readonly labels: readonly (GhLabel | string)[]
  readonly pull_request?: unknown
}

interface GhComment {
  readonly id: number
  readonly user?: { readonly login?: string }
  readonly body?: string | null
  readonly created_at: string
  readonly updated_at: string
}

interface TimelineEvent {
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

  constructor(options: GitHubSourceOptions) {
    this.client = options.client
    this.repository = options.repository
    this.logger = options.logger
    this.maxPages = options.maxPages ?? 10
  }

  async validate(): Promise<SourceValidation> {
    await this.client.raw(["auth", "status"])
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
    const allowed = new Set(input.enqueueUsers.map((value) => value.toLowerCase()))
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
        const timeline = await this.timeline(issue.number)
        const event = [...timeline]
          .reverse()
          .find(
            (item): item is TimelineEvent & { actor: { login: string }; created_at: string } =>
              item.event === "labeled" &&
              typeof item.label?.name === "string" &&
              input.triggerLabels.includes(item.label.name) &&
              typeof item.actor?.login === "string" &&
              typeof item.created_at === "string",
          )
        if (!event) {
          skipped.push({ number: issue.number, reason: "no ready-label history" })
          continue
        }
        if (!allowed.has(event.actor.login.toLowerCase())) {
          skipped.push({ number: issue.number, reason: `ready label was applied by unauthorized user ${event.actor.login}` })
          this.logger.warn("ignored unauthorized ready label", {
            issue: issue.number,
            actor: event.actor.login,
          })
          continue
        }
        issues.push({
          repository: this.repository,
          number: issue.number,
          title: issue.title,
          url: issue.html_url,
          updatedAt: issue.updated_at,
          labels: issue.labels.map((label) => (typeof label === "string" ? label : label.name)),
        })
      }
      if (batch.length < 100) break
    }
    return { issues, skipped }
  }

  async loadIssue(summary: IssueSummary, signal?: AbortSignal): Promise<IssueTask> {
    if (signal?.aborted) throw new Error("issue load cancelled")
    const issue = await this.client.api<GhIssue>(issuePath(this.repository, summary.number))
    const timeline = await this.timeline(summary.number)
    const labeled = [...timeline]
      .reverse()
      .find(
        (item): item is TimelineEvent & { actor: { login: string }; created_at: string } =>
          item.event === "labeled" &&
          typeof item.label?.name === "string" &&
          summary.labels.includes(item.label.name) &&
          typeof item.actor?.login === "string" &&
          typeof item.created_at === "string",
      )
    if (!labeled) throw new GitHubError(`issue #${summary.number} has no authorized ready-label history`, "forbidden")
    const comments = await this.comments(summary.number)
    const body = issue.body ?? ""
    const enqueuedAt = Date.parse(labeled.created_at)
    if (!Number.isFinite(enqueuedAt)) throw new GitHubError(`issue #${summary.number} has an invalid ready-label timestamp`, "unknown")
    return {
      repository: this.repository,
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
      body: body.slice(0, 32_000),
      bodyHash: bodyHash(body),
      labels: summary.labels,
      updatedAt: issue.updated_at,
      enqueuedBy: labeled.actor.login,
      enqueuedAt,
      comments: this.relevantComments(comments),
      linkedPullRequests: this.linkedPullRequestsFrom(timeline),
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
    const body = `${input.body.trim()}\n\n${input.marker}`
    let commentID = input.commentID
    if (commentID === undefined) {
      const comments = await this.comments(input.issueNumber)
      commentID = comments.find((comment) => (comment.body ?? "").includes(input.marker))?.id
    }
    if (commentID !== undefined) {
      const result = await this.client.api<{ id: number; html_url?: string }>(
        `${repositoryPath(input.repository)}/issues/comments/${commentID}`,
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
    const timeline = await this.timeline(issueNumber)
    const found = this.linkedPullRequestsFrom(timeline)
    return await Promise.all(
      found.map(async (pull) => {
        try {
          const detail = await this.client.api<{ head?: { sha?: string }; state?: string }>(
            `${repositoryPath(repository)}/pulls/${pull.number}`,
          )
          return {
            ...pull,
            state: detail.state === "closed" ? ("closed" as const) : pull.state,
            ...(typeof detail.head?.sha === "string" ? { headSHA: detail.head.sha } : {}),
          }
        } catch {
          return pull
        }
      }),
    )
  }

  private async timeline(issueNumber: number): Promise<TimelineEvent[]> {
    const events: TimelineEvent[] = []
    for (let page = 1; page <= 10; page++) {
      const batch = await this.client.api<TimelineEvent[]>(
        `${issuePath(this.repository, issueNumber)}/timeline?per_page=100&page=${page}`,
      )
      events.push(...batch)
      if (batch.length < 100) break
    }
    return events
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
    for (const event of timeline) {
      if (event.event !== "cross-referenced") continue
      const issue = event.source?.issue
      if (!issue?.pull_request || typeof issue.number !== "number" || typeof issue.html_url !== "string") continue
      found.set(issue.number, {
        number: issue.number,
        url: issue.html_url,
        state: issue.state === "closed" ? "closed" : "open",
      })
    }
    return [...found.values()]
  }
}

export function bodyHash(body: string): string {
  return stableHash(body, 64)
}
