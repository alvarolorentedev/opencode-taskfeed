import { z } from "zod"
import type { LoadedConfig } from "../../config/load.js"
import { Artifact, IntakeSchema, Sha, type Feedback, type Intake, type Job } from "../../core/job.js"
import { ActionError, type Delivery, type MergeResult, type Observation, type PublicationRecovery, type TaskSource } from "../../core/scheduler.js"
import { parseDependencyDeclaration } from "./dependencies.js"
import { parsePriority } from "./priority.js"
import { taskPrompt } from "./task-context.js"
import { stableHash } from "../../util/ids.js"
import { GitHubClient, GitHubError, repositoryPath } from "./client.js"
import type { GitHubSource } from "./source.js"
import type { GitHubPublisher } from "../../workspaces/publication.js"

const NumberId = z.number().int().positive()
const DateTime = z.iso.datetime()
const ListIssue = z.object({
  number: NumberId, title: z.string(), html_url: z.string().url(), updated_at: DateTime,
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])), pull_request: z.unknown().optional(),
})
const Issue = z.object({
  number: NumberId, title: z.string(), body: z.string().nullable(), url: z.string().url(),
  state: z.enum(["OPEN", "CLOSED"]), stateReason: z.string().nullable(),
  closedByPullRequestsReferences: z.object({ nodes: z.array(z.object({ state: z.string() })), pageInfo: z.object({ hasNextPage: z.boolean() }) }),
})
const Review = z.object({
  id: z.string().min(1), state: z.string(), body: z.string().max(100_000), submittedAt: DateTime.nullable(),
  lastEditedAt: DateTime.nullable(), commit: z.object({ oid: Sha }).nullable(), author: z.object({ login: z.string() }).nullable(),
})
const Pull = z.object({
  number: NumberId, state: z.enum(["OPEN", "CLOSED", "MERGED"]), url: z.string().url(), isDraft: z.boolean(),
  headRefName: z.string(), baseRefName: z.string(), headRefOid: Sha,
  headRepository: z.object({ nameWithOwner: z.string() }).nullable(), baseRepository: z.object({ nameWithOwner: z.string() }),
  mergeStateStatus: z.string(), reviewDecision: z.string().nullable(),
  mergeCommit: z.object({ oid: Sha }).nullable(),
  latestOpinionatedReviews: z.object({ nodes: z.array(Review), pageInfo: z.object({ hasNextPage: z.boolean() }) }),
})
type Pull = z.infer<typeof Pull>
const ReviewFields = "id state body submittedAt lastEditedAt commit{oid} author{login}"
const PullFields = `number state url isDraft headRefName baseRefName headRefOid headRepository{nameWithOwner}
  baseRepository{nameWithOwner} mergeStateStatus reviewDecision mergeCommit{oid}
  latestOpinionatedReviews(first:30,writersOnly:true){nodes{${ReviewFields}} pageInfo{hasNextPage}}`
const IssueFields = "number title body url state stateReason closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{state} pageInfo{hasNextPage}}"
const Comment = z.object({ id: NumberId, issue_url: z.string(), body: z.string(), created_at: DateTime, updated_at: DateTime,
  user: z.object({ login: z.string() }).nullable() })
const CommandAge = 7 * 86400_000

export function githubFailure(error: unknown): ActionError {
  if (error instanceof ActionError) return error
  if (error instanceof GitHubError) return new ActionError(error.message, error.retryable, error.retryAt)
  return new ActionError(error instanceof Error ? error.message : String(error))
}

export class GitHubRepository implements TaskSource, Delivery {
  private readonly base: string
  private readonly repository: string
  private repositoryID?: number
  private pulls = new Map<number, Pull>()
  private readonly ready = new Map<string, z.infer<typeof ListIssue>>()
  private commentSince = Date.now() - CommandAge
  private commentPage = 1
  private readyPage = 1

