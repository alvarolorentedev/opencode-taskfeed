import { z } from "zod"
import type { Logger } from "../../util/logger.js"
import { stableHash } from "../../util/ids.js"
import type { AdmissionAuthorization, IssueContext, IssueState, IssueSummary } from "../../core/types.js"
import { GitHubClient, GitHubError, issuePath } from "./client.js"

const Issue = z.object({
  number: z.number().int().positive(), title: z.string(), html_url: z.string().url(),
  body: z.string().nullable().optional(), state: z.enum(["open", "closed"]), updated_at: z.iso.datetime(),
  labels: z.array(z.union([z.object({ name: z.string() }), z.string()])), pull_request: z.unknown().optional(),
})
const Event = z.object({
  id: z.union([z.number(), z.string()]).optional(), event: z.string(),
  actor: z.object({ login: z.string().optional() }).nullish(),
  label: z.object({ name: z.string().optional() }).optional(), created_at: z.string().optional(),
})
const Comment = z.object({
  id: z.number().int().positive(), user: z.object({ login: z.string() }).nullish(),
  body: z.string().nullish(), created_at: z.iso.datetime(), updated_at: z.iso.datetime(),
})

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
  timeline: readonly z.infer<typeof Event>[]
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


export class GitHubSource {
  private readonly client: GitHubClient
  private readonly repository: string

  constructor(options: { client: GitHubClient; repository: string; logger?: Logger }) {
    this.client = options.client
    this.repository = options.repository
  }

  private async issue(repository: string, number: number, url: string) {
    if (repository.toLowerCase() !== this.repository.toLowerCase()) throw new Error("Issue belongs to a different repository")
    const issue = Issue.parse(await this.client.api(issuePath(this.repository, number)))
    const expected = `https://github.com/${this.repository}/issues/${number}`.toLowerCase()
    if (issue.pull_request || issue.number !== number || issue.html_url !== url || url.toLowerCase() !== expected) {
      throw new Error("GitHub issue identity does not match the authorized source")
    }
    return { ...issue, labels: issue.labels.map((label) => typeof label === "string" ? label : label.name) }
  }

  async authorizeAdmission(summary: IssueSummary, policy: {
    triggerLabels: readonly string[]; enqueueUsers: readonly string[]
  }): Promise<AdmissionAuthorization> {
    const issue = await this.issue(summary.repository, summary.number, summary.url)
    if (issue.state !== "open") throw new GitHubError("The issue is closed", "forbidden")
    const timeline = z.array(Event).parse(await this.client.apiPages(`${issuePath(this.repository, summary.number)}/timeline`, 10))
    const result = authorizeReady({ ...policy, timeline, currentLabels: issue.labels })
    if (!result.ok || !result.actor || !result.at || !result.labels) {
      throw new GitHubError(`Issue #${issue.number} is not authorized: ${result.reason}`, "forbidden")
    }
    return { repository: this.repository, issueNumber: issue.number, issueURL: issue.html_url, actor: result.actor,
      admittedAt: Date.parse(result.at), labels: [...result.labels] }
  }

  async loadContext(summary: IssueSummary): Promise<IssueContext> {
    const issue = await this.issue(summary.repository, summary.number, summary.url)
    if (issue.state !== "open") throw new GitHubError("The issue closed before execution", "forbidden")
    const comments = z.array(Comment).parse(await this.client.api(
      `${issuePath(this.repository, summary.number)}/comments?per_page=20&sort=created&direction=desc`))
    const body = issue.body ?? ""
    return {
      repository: this.repository, number: issue.number, title: issue.title, url: issue.html_url,
      body: body.slice(0, 32000), bodyHash: bodyHash(body), labels: issue.labels, updatedAt: issue.updated_at,
      linkedPullRequests: [], comments: comments.slice(0, 20).reverse().map((comment) => ({
        id: comment.id, author: comment.user?.login ?? "unknown", body: (comment.body ?? "").slice(0, 2000),
        createdAt: comment.created_at, updatedAt: comment.updated_at,
      })),
    }
  }

  async getIssueState(task: { repository: string; issueNumber: number; issueURL: string }): Promise<IssueState> {
    try {
      const issue = await this.issue(task.repository, task.issueNumber, task.issueURL)
      return { state: issue.state, labels: issue.labels }
    } catch (error) {
      if (error instanceof GitHubError && error.code === "not_found") return { state: "missing", labels: [] }
      throw error
    }
  }

  async consume(number: number, labels: readonly string[]) {
    for (const label of labels) {
      await this.client.api(`${issuePath(this.repository, number)}/labels/${encodeURIComponent(label)}`, { method: "DELETE" })
    }
  }

  async remoteStatus() {
    const diagnostics = await this.client.diagnostics()
    const retryAt = Math.max(0, ...Object.values(diagnostics.resources).map((resource) => resource.cooldownUntil ?? 0))
    const activeRetryAt = retryAt > Date.now() ? retryAt : undefined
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

}

export function bodyHash(body: string): string {
  return stableHash(body, 64)
}
