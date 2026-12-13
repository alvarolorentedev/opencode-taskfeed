import { z } from "zod"
import type { LoadedConfig } from "../../config/load.js"
import { Artifact, CompletionReceipt, IntakeSchema, Sha, type CommandReceipt, type CompletionReceipt as CompletionReceiptValue, type Feedback, type Intake, type Job } from "../../core/job.js"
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
  state: z.enum(["open", "closed"]).optional(),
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
  user: z.object({ id: NumberId, login: z.string() }).nullable() })
type Comment = z.infer<typeof Comment>
const PullMergeObservation = z.object({ number: NumberId, html_url: z.string().url(), state: z.string(),
  head: z.object({ sha: Sha, ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }), mergeable: z.boolean().nullable().optional() })
const CommandAge = 7 * 86400_000
type ParsedPRCommand =
  | { action: "start" | "rework"; text: string }
  | { action: "merge" }
  | { action: "retry" | "cancel" }

function parseTaskfeedCommand(body: string): { action?: ParsedPRCommand["action"]; command?: ParsedPRCommand; error?: string } {
  const lines = body.split(/\r?\n/u)
  const first = lines[0] ?? ""
  const action = /^\/taskfeed (start|rework|merge|retry|cancel)\b/u.exec(first)?.[1] as ParsedPRCommand["action"] | undefined
  if (!action) return {}
  if (first !== `/taskfeed ${action}`) return { action, error: `Use /taskfeed ${action} as the exact first line of the comment.` }
  const text = lines.slice(1).join("\n").trim()
  if ((action === "start" || action === "rework") && Buffer.byteLength(text) > 8000) {
    return { action, error: "Command instructions exceed 8,000 bytes. Shorten them and post a new comment." }
  }
  if (action !== "start" && action !== "rework" && text) return { action, error: `Use /taskfeed ${action} as the entire comment.` }
  if (action === "start" || action === "rework") return { action, command: { action, text } }
  return { action, command: { action } }
}