  constructor(private readonly state: LoadedConfig, private readonly client: GitHubClient,
    private readonly source: GitHubSource, private readonly publisher: (verify: () => Promise<boolean>) => GitHubPublisher) {
    this.repository = state.repository
    this.base = repositoryPath(state.repository)
  }

  private key(number: number) {
    if (!this.repositoryID) throw new ActionError("GitHub repository identity is unavailable")
    return `github:${this.repositoryID}#${number}`
  }

  private async identify() {
    this.repositoryID ??= z.object({ id: NumberId }).parse(await this.client.api(this.base)).id
  }

  async observe(jobs: readonly Job[], discover: boolean): Promise<Observation> {
    try {
      await this.identify()
      const active = jobs.filter((job) => job.phase !== "done" && job.issue.repository === this.repository)
      const tracked = new Map(jobs.filter((job) => job.issue.repository === this.repository).map((job) => [job.issue.number, job]))
      const ready = discover ? await this.discover(tracked) : []
      const issue = new Map<number, z.infer<typeof Issue>>()
      const missing = new Set<number>()
      const pulls = new Map<number, Pull>()
      const numbers = active.map((job) => job.issue.number)
      const pullNumbers = active.flatMap((job) => job.artifact ? [job.artifact.number] : [])
      for (let offset = 0; offset < Math.max(numbers.length, pullNumbers.length); offset += 20) {
        const batch = await this.query(numbers.slice(offset, offset + 20), pullNumbers.slice(offset, offset + 20))
        for (const [number, value] of batch.issues) issue.set(number, value)
        for (const number of batch.missingIssues) missing.add(number)
        for (const [number, value] of batch.pulls) pulls.set(number, value)
      }
      this.pulls = pulls
      const waiting = new Map<string, string>()
      const requirements = new Map(active.filter((job) => job.phase === "queued").map((job) =>
        [job.issue.number, parseDependencyDeclaration(issue.get(job.issue.number)?.body ?? "")]))
      const dependencies = [...new Set([...requirements.values()].flatMap((value) => [...value.declared]))]
        .filter((number) => {
          const job = tracked.get(number)
          return !issue.has(number) && !(job?.phase === "done" && (job.outcome === "merged" || job.outcome === "no_change"))
        })
      const dependencyPullNumbers = [...new Set(dependencies.flatMap((number) => {
        const job = tracked.get(number)
        return job?.artifact ? [job.artifact.number] : []
      }))].filter((number) => !pulls.has(number))
      for (let offset = 0; offset < Math.max(dependencies.length, dependencyPullNumbers.length); offset += 20) {
        const batch = await this.query(dependencies.slice(offset, offset + 20), dependencyPullNumbers.slice(offset, offset + 20))
        for (const [number, value] of batch.issues) issue.set(number, value)
        for (const [number, value] of batch.pulls) pulls.set(number, value)
      }
      this.pulls = pulls
      for (const [number, declaration] of requirements) {
        const pending = declaration.declared.filter((ref) => {
          if (ref === number) return true
          const job = tracked.get(ref)
          if (job?.phase === "done" && (job.outcome === "merged" || job.outcome === "no_change")) return false
          const item = issue.get(ref)
          if (!item || item.state !== "CLOSED" || item.stateReason && item.stateReason !== "COMPLETED") return true
          if (job?.artifact) return pulls.get(job.artifact.number)?.state !== "MERGED"
          const links = item.closedByPullRequestsReferences
          return links.pageInfo.hasNextPage || links.nodes.some((pr) => pr.state !== "MERGED")
        })
        if (declaration.errors.length || pending.length) waiting.set(this.key(number),
          [...declaration.errors, ...pending.map((n) => `Waiting for prerequisite #${n}`)].join(". "))
      }
      const states = new Map<string, "open" | "closed">(active.flatMap((job) => {
        const item = issue.get(job.issue.number)
        return item ? [[job.issue.key, item.state === "OPEN" ? "open" : "closed"]]
          : missing.has(job.issue.number) ? [[job.issue.key, "closed"]] : []
      }))
      const artifacts: Observation["pulls"] = new Map(active.flatMap((job) => {
        if (!job.artifact) return []
        const pr = pulls.get(job.artifact.number)
        const state = !pr || !this.matches(job, pr) ? { kind: "changed" as const, terminal: pr && pr.state !== "OPEN" }
          : pr.state === "MERGED" ? { kind: "merged" as const, ...(pr.mergeCommit ? { sha: pr.mergeCommit.oid } : {}) }
          : pr.state === "CLOSED" ? { kind: "closed" as const } : { kind: "open" as const }
        return [[job.id, state]]
      }))
      return { ready, issues: states, pulls: artifacts, waiting, controls: await this.controls(tracked) }
    } catch (error) { throw githubFailure(error) }
  }

