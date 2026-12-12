import { z } from "zod"
import type { LoadedConfig } from "../../config/load.js"
import { Artifact, CompletionReceipt, IntakeSchema, Sha, type CompletionReceipt as CompletionReceiptValue, type Feedback, type Intake, type Job } from "../../core/job.js"
import { ActionError, type Delivery, type MergeResult, type Observation, type TaskSource } from "../../core/scheduler.js"
import { parseDependencyDeclaration } from "./dependencies.js"
import { parsePriority } from "./priority.js"
import { taskPrompt } from "./task-context.js"
import { stableHash } from "../../util/ids.js"
import { GitHubClient, GitHubError, repositoryPath } from "./client.js"
import { CommandFailure } from "../../util/process.js"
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
  commit: z.object({ oid: Sha }).nullable(), author: z.object({ login: z.string() }).nullable(),
})
type Review = z.infer<typeof Review>
const Pull = z.object({
  number: NumberId, state: z.enum(["OPEN", "CLOSED", "MERGED"]), url: z.string().url(),
  headRefName: z.string(), baseRefName: z.string(), headRefOid: Sha,
  headRepository: z.object({ nameWithOwner: z.string() }).nullable(), baseRepository: z.object({ nameWithOwner: z.string() }),
  mergeCommit: z.object({ oid: Sha }).nullable(),
})
type Pull = z.infer<typeof Pull>
const PullFields = `number state url headRefName baseRefName headRefOid headRepository{nameWithOwner}
  baseRepository{nameWithOwner} mergeCommit{oid}`
const IssueFields = "number title body url state stateReason closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{state} pageInfo{hasNextPage}}"
const Comment = z.object({ id: NumberId, issue_url: z.string(), body: z.string(), created_at: DateTime, updated_at: DateTime,
  user: z.object({ login: z.string() }).nullable() })
type Comment = z.infer<typeof Comment>
const PullMergeObservation = z.object({ number: NumberId, html_url: z.string().url(), state: z.string(),
  head: z.object({ sha: Sha, ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }), mergeable: z.boolean().nullable() })
const CommandAge = 7 * 86400_000
const PRCommand = /^\/taskfeed (rework|complete|retry|cancel)\b/u

type ParsedPRCommand =
  | { action: "rework"; sha: string; text: string }
  | { action: "complete"; sha: string }
  | { action: "retry" | "cancel" }