function reviewCommands(job: Job): string[] {
  if (job.pendingDelivery && job.health?.kind === "blocked") return ["/taskfeed retry", "/taskfeed cancel"]
  if (job.health?.code === "conflict_failed") return ["/taskfeed retry", "/taskfeed rework", "/taskfeed cancel", "/taskfeed merge"]
  if (job.health?.code === "execution_failed") return ["/taskfeed retry", "/taskfeed rework", "/taskfeed merge"]
  return ["/taskfeed rework", "/taskfeed merge"]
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
  private readonly prFeedback = new Map<string, Feedback[]>()
  private readonly prCompletions = new Map<string, CompletionReceiptValue[]>()
  private prRejections: { jobID: string; id: string; message: string; renewReview?: boolean; receipt?: CommandReceipt }[] = []
  private commentSince = Date.now() - CommandAge
  private commentPage = 1
  private commentRows: Comment[] = []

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
      const rows = discover || active.length ? await this.comments() : []
      const ready = discover ? await this.discover(tracked, rows) : []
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
      const controls = await this.controls(tracked, rows)
      await this.collectPRCommands(active, rows)
      return { ready, issues: states, pulls: artifacts, waiting, controls, rejections: this.prRejections }
    } catch (error) { throw githubFailure(error) }
  }

  private async comments(): Promise<Comment[]> {
    const params = new URLSearchParams({ since: new Date(this.commentSince).toISOString(),
      per_page: "100", sort: "updated", direction: "asc", page: String(this.commentPage) })
    const rows = z.array(Comment).parse(await this.client.api(`${this.base}/issues/comments?${params}`))
    this.commentRows = rows
    if (rows.length === 100) this.commentPage++
    else {
      this.commentPage = 1
      if (rows.length) this.commentSince = Math.max(this.commentSince, Date.parse(rows.at(-1)!.updated_at) - 1000)
    }
    return rows
  }

  private async discover(tracked: ReadonlyMap<number, Job>, rows: readonly Comment[]): Promise<Intake[]> {
    const enqueueUsers = new Set(this.state.enqueueUsers.map((login) => login.toLowerCase()))
    const starts: Intake[] = []
    for (const comment of rows) {
      const parsed = parseTaskfeedCommand(comment.body)
      if (parsed.command?.action !== "start" || !comment.user || !enqueueUsers.has(comment.user.login.toLowerCase())) continue
      const number = Number(comment.issue_url.split("/").at(-1))
      const existing = tracked.get(number)
      const retrying = existing?.phase === "queued" && !existing.artifact && existing.health?.code === "command_rejected"
      if (!Number.isSafeInteger(number) || Date.parse(comment.created_at) < Date.now() - CommandAge ||
          existing && (!retrying || existing.commandReceipts?.some((receipt) => receipt.id === `comment:${comment.id}`))) continue
      const item = ListIssue.parse(await this.client.api(`${this.base}/issues/${number}`))
      if (item.pull_request || item.number !== number) continue
      starts.push(this.discovered(item, comment))
    }
    return starts
  }

  private discovered(item: z.infer<typeof ListIssue>, comment?: Comment): Intake {
    const key = this.key(item.number)
    return {
      issue: { key, repository: this.repository, number: item.number, title: item.title, url: item.html_url },
      priority: ["high", "normal", "low"].indexOf(parsePriority(item.labels.map((label) => typeof label === "string" ? label : label.name)).priority),
      authorization: comment?.user ? { id: `comment:${comment.id}`, actor: comment.user.login, at: Date.parse(comment.created_at),
        command: { actorID: String(comment.user.id), bodyHash: stableHash(comment.body, 64) } }
        : { id: "local", actor: "local", at: Date.now() },
    }
  }

  async authorize(intake: Intake): Promise<Intake> {
    if (intake.authorization.command) {
      const id = Number(intake.authorization.id.slice("comment:".length))
      const live = await this.client.api(`${this.base}/issues/comments/${id}`).then((value) => Comment.parse(value))
      const allowed = this.state.enqueueUsers.map((value) => value.toLowerCase())
      if (!live.user || String(live.user.id) !== intake.authorization.command.actorID ||
          live.user.login.toLowerCase() !== intake.authorization.actor.toLowerCase() || !allowed.includes(live.user.login.toLowerCase()) ||
          stableHash(live.body, 64) !== intake.authorization.command.bodyHash || live.created_at !== live.updated_at ||
          Date.parse(live.created_at) !== intake.authorization.at || parseTaskfeedCommand(live.body).command?.action !== "start" ||
          live.issue_url.toLowerCase() !== `https://api.github.com/repos/${this.repository}/issues/${intake.issue.number}`.toLowerCase()) {
        throw new ActionError("The start command changed, was deleted, or is no longer authorized")
      }
    }
    const issue = await this.client.api(`${this.base}/issues/${intake.issue.number}`).then((value) => ListIssue.parse(value))
    if (issue.pull_request || issue.number !== intake.issue.number || issue.state !== "open") throw new ActionError("Start commands require an open issue")
    return IntakeSchema.parse({ ...intake, issue: { ...intake.issue, title: issue.title, url: issue.html_url } })
  }

  async authorizeStart(job: Job): Promise<boolean> {
    if (!job.authorization.command) return true // Existing jobs and trusted local controls remain valid.
    await this.authorize(IntakeSchema.parse({ issue: job.issue, authorization: job.authorization, priority: job.priority }))
    return true
  }

  async requirements(job: Job): Promise<string> {
    if (job.issue.repository !== this.repository) throw new ActionError("Issue repository changed")
    try {
      const context = await this.source.loadContext({ repository: job.issue.repository, number: job.issue.number, url: job.issue.url })
      const instructions = job.feedback?.instructions ?? await this.startInstructions(job)
      const feedback = job.feedback?.text
      return taskPrompt({ ...context, enqueuedBy: job.authorization.actor, enqueuedAt: job.authorization.at }, { instructions, feedback })
    } catch (error) { throw githubFailure(error) }
  }

  private async startInstructions(job: Job): Promise<string | undefined> {
    if (!job.authorization.command) return
    const commentID = Number(job.authorization.id.slice("comment:".length))
    const live = await this.client.api(`${this.base}/issues/comments/${commentID}`).then((value) => Comment.parse(value))
    const command = parseTaskfeedCommand(live.body).command
    if (!live.user || !command || command.action !== "start" || !job.authorization.command ||
        String(live.user.id) !== job.authorization.command.actorID ||
        stableHash(live.body, 64) !== job.authorization.command.bodyHash || live.created_at !== live.updated_at) {
      throw new ActionError("The start command changed before its instructions could be loaded")
    }
    return command.text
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

  private async controls(tracked: ReadonlyMap<number, Job>, rows: readonly Comment[]): Promise<Observation["controls"]> {
    this.prRejections = []
    const result: Observation["controls"][number][] = []
    const prs = new Map<number, Job>([...tracked.values()].flatMap((job) => job.artifact ? [[job.artifact.number, job] as const] : []))
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    const enqueueUsers = new Set(this.state.enqueueUsers.map((login) => login.toLowerCase()))
    for (const row of rows) {
      const parsed = parseTaskfeedCommand(row.body)
      const action = parsed.action
      const number = Number(row.issue_url.split("/").at(-1))
      const issueJob = tracked.get(number)
      const prJob = prs.get(number)
      const isPR = Boolean(prJob && row.issue_url.toLowerCase() === `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase())
      const isIssue = Boolean(issueJob && row.issue_url.toLowerCase() === `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase())
      const job = isPR ? prJob : isIssue ? issueJob : undefined
      if (!action || action === "start" || !job || !row.user ||
          Date.parse(row.created_at) < Math.max(job.created - 1000, Date.now() - CommandAge)) continue
      const authorized = isPR ? reviewers.has(row.user.login.toLowerCase())
        : isIssue && enqueueUsers.has(row.user.login.toLowerCase()) && (action === "retry" || action === "cancel")
      if (!authorized) continue
      const receipt = `comment:${row.id}`
      if (job.commandReceipts?.some((item) => item.id === receipt) || job.controls.includes(receipt) ||
          job.reviews.includes(`pr-comment:${row.id}`) || job.completionReceipts?.some((item) => item.id === receipt)) continue
      if (parsed.error) { this.reject(job, receipt, parsed.error); continue }
      if (action === "rework" || action === "merge") {
        continue
      }
      if (action !== "retry" && action !== "cancel") continue
      const workspaceRecovery = isPR && job.phase === "queued" && job.health?.code === "workspace_sync" && Boolean(job.feedback)
      if (action === "retry" && isPR && !workspaceRecovery &&
          (!job.reviewWindow || job.phase !== "review" || Date.parse(row.created_at) <= job.reviewWindow.openedAt)) {
        this.reject(job, receipt, "The review window changed. Review the current PR and post /taskfeed retry again.")
        continue
      }
      if ((action === "retry" || action === "cancel") && isPR && !reviewers.has(row.user.login.toLowerCase())) continue
      const live = await this.client.api(`${this.base}/issues/comments/${row.id}`).then((value) => Comment.parse(value)).catch((error) => {
        if (error instanceof GitHubError && error.code === "not_found") return undefined
        throw error
      })
      if (!live) continue
      const unchanged = live.id === row.id && live.issue_url.toLowerCase() === row.issue_url.toLowerCase() &&
        live.body === row.body && live.created_at === row.created_at && live.updated_at === row.updated_at &&
        live.user?.id === row.user.id && live.user.login.toLowerCase() === row.user.login.toLowerCase()
      if (!unchanged || row.created_at !== row.updated_at) {
        this.reject(job, receipt, "This command was edited or changed. Post a new command comment.")
        continue
      }
      result.push({ jobID: job.id, action, id: receipt,
        receipt: { id: receipt, action, actor: live.user!.login, actorID: String(live.user!.id),
          at: Date.parse(live.created_at), bodyHash: stableHash(live.body, 64),
          ...(isPR && job.reviewWindow ? { windowID: job.reviewWindow.id } : {}) } })
    }
    return result
  }

  private reject(job: Job, id: string, message: string, receipt?: CommandReceipt, renewReview = false) {
    if (!this.prRejections.some((item) => item.jobID === job.id && item.id === id && item.message === message)) {
      this.prRejections.push({ jobID: job.id, id, message, ...(receipt ? { receipt } : {}), ...(renewReview ? { renewReview: true } : {}) })
    }
  }

  private async collectPRCommands(jobs: readonly Job[], rows: readonly Comment[]) {
    this.prFeedback.clear()
    this.prCompletions.clear()
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    const byNumber = new Map(jobs.flatMap((job) => job.artifact ? [[job.artifact.number, job] as const] : []))
    for (const comment of rows) {
      const number = Number(comment.issue_url.split("/").at(-1))
      const job = byNumber.get(number)
      if (!job) continue
      const id = `pr-comment:${comment.id}`
      if (job.reviews.includes(id) || job.commandReceipts?.some((receipt) => receipt.id === `comment:${comment.id}`) || job.completionReceipts?.some((receipt) => receipt.id === id)) continue
      if (!job.artifact || !comment.user || !reviewers.has(comment.user.login.toLowerCase()) ||
          comment.issue_url.toLowerCase() !== `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase()) continue
      const parsed = parseTaskfeedCommand(comment.body)
      if (parsed.error) {
        this.reject(job, id, parsed.error)
        continue
      }
      const command = parsed.command
      if (!command || (command.action !== "rework" && command.action !== "merge")) continue
      const pull = this.pulls.get(job.artifact.number)
      if (!pull || !this.samePull(job, pull) || pull.state !== "OPEN" || pull.headRefOid !== job.artifact.sha) {
        this.reject(job, `comment:${comment.id}`, "The PR revision changed before this command could be authorized. Review the current PR and post the command again.")
        continue
      }
      if (comment.created_at !== comment.updated_at) {
        this.reject(job, `comment:${comment.id}`, "This command was edited. Post a new command comment.")
        continue
      }
      if (job.phase !== "review" || !job.reviewWindow || Date.parse(comment.created_at) <= job.reviewWindow.openedAt) {
        this.reject(job, `comment:${comment.id}`, "The command could not be tied to the current review window. Taskfeed opened a fresh review window; repeat the command.",
          this.commandReceipt(comment, command.action, job.reviewWindow?.id), job.phase === "review")
        continue
      }
      if (command.action === "rework") {
        const context = await this.reviewsForCommand(job)
        if (!command.text && !context) {
          this.reject(job, `comment:${comment.id}`, "No authorized review feedback was available for this rework. Add corrections below /taskfeed rework, or submit an authorized native review, then repeat the command.",
            this.commandReceipt(comment, command.action, job.reviewWindow.id), true)
          continue
        }
        const value: Feedback = { id, source: "comment", sha: job.artifact.sha, text: context, instructions: command.text,
          actor: comment.user.login, actorID: String(comment.user.id), bodyHash: stableHash(comment.body, 64),
          windowID: job.reviewWindow.id, windowOpenedAt: job.reviewWindow.openedAt, at: Date.parse(comment.created_at) }
        this.prFeedback.set(job.id, [...(this.prFeedback.get(job.id) ?? []), value])
      } else {
        const value = CompletionReceipt.parse({ id, sha: job.artifact.sha, actor: comment.user.login,
          actorID: String(comment.user.id), bodyHash: stableHash(comment.body, 64), windowID: job.reviewWindow.id,
          at: Date.parse(comment.created_at) })
        this.prCompletions.set(job.id, [...(this.prCompletions.get(job.id) ?? []), value])
      }
    }
  }

  private commandReceipt(comment: Comment, action: "rework" | "merge", windowID?: string): CommandReceipt {
    return { id: `comment:${comment.id}`, action, actor: comment.user!.login, actorID: String(comment.user!.id),
      at: Date.parse(comment.created_at), bodyHash: stableHash(comment.body, 64), ...(windowID ? { windowID } : {}) }
  }

  private async reviewsForCommand(job: Job): Promise<string> {
    if (!job.reviewWindow || !job.artifact) return ""
    const since = job.reviewContext?.sha === job.artifact.sha ? job.reviewContext.openedAt : job.reviewWindow.openedAt
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    const reviews = (await this.reviewRecords(job.artifact.number)).filter((review) =>
      review.submittedAt && Date.parse(review.submittedAt) > since && review.commit?.oid === job.artifact!.sha &&
      review.author && reviewers.has(review.author.login.toLowerCase()))
    const values: string[] = []
    for (const review of reviews) {
      const body = review.state === "APPROVED" && /^(?:approved!?|lgtm)$/iu.test(review.body.trim()) ? "" : review.body
      const item: Feedback = { id: review.id, sha: job.artifact.sha, actor: review.author!.login,
        at: Date.parse(review.submittedAt!), text: body }
      const text = await this.reviewText(item)
      if (text.trim()) values.push(`${review.author!.login}: ${text}`)
    }
    return values.join("\n\n").slice(0, 8000)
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
    return this.prFeedback.get(job.id)?.find((item) => !job.reviews.includes(item.id))
  }

  async authorizeFeedback(job: Job): Promise<boolean> {
    if (!job.artifact || !job.feedback) return false
    return this.authorizePRComment(job, job.feedback.id, "rework", job.feedback)
  }

  async completion(job: Job): Promise<CompletionReceiptValue | undefined> {
    return this.prCompletions.get(job.id)?.find((item) => !job.completionReceipts?.some((receipt) => receipt.id === item.id))
  }

  async authorizeCompletion(job: Job, receipt: CompletionReceiptValue): Promise<boolean> {
    return this.authorizePRComment(job, receipt.id, "merge", receipt)
  }

  private async authorizePRComment(job: Job, id: string, action: "rework" | "merge", expected: Feedback | CompletionReceiptValue): Promise<boolean> {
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
      if (!reviewers.includes(comment.user.login.toLowerCase()) || comment.user.login.toLowerCase() !== expected.actor.toLowerCase() ||
          String(comment.user.id) !== expected.actorID || !expected.bodyHash || stableHash(comment.body, 64) !== expected.bodyHash ||
          action === "merge" && (!job.reviewWindow || expected.windowID !== job.reviewWindow.id || Date.parse(comment.created_at) <= job.reviewWindow.openedAt) ||
          action === "rework" && (!expected.windowID || !("windowOpenedAt" in expected) || expected.windowOpenedAt === undefined ||
            Date.parse(comment.created_at) <= expected.windowOpenedAt)) return false
      const parsed = parseTaskfeedCommand(comment.body).command
      if (!parsed || parsed.action !== action ||
          (action === "rework" && parsed.action === "rework" && parsed.text !== (expected as Feedback).instructions)) return false
      const pull = (await this.query([], [job.artifact.number])).pulls.get(job.artifact.number)
      return Boolean(pull && this.samePull(job, pull) && pull.state === "OPEN" &&
        pull.headRefOid === job.artifact.sha && pull.headRefOid === expected.sha)
    } catch (error) { throw githubFailure(error) }
  }

  async openReviewWindow(job: Job): Promise<number> {
    if (!job.artifact) throw new ActionError("The review window has no associated pull request")
    const response = await this.client.apiResponse(`${this.base}/pulls/${job.artifact.number}`)
    const pull = PullMergeObservation.parse(response.data)
    if (pull.number !== job.artifact.number || pull.html_url !== job.artifact.url || pull.state !== "open" ||
        pull.head.sha !== job.artifact.sha || pull.head.ref !== job.artifact.branch || pull.base.ref !== job.artifact.base ||
        pull.head.repo?.full_name.toLowerCase() !== this.repository.toLowerCase() ||
        pull.base.repo?.full_name.toLowerCase() !== this.repository.toLowerCase()) {
      throw new ActionError("The PR identity or head changed before Taskfeed could open the review window")
    }
    const openedAt = Date.parse(response.headers.date ?? "")
    if (!Number.isFinite(openedAt)) throw new ActionError("GitHub did not provide a reliable server timestamp for the review window", true)
    return openedAt
  }

  async notifyReview(job: Job, marker: string, outcome: string): Promise<number> {
    if (!job.artifact || !job.reviewWindow || !job.reviewNotice || job.reviewNotice.marker !== marker ||
        job.reviewNotice.windowID !== job.reviewWindow.id) throw new ActionError("The review notification identity is incomplete")
    const mentions = this.state.config.delivery.reviewers.map((login) => `@${login}`).join(" ") || "Configured reviewers"
    const automaticAttention = job.pendingDelivery?.origin === "automatic" || job.conflict?.automatic === true ||
      ["automatic_delivery_rejected", "automatic_conflict_exhausted"].includes(job.health?.code ?? "")
    const heading = automaticAttention ? "Automatic delivery needs attention" : "Ready for review"
    const commands = reviewCommands(job)
    const body = `${marker}\n\n## Taskfeed — ${heading}\n\n${mentions}: ${outcome}\n\n` +
      `Available actions (post one as the exact first line of a comment on this PR):\n\n` +
      `${commands.map((command) => `- \`${command}\``).join("\n")}\n\n` +
      `${commands.includes("/taskfeed rework") ? "Use native review tools or include corrections directly below /taskfeed rework." : "Taskfeed preserves the current PR revision while this operation is resolved."}\n\n` +
      `Taskfeed coordinates the request; GitHub applies repository rules and reports whether delivery is allowed.\n\n` +
      `Published commit: ${job.artifact.sha} (${job.artifact.url}/commits/${job.artifact.sha})`
    const result = await this.client.api(`${this.base}/issues/${job.artifact.number}/comments`, { method: "POST", body: { body } })
    return Comment.parse(result).id
  }

  async findReviewNotice(job: Job, marker: string): Promise<number | undefined> {
    if (!job.artifact) return
    const comments = await this.client.apiPages<unknown>(`${this.base}/issues/${job.artifact.number}/comments`)
    for (const value of comments) {
      const parsed = Comment.safeParse(value)
      if (parsed.success && parsed.data.body.includes(marker)) return parsed.data.id
    }
    return undefined
  }

  async merge(job: Job, sha: string, verify: () => Promise<void>): Promise<MergeResult> {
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
        { method: "PUT", body: { sha, merge_method: "merge" } },
      )
      if (result.merged === true) return { kind: "merged", ...(result.sha && Sha.safeParse(result.sha).success ? { sha: result.sha } : {}) }
      return { kind: "rejected", message: result.message ?? "GitHub did not accept the merge request" }
    } catch (error) {
      if (error instanceof GitHubError) {
        if (error.code === "rate_limit") return { kind: "deferred", message: error.message, retryAt: error.retryAt }
        if (error.status === 409) return { kind: "rejected", stale: true, message: "GitHub rejected the merge because the pull request head changed. Review the current PR and post a fresh `/taskfeed merge` command." }
        if (error.status === 405 && job.artifact) {
          try {
            const pull = PullMergeObservation.parse(await this.client.api(`${this.base}/pulls/${job.artifact.number}`))
            if (pull.number === job.artifact.number && pull.html_url === job.artifact.url && pull.state === "open" &&
                pull.head.sha === sha && pull.head.ref === job.artifact.branch && pull.base.ref === job.artifact.base &&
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