  private async discover(tracked: ReadonlyMap<number, Job>): Promise<Intake[]> {
    const query = new URLSearchParams({ state: "open", labels: this.state.config.source.labels.join(","), per_page: "100",
      sort: "created", direction: "asc", page: String(this.readyPage) })
    const rows = z.array(ListIssue).parse(await this.client.api(`${this.base}/issues?${query}`))
    this.readyPage = rows.length === 100 ? this.readyPage + 1 : 1
    this.ready.clear()
    return rows.filter((item) => !item.pull_request && !tracked.has(item.number)).map((item) => this.discovered(item))
  }

  private discovered(item: z.infer<typeof ListIssue>): Intake {
    const key = this.key(item.number)
    this.ready.set(key, item)
    return {
      issue: { key, repository: this.repository, number: item.number, title: item.title, url: item.html_url },
      priority: ["high", "normal", "low"].indexOf(parsePriority(item.labels.map((label) => typeof label === "string" ? label : label.name)).priority),
      authorization: { id: "discovery", actor: "pending", at: 0 },
    }
  }

  async authorize(intake: Intake): Promise<Intake> {
    const row = this.ready.get(intake.issue.key)
    if (!row) throw new ActionError("Issue was not found in authorized discovery")
    const evidence = await this.source.authorizeAdmission({
      ...intake.issue, updatedAt: row.updated_at, labels: [],
    }, { triggerLabels: this.state.config.source.labels, enqueueUsers: this.state.enqueueUsers })
    const cutover = this.state.config.source.ready_after
    if (evidence.issueNumber !== intake.issue.number || evidence.issueURL !== intake.issue.url ||
        evidence.labels.some((label) => label.eventID === undefined || cutover && Date.parse(label.at) <= Date.parse(cutover))) {
      throw new ActionError("The ready event identity or cutover evidence failed verification")
    }
    const events = evidence.labels.map((label) => ({ id: String(label.eventID), name: label.name, actor: label.actor, at: Date.parse(label.at) }))
    return IntakeSchema.parse({ ...intake,
      authorization: { id: stableHash(JSON.stringify(events), 48), actor: evidence.actor, at: evidence.admittedAt, events },
    })
  }

  async consume(intake: Intake) {
    const current = await this.authorize(intake)
    if (current.authorization.id === intake.authorization.id) {
      await this.source.consume(intake.issue.number, intake.authorization.events?.map((event) => event.name) ?? [])
    }
  }

  async requirements(job: Job): Promise<string> {
    if (job.issue.repository !== this.repository) throw new ActionError("Issue repository changed")
    try {
      const context = await this.source.loadContext({ ...job.issue, updatedAt: "", labels: [] })
      const feedback = job.feedback && await this.reviewText(job.feedback)
      return taskPrompt({ ...context, enqueuedBy: job.authorization.actor, enqueuedAt: job.authorization.at }, { feedback })
    } catch (error) { throw githubFailure(error) }
  }