function parsePRCommand(body: string): { action?: ParsedPRCommand["action"]; command?: ParsedPRCommand; error?: string } {
  const first = body.split(/\r?\n/u, 1)[0] ?? ""
  const action = PRCommand.exec(first)?.[1] as ParsedPRCommand["action"] | undefined
  if (!action) return {}
  if (first !== `/taskfeed ${action}`) return { action, error: `Use /taskfeed ${action} as the exact first line of the comment.` }
  if (action === "retry" || action === "cancel") {
    return body === `/taskfeed ${action}` ? { action, command: { action } } : { action, error: `Use /taskfeed ${action} as the entire comment.` }
  }
  const lines = body.split(/\r?\n/u)
  const shaLine = /^Reviewed commit: `([0-9a-f]{40})`$/u.exec(lines[2] ?? "")
  if (lines[1] !== "" || !shaLine || (action === "rework" && lines[3] !== "") || (action === "complete" && lines.length > 3 && lines[3] !== "")) {
    return { action, error: "Add a blank line followed by Reviewed commit: `FULL_COMMIT_SHA`. Post the command again with the full reviewed commit SHA." }
  }
  if (action === "complete") {
    if (lines.slice(4).some((line) => line.trim())) return { action, error: "A completion command contains only the reviewed commit header; post a new command without extra text." }
    return { action, command: { action, sha: shaLine[1]! } }
  }
  const text = lines.slice(4).join("\n").trim()
  if (!text) return { action, error: "Add nonempty rework instructions below the reviewed commit header." }
  if (text.length > 8000) return { action, error: "Rework instructions exceed the 8,000 character limit; shorten them and post a new command." }
  return { action, command: { action, sha: shaLine[1]!, text } }
}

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
  private readonly prComments = new Map<number, Comment>()
  private readonly prFeedback = new Map<string, Feedback[]>()
  private readonly prCompletions = new Map<string, CompletionReceiptValue[]>()
  private prRejections: { jobID: string; id: string; message: string }[] = []
  private commentSince = Date.now() - CommandAge
  private commentPage = 1
  private readyPage = 1

  constructor(private readonly state: LoadedConfig, private readonly client: GitHubClient,
    private readonly source: GitHubSource, private readonly publisher: () => GitHubPublisher) {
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
        const state = !pr || !this.samePull(job, pr) ? { kind: "changed" as const, terminal: pr && pr.state !== "OPEN" }
          : pr.state === "MERGED" ? { kind: "merged" as const, ...(pr.mergeCommit ? { sha: pr.mergeCommit.oid } : {}) }
          : pr.state === "CLOSED" ? { kind: "closed" as const } : { kind: "open" as const, sha: pr.headRefOid }
        return [[job.id, state]]
      }))
      const controls = await this.controls(tracked)
      this.collectPRCommands(active)
      return { ready, issues: states, pulls: artifacts, waiting, controls, rejections: this.prRejections }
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
      const feedback = job.feedback && (job.feedback.source === "comment" ? job.feedback.text : await this.reviewText(job.feedback))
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
    this.prRejections = []
    for (const [id, comment] of this.prComments) {
      if (Date.parse(comment.created_at) < Date.now() - CommandAge) this.prComments.delete(id)
    }
    if (!tracked.size) return []
    const params = new URLSearchParams({ since: new Date(this.commentSince).toISOString(),
      per_page: "100", sort: "updated", direction: "asc", page: String(this.commentPage) })
    const rows = z.array(Comment).parse(await this.client.api(`${this.base}/issues/comments?${params}`))
    const result: Observation["controls"][number][] = []
    const prs = new Map<number, Job>([...tracked.values()].flatMap((job) => job.artifact ? [[job.artifact.number, job] as const] : []))
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    const enqueueUsers = new Set(this.state.enqueueUsers.map((login) => login.toLowerCase()))
    for (const row of rows) {
      const first = row.body.split(/\r?\n/u, 1)[0] ?? ""
      const action = PRCommand.exec(first)?.[1] as ParsedPRCommand["action"] | undefined
      const issueCommand = /^\/taskfeed (cancel|retry)$/u.exec(row.body.trim())?.[1] as "cancel" | "retry" | undefined
      const number = Number(row.issue_url.split("/").at(-1))
      const issueJob = tracked.get(number)
      const prJob = prs.get(number)
      const isPR = Boolean(prJob && row.issue_url.toLowerCase() === `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase())
      const isIssue = Boolean(issueJob && row.issue_url.toLowerCase() === `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase())
      const job = isPR ? prJob : isIssue ? issueJob : undefined
      const receipt = `comment:${row.id}`
      const prReceipt = `pr-comment:${row.id}`
      const parsedRow = action === "retry" || action === "cancel" ? parsePRCommand(row.body) : {}
      const legacyControl = Boolean(issueCommand && isIssue && !issueJob!.controls.includes(receipt) && row.user && enqueueUsers.has(row.user.login.toLowerCase()))
      const prControlIntent = Boolean(action && isPR && (action === "retry" || action === "cancel") &&
        !job?.controls.includes(receipt) && row.user && reviewers.has(row.user.login.toLowerCase()))
      const prDecision = Boolean(action && isPR && (action === "rework" || action === "complete") && row.user && reviewers.has(row.user.login.toLowerCase()))
      if ((!legacyControl && !prControlIntent && !prDecision) || !job ||
          Date.parse(row.created_at) < Math.max(job.created - 1000, Date.now() - CommandAge)) continue
      if (prDecision) {
        if (row.created_at !== row.updated_at) {
          this.reject(job, prReceipt, "This command comment was edited. Post a new command comment; edited commands are never executed.")
          this.prComments.delete(row.id)
        } else this.prComments.set(row.id, row)
        continue
      }
      const live = await this.client.api(`${this.base}/issues/comments/${row.id}`).then((value) => Comment.parse(value)).catch((error) => {
        if (error instanceof GitHubError && error.code === "not_found") return undefined
        throw error
      })
      if (!live) { this.prComments.delete(row.id); continue }
      const unchanged = live.id === row.id && live.issue_url.toLowerCase() === row.issue_url.toLowerCase() &&
        live.body === row.body && live.created_at === row.created_at && live.updated_at === row.updated_at &&
        live.user?.login.toLowerCase() === row.user?.login.toLowerCase()
      if (legacyControl && unchanged && row.created_at === row.updated_at) {
        result.push({ jobID: job.id, action: issueCommand!, id: receipt })
      } else if (prControlIntent) {
        if (!unchanged || row.created_at !== row.updated_at) {
          this.reject(job, prReceipt, "This command comment was edited. Post a new command comment; edited commands are never executed.")
          this.prComments.delete(row.id)
          continue
        }
        if (parsedRow.error || !parsedRow.command) {
          this.reject(job, prReceipt, parsedRow.error ?? `Use /taskfeed ${action} as the entire comment.`)
          continue
        }
        if (!job.controls.includes(receipt)) result.push({ jobID: job.id, action: action as "retry" | "cancel", id: receipt })
      }
    }
    if (rows.length === 100) this.commentPage++
    else {
      this.commentPage = 1
      if (rows.length) this.commentSince = Math.max(this.commentSince, Date.parse(rows.at(-1)!.updated_at) - 1000)
    }
    return result
  }

  private reject(job: Job, id: string, message: string) {
    if (!this.prRejections.some((item) => item.jobID === job.id && item.id === id && item.message === message)) {
      this.prRejections.push({ jobID: job.id, id, message })
    }
  }

  private collectPRCommands(jobs: readonly Job[]) {
    this.prFeedback.clear()
    this.prCompletions.clear()
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    const byNumber = new Map(jobs.flatMap((job) => job.artifact ? [[job.artifact.number, job] as const] : []))
    for (const comment of this.prComments.values()) {
      const number = Number(comment.issue_url.split("/").at(-1))
      const job = byNumber.get(number)
      if (!job) continue
      const id = `pr-comment:${comment.id}`
      if (job.reviews.includes(id) || job.completionReceipts?.some((receipt) => receipt.id === id)) continue
      if (!job.artifact || !comment.user || !reviewers.has(comment.user.login.toLowerCase()) ||
          comment.issue_url.toLowerCase() !== `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase()) continue
      const parsed = parsePRCommand(comment.body)
      if (parsed.error) {
        this.reject(job, id, parsed.error)
        continue
      }
      const command = parsed.command
      if (!command || (command.action !== "rework" && command.action !== "complete")) continue
      const pull = this.pulls.get(job.artifact.number)
      if (!pull || !this.samePull(job, pull) || pull.state !== "OPEN") continue
      if (command.sha !== job.artifact.sha || command.sha !== pull.headRefOid) {
        this.reject(job, id, `This command reviews ${command.sha}, but the associated open PR is currently at ${pull.headRefOid}. Review the current commit and post a new command.`)
        continue
      }
      if (command.action === "rework") {
        const value: Feedback = { id, source: "comment", sha: command.sha, text: command.text,
          actor: comment.user.login, at: Date.parse(comment.created_at) }
        this.prFeedback.set(job.id, [...(this.prFeedback.get(job.id) ?? []), value])
      } else {
        if (comment.created_at && job.completionAfter !== undefined && Date.parse(comment.created_at) <= job.completionAfter) {
          this.reject(job, id, "This completion command was posted while rework was underway or before the latest reviewed revision returned to Review. Post a fresh `/taskfeed complete` command now.")
          continue
        }
        const value = CompletionReceipt.parse({ id, sha: command.sha, actor: comment.user.login, at: Date.parse(comment.created_at) })
        this.prCompletions.set(job.id, [...(this.prCompletions.get(job.id) ?? []), value])
      }
    }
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

  private async reviewRecords(number: number): Promise<Review[]> {
    const [owner, repo] = this.repository.split("/")
    const reviews: Review[] = []
    let after: string | null = null
    for (;;) {
      const result = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({
        latestOpinionatedReviews: z.object({ nodes: z.array(Review), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }),
      }).nullable() }) }) }).parse(await this.client.api("graphql", { method: "POST", body: {
        query: `query($owner:String!,$repo:String!,$number:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){latestOpinionatedReviews(first:100,after:$after,writersOnly:false){nodes{id state body submittedAt commit{oid} author{login}} pageInfo{hasNextPage endCursor}}}}}`,
        variables: { owner, repo, number, after },
      } }))
      const page = result.data.repository.pullRequest?.latestOpinionatedReviews
      if (!page) return []
      reviews.push(...page.nodes)
      if (!page.pageInfo.hasNextPage) return reviews
      if (!page.pageInfo.endCursor || page.pageInfo.endCursor === after) throw new ActionError("GitHub review history pagination did not advance", true)
      after = page.pageInfo.endCursor
    }
  }

  async feedback(job: Job): Promise<Feedback | undefined> {
    if (!job.artifact) return undefined
    const pull = this.pulls.get(job.artifact.number)
    if (!pull || !this.matches(job, pull) || pull.state !== "OPEN") return undefined
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    try {
      const review = this.changes(job, pull, await this.reviewRecords(job.artifact.number))
        .find((item) => reviewers.has(item.actor.toLowerCase()) && !job.reviews.includes(item.id))
      return review ?? this.prFeedback.get(job.id)?.[0]
    }
    catch (error) { throw githubFailure(error) }
  }

  async authorizeFeedback(job: Job): Promise<boolean> {
    if (!job.artifact || !job.feedback) return false
    if (job.feedback.source === "comment") return this.authorizePRComment(job, job.feedback.id, "rework", job.feedback)
    try {
      const pull = (await this.query([], [job.artifact!.number])).pulls.get(job.artifact!.number)
      const current = this.changes(job, pull, await this.reviewRecords(job.artifact.number))
        .find((item) => item.id === job.feedback!.id)
      const reviewers = this.state.config.delivery.reviewers.map((login) => login.toLowerCase())
      return Boolean(current && current.actor.toLowerCase() === job.feedback.actor.toLowerCase() &&
        current.sha === job.feedback.sha && current.text === job.feedback.text &&
        reviewers.includes(current.actor.toLowerCase()))
    } catch (error) { throw githubFailure(error) }
  }

  async completion(job: Job): Promise<CompletionReceiptValue | undefined> {
    return this.prCompletions.get(job.id)?.find((item) => !job.completionReceipts?.some((receipt) => receipt.id === item.id))
  }

  async authorizeCompletion(job: Job, receipt: CompletionReceiptValue): Promise<boolean> {
    return this.authorizePRComment(job, receipt.id, "complete", receipt)
  }

  private async authorizePRComment(job: Job, id: string, action: "rework" | "complete", expected: Feedback | CompletionReceiptValue): Promise<boolean> {
    if (!job.artifact || !id.startsWith("pr-comment:")) return false
    const commentID = Number(id.slice("pr-comment:".length))
    if (!Number.isSafeInteger(commentID) || commentID <= 0) return false
    try {
      const comment = await this.client.api(`${this.base}/issues/comments/${commentID}`).then((value) => Comment.parse(value)).catch((error) => {
        if (error instanceof GitHubError && error.code === "not_found") return undefined
        throw error
      })
      if (!comment || !comment.user || comment.id !== commentID ||
          comment.issue_url.toLowerCase() !== `https://api.github.com/repos/${this.repository}/issues/${job.artifact.number}`.toLowerCase() ||
          comment.created_at !== comment.updated_at || Date.parse(comment.created_at) !== expected.at) return false
      const reviewers = this.state.config.delivery.reviewers.map((login) => login.toLowerCase())
      if (!reviewers.includes(comment.user.login.toLowerCase()) || comment.user.login.toLowerCase() !== expected.actor.toLowerCase()) return false
      const parsed = parsePRCommand(comment.body).command
      if (!parsed || parsed.action !== action || parsed.sha !== expected.sha ||
          (action === "rework" && parsed.action === "rework" && parsed.text !== (expected as Feedback).text)) return false
      if (action === "complete" && job.completionAfter !== undefined && Date.parse(comment.created_at) <= job.completionAfter) return false
      const pull = (await this.query([], [job.artifact.number])).pulls.get(job.artifact.number)
      return Boolean(pull && this.samePull(job, pull) && pull.state === "OPEN" &&
        pull.headRefOid === job.artifact.sha && pull.headRefOid === expected.sha)
    } catch (error) { throw githubFailure(error) }
  }

  async merge(job: Job, receipt: CompletionReceiptValue, verify: () => Promise<void>): Promise<MergeResult> {
    if (!job.artifact) return { kind: "rejected", message: "The job has no associated pull request" }
    try {
      try { await verify() }
      catch (error) {
        return error instanceof ActionError && error.retryable
          ? { kind: "deferred", message: error.message, retryAt: error.retryAt }
          : { kind: "rejected", stale: true, message: error instanceof Error ? error.message : String(error) }
      }
      const result = await this.client.api<{ merged?: boolean; sha?: string; message?: string }>(
        `${this.base}/pulls/${job.artifact.number}/merge`,
        { method: "PUT", body: { sha: receipt.sha, merge_method: "merge" } },
      )
      if (result.merged === true) return { kind: "merged", ...(result.sha && Sha.safeParse(result.sha).success ? { sha: result.sha } : {}) }
      return { kind: "rejected", message: result.message ?? "GitHub did not accept the merge request" }
    } catch (error) {
      if (error instanceof GitHubError) {
        if (error.code === "rate_limit") return { kind: "deferred", message: error.message, retryAt: error.retryAt }
        if (error.status === 409) return { kind: "rejected", stale: true, message: "GitHub rejected the merge because the pull request head changed. Review the current commit and post a fresh `/taskfeed complete` command." }
        if (error.status === 405 && job.artifact) {
          try {
            const pull = PullMergeObservation.parse(await this.client.api(`${this.base}/pulls/${job.artifact.number}`))
            if (pull.number === job.artifact.number && pull.html_url === job.artifact.url && pull.state === "open" &&
                pull.head.sha === receipt.sha && pull.head.ref === job.artifact.branch && pull.base.ref === job.artifact.base &&
                pull.head.repo?.full_name.toLowerCase() === this.repository.toLowerCase() &&
                pull.base.repo?.full_name.toLowerCase() === this.repository.toLowerCase() && pull.mergeable === false) {
              return { kind: "conflict", message: "GitHub confirmed that this pull request conflicts with its target branch." }
            }
          } catch (observationError) {
            return { kind: "rejected", message: `${error.message}. GitHub's PR observation could not confirm a merge conflict: ${observationError instanceof Error ? observationError.message : String(observationError)}` }
          }
          return { kind: "rejected", message: `${error.message}. GitHub did not confirm a merge conflict; Taskfeed will not start conflict resolution.` }
        }
        if (error.retryable || error.status === undefined) return { kind: "uncertain", message: error.message, ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }) }
        return { kind: "rejected", message: error.message }
      }
      return { kind: "uncertain", message: error instanceof Error ? error.message : String(error) }
    }
  }

  private changes(job: Job, pull: Pull | undefined, reviews: readonly Review[]): Feedback[] {
    if (!pull || !job.artifact || !this.matches(job, pull) || pull.state !== "OPEN") return []
    return reviews.filter((review) => review.state === "CHANGES_REQUESTED" && review.submittedAt && review.author &&
      review.commit?.oid === job.artifact!.sha).map((review) => ({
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

  async publish(job: Job, verify: () => Promise<void>): Promise<Artifact> {
    const workspace = job.workspace!
    if (job.issue.repository !== this.repository || !workspace.baseBranch) throw new ActionError("Publication identity changed")
    const guard = async () => {
      await verify()
    }
    try { return Artifact.parse(await this.publisher().publish(job, guard)) }
    catch (error) {
      if (error instanceof GitHubError) throw githubFailure(error)
      if (error instanceof CommandFailure && /timed out|timeout|connection reset|could not resolve host|temporary failure|remote end hung up|early EOF|HTTP (?:408|429|50[0234])/iu.test(error.message)) {
        throw new ActionError(error.message, true)
      }
      if (error instanceof CommandFailure) throw new ActionError(error.message)
      throw githubFailure(error)
    }
  }
}