  private async reviewText(feedback: Feedback): Promise<string> {
    const result = await this.client.api("graphql", { method: "POST", body: { query:
      "query($id:ID!){node(id:$id){... on PullRequestReview{comments(first:20){nodes{body path}}}}}",
      variables: { id: feedback.id },
    } })
    const parsed = z.object({ data: z.object({ node: z.object({
      comments: z.object({ nodes: z.array(z.object({ body: z.string(), path: z.string() })) }),
    }).nullable() }) }).parse(result)
    const comments = parsed.data.node?.comments.nodes ?? []
    return [feedback.text, ...comments.map(({ path, body }) => `${path}: ${body}`)].join("\n").slice(0, 8000)
  }

  private async controls(tracked: ReadonlyMap<number, Job>): Promise<Observation["controls"]> {
    if (!tracked.size) return []
    const params = new URLSearchParams({ since: new Date(this.commentSince).toISOString(),
      per_page: "100", sort: "updated", direction: "asc", page: String(this.commentPage) })
    const rows = z.array(Comment).parse(await this.client.api(`${this.base}/issues/comments?${params}`))
    const result: Observation["controls"][number][] = []
    for (const row of rows) {
      const command = /^\/taskfeed (cancel|retry)$/u.exec(row.body.trim())?.[1] as "cancel" | "retry" | undefined
      const number = Number(row.issue_url.split("/").at(-1))
      const job = tracked.get(number)
      const receipt = `comment:${row.id}`
      if (!command || !job || row.issue_url.toLowerCase() !== `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase() ||
          job.controls.includes(receipt) || Date.parse(row.created_at) < Math.max(job.created - 1000, Date.now() - CommandAge) ||
          row.created_at !== row.updated_at || !row.user || !this.state.enqueueUsers.includes(row.user.login.toLowerCase())) continue
      const live = await this.client.api(`${this.base}/issues/comments/${row.id}`).then((value) => Comment.parse(value)).catch((error) => {
        if (error instanceof GitHubError && error.code === "not_found") return undefined
        throw error
      })
      if (!live) continue
      if (live.id === row.id && live.issue_url === row.issue_url && live.body === row.body &&
          live.created_at === row.created_at && live.updated_at === row.created_at && live.user?.login === row.user.login) {
        result.push({ jobID: job.id, action: command, id: receipt })
      }
    }
    if (rows.length === 100) this.commentPage++
    else {
      this.commentPage = 1
      if (rows.length) this.commentSince = Math.max(this.commentSince, Date.parse(rows.at(-1)!.updated_at) - 1000)
    }
    return result
  }

  private async query(issues: readonly number[], prs: readonly number[]) {
    const aliases = [...issues.map((number) => `i${number}:issue(number:${NumberId.parse(number)}){${IssueFields}}`),
      ...prs.map((number) => `p${number}:pullRequest(number:${NumberId.parse(number)}){${PullFields}}`)]
    const [owner, repo] = this.repository.split("/")
    const envelope = z.object({
      data: z.object({ repository: z.record(z.string(), z.unknown()) }),
      errors: z.array(z.object({ type: z.string().optional(), path: z.array(z.union([z.string(), z.number()])).optional() })).optional(),
    })
      .parse(await this.client.api("graphql", { method: "POST", body: { query:
        `query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){${aliases.join(" ")}}}`,
        variables: { owner, repo } } }))
    const result = envelope.data.repository
    const absent = new Set([...issues.map((n) => `i${n}`), ...prs.map((n) => `p${n}`)])
    const missingIssues: number[] = []
    for (const error of envelope.errors ?? []) {
      const field = error.path?.[1]
      if (error.type !== "NOT_FOUND" || error.path?.length !== 2 || typeof field !== "string" ||
          !absent.has(field) || result[field] !== null) throw new ActionError("GitHub repository observation was incomplete", true)
      if (field.startsWith("i")) missingIssues.push(Number(field.slice(1)))
    }
    return {
      missingIssues,
      issues: new Map(issues.filter((n) => result[`i${n}`] != null).map((n) => [n, Issue.parse(result[`i${n}`])])),
      pulls: new Map(prs.filter((n) => result[`p${n}`] != null).map((n) => [n, Pull.parse(result[`p${n}`])])),
    }
  }

  private matches(job: Job, pull: Pull): boolean {
    const art = job.artifact!
    return this.samePull(job, pull) && pull.headRefOid === art.sha
  }

  private samePull(job: Job, pull: Pull): boolean {
    const art = job.artifact!
    return pull.number === art.number && pull.url === art.url && pull.headRefName === art.branch &&
      pull.baseRefName === art.base &&
      pull.headRepository?.nameWithOwner.toLowerCase() === this.repository.toLowerCase() &&
      pull.baseRepository.nameWithOwner.toLowerCase() === this.repository.toLowerCase()
  }

  private reviews(job: Job, pull: Pull | undefined, state: "APPROVED" | "CHANGES_REQUESTED") {
    if (!pull || !job.artifact || !this.matches(job, pull) || pull.isDraft || pull.state !== "OPEN" ||
        pull.latestOpinionatedReviews.pageInfo.hasNextPage) return []
    const reviewers = this.state.config.delivery.reviewers.map((login) => login.toLowerCase())
    return pull.latestOpinionatedReviews.nodes.filter((review) => review.state === state &&
      review.submittedAt && !review.lastEditedAt && review.author && reviewers.includes(review.author.login.toLowerCase()) &&
      review.commit?.oid === job.artifact!.sha &&
      (state === "CHANGES_REQUESTED" || job.reviewers.some((login) => login.toLowerCase() === review.author!.login.toLowerCase())))
  }

  async feedback(job: Job): Promise<Feedback | undefined> {
    return this.changes(job, this.pulls.get(job.artifact!.number)).find((item) => !job.reviews.includes(item.id))
  }

  async authorizeFeedback(job: Job): Promise<boolean> {
    try {
      const pull = (await this.query([], [job.artifact!.number])).pulls.get(job.artifact!.number)
      return this.changes(job, pull).some((item) => item.id === job.feedback?.id && item.text === job.feedback?.text)
    } catch (error) { throw githubFailure(error) }
  }

  private changes(job: Job, pull: Pull | undefined): Feedback[] {
    return this.reviews(job, pull, "CHANGES_REQUESTED").map((review) => ({
      id: review.id, sha: job.artifact!.sha, actor: review.author!.login, at: Date.parse(review.submittedAt!),
      text: review.body.trim().slice(0, 8000) || "Address the changes requested in the linked GitHub pull request review.",
    }))
  }

  async candidate(number: number): Promise<Intake> {
    await this.identify()
    const row = ListIssue.parse(await this.client.api(`${this.base}/issues/${NumberId.parse(number)}`))
    if (row.pull_request || row.number !== number) throw new ActionError("The number does not identify a GitHub issue")
    return this.discovered(row)
  }

  async recoverPublication(job: Job): Promise<PublicationRecovery> {
    if (!job.workspace?.baseBranch || !job.candidate || job.issue.repository !== this.repository) return { kind: "absent" }
    const input = {
      jobID: job.id, repository: this.repository, branch: job.workspace.branch, baseBranch: job.workspace.baseBranch,
      headSHA: job.candidate, existingPullRequest: job.artifact && { number: job.artifact.number, url: job.artifact.url, headSHA: job.artifact.sha },
    }
    try {
      const recovery = await this.publisher(async () => false).recover(input)
      return recovery.kind === "published"
        ? { kind: "published", artifact: Artifact.parse({ number: recovery.number, url: recovery.url,
          sha: job.candidate, branch: input.branch, base: input.baseBranch }) }
        : recovery
    } catch { return { kind: "unknown" } }
  }

  async publish(job: Job, verify: () => Promise<void>): Promise<Artifact> {
    const workspace = job.workspace!
    if (job.issue.repository !== this.repository || !workspace.baseBranch) throw new ActionError("Publication identity changed")
    const guard = async () => {
      const live = await this.source.getIssueState({ repository: job.issue.repository, issueNumber: job.issue.number, issueURL: job.issue.url })
      if (live.state !== "open") throw new ActionError("The issue is no longer open")
      await verify()
      return true
    }
    const result = await this.publisher(guard).publish({
      jobID: job.id, repository: this.repository, issueNumber: job.issue.number, title: job.issue.title, issueURL: job.issue.url,
      branch: workspace.branch, baseSHA: workspace.baseSHA, baseBranch: workspace.baseBranch, headSHA: job.candidate!,
      workspace, summary: job.summary ?? "",
      existingPullRequest: job.artifact && { number: job.artifact.number, url: job.artifact.url, headSHA: job.artifact.sha },
      refreshOnly: job.candidate === job.artifact?.sha ? true : undefined,
    })
    if (result.status !== "published") throw new ActionError(result.error ?? "Publication could not be confirmed", result.retryable, result.retryAt)
    return Artifact.parse({ number: result.pullRequestNumber, url: result.pullRequestURL, sha: result.headSHA,
      branch: workspace.branch, base: workspace.baseBranch })
  }

  async merge(job: Job, verify: () => Promise<void>): Promise<MergeResult> {
    try {
      const { number, base, sha } = job.artifact!
      const snapshot = this.pulls.get(number)
      if (!snapshot || snapshot.reviewDecision !== "APPROVED" || snapshot.mergeStateStatus !== "CLEAN" ||
          !this.reviews(job, snapshot, "APPROVED").length) return false
      const Rule = z.object({ type: z.string(), ruleset_id: NumberId.optional(), parameters: z.object({
        required_approving_review_count: z.number().optional(), dismiss_stale_reviews_on_push: z.boolean().optional(),
      }).optional() })
      const rules = z.array(Rule).parse(await this.client.api(`${this.base}/rules/branches/${encodeURIComponent(base)}`))
      if (rules.some((rule) => rule.type === "merge_queue")) return false
      if (!rules.some((rule) => rule.type === "pull_request" && (rule.parameters?.required_approving_review_count ?? 0) > 0 &&
          rule.parameters?.dismiss_stale_reviews_on_push)) return false
      const ids = [...new Set(rules.map((rule) => rule.ruleset_id))]
      if (ids.includes(undefined)) return false
      for (const id of ids) {
        const info = z.object({ bypass_actors: z.array(z.unknown()).optional(), enforcement: z.string() })
          .parse(await this.client.api(`${this.base}/rulesets/${id}`))
        if (info.enforcement !== "active" || info.bypass_actors?.length !== 0) return false
      }
      const latest = await this.query([job.issue.number], [number])
      const pull = latest.pulls.get(number)
      if (pull && this.matches(job, pull) && pull.state === "MERGED" && pull.mergeCommit) {
        return { sha: pull.mergeCommit.oid }
      }
      if (latest.issues.get(job.issue.number)?.state !== "OPEN" || !pull || pull.mergeStateStatus !== "CLEAN" || pull.reviewDecision !== "APPROVED" ||
          !this.reviews(job, pull, "APPROVED").length) return false
      await verify()
      let response: unknown
      try {
        response = await this.client.api(`${this.base}/pulls/${number}/merge`, { method: "PUT", body: { sha } })
      } catch (error) {
        if (error instanceof GitHubError && !error.retryable) return false
        throw error
      }
      const merged = z.object({ merged: z.boolean(), sha: Sha.optional() }).parse(response)
      if (!merged.merged) return false
      return merged.sha ? { sha: merged.sha } : { kind: "unknown" }
    } catch (error) { throw githubFailure(error) }
  }
}
