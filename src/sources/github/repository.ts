import { z } from "zod"
import type { LoadedConfig } from "../../config/load.js"
import { Artifact, CompletionReceipt, IntakeSchema, Sha, type CommandReceipt, type CompletionReceipt as CompletionReceiptValue, type Feedback, type Intake, type Job } from "../../core/job.js"
import { ActionError, SupersededClaimError, type Delivery, type MergeResult, type Observation, type TaskSource } from "../../core/scheduler.js"
import { ORPHAN_RECOVERY_CODE } from "../../core/controls.js"
import { parseDependencyDeclaration } from "./dependencies.js"
import { parsePriority } from "./priority.js"
import { taskPrompt } from "./task-context.js"
import { stableHash } from "../../util/ids.js"
import { GitHubClient, GitHubError, repositoryPath } from "./client.js"
import { CommandFailure, isTransientCommandFailure } from "../../util/process.js"
import type { GitHubSource } from "./source.js"
import type { GitHubPublisher } from "../../workspaces/publication.js"
import type { ProjectDatabase } from "../../storage/database.js"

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
  id: z.string().min(1), state: z.string(), body: z.string(), submittedAt: DateTime.nullable(),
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
  node_id: z.string().optional(), user: z.object({ id: NumberId, login: z.string() }).nullable() })
type Comment = z.infer<typeof Comment>
const PullMergeObservation = z.object({ number: NumberId, html_url: z.string().url(), state: z.string(),
  head: z.object({ sha: Sha, ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }), mergeable: z.boolean().nullable().optional() })
const CommandAge = 7 * 86400_000
type ParsedPRCommand =
  | { action: "start" | "rework"; text: string }
  | { action: "merge" }
  | { action: "retry" | "cancel" }

const CommentEdit = z.object({ data: z.object({ node: z.object({ lastEditedAt: DateTime.nullable(), includesCreatedEdit: z.boolean() }).nullable() }) })
const ReviewInlineComment = z.object({ id: z.string(), body: z.string(), path: z.string(), createdAt: DateTime,
  author: z.object({ login: z.string() }).nullable() })

function parseTaskfeedCommand(body: string): { action?: ParsedPRCommand["action"]; command?: ParsedPRCommand; error?: string } {
  const lines = body.split(/\r?\n/u)
  const first = lines[0] ?? ""
  const action = /^\/taskfeed (start|rework|merge|retry|cancel)\b/u.exec(first)?.[1] as ParsedPRCommand["action"] | undefined
  if (!action) return {}
  if (first !== `/taskfeed ${action}`) return { action, error: `Use /taskfeed ${action} as the exact first line of the comment.` }
  const text = lines.slice(1).join("\n").trim()
  if (action !== "start" && action !== "rework" && text) return { action, error: `Use /taskfeed ${action} as the entire comment.` }
  if (action === "start" || action === "rework") return { action, command: { action, text } }
  return { action, command: { action } }
}

function reviewCommands(job: Job): string[] {
  if (job.pendingDelivery && job.health?.kind === "blocked") return ["/taskfeed retry", "/taskfeed cancel"]
  if (job.health?.code === "conflict_failed") return ["/taskfeed retry", "/taskfeed rework", "/taskfeed merge"]
  if (job.health?.code === "execution_failed" || job.health?.code === ORPHAN_RECOVERY_CODE) return ["/taskfeed retry", "/taskfeed rework", "/taskfeed merge"]
  return ["/taskfeed rework", "/taskfeed merge"]
}

export function githubFailure(error: unknown): ActionError | SupersededClaimError {
  if (error instanceof ActionError || error instanceof SupersededClaimError) return error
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
  private pendingCommentCommands = new Set<string>()
  private commentSince = Date.now() - CommandAge
  private commentPage = 1
  private activationAt?: number
  private activationCandidate?: number

  constructor(private readonly state: LoadedConfig, private readonly client: GitHubClient,
    private readonly source: GitHubSource, private readonly publisher: () => GitHubPublisher,
    private readonly database?: Pick<ProjectDatabase, "readRemoteState" | "remoteState"> &
      Partial<Pick<ProjectDatabase, "consumedReceipts" | "consumeReceipts" | "issueDeletedAt">>) {
    this.repository = state.repository
    this.base = repositoryPath(state.repository)
  }

  private consumedReceipts(): ReadonlySet<string> {
    return this.database?.consumedReceipts?.() ?? new Set<string>()
  }

  private consumedComment(commentID: number, consumed = this.consumedReceipts()): boolean {
    return consumed.has(`comment:${commentID}`) || consumed.has(`pr-comment:${commentID}`)
  }

  private consumedReceipt(id: string, consumed = this.consumedReceipts()): boolean {
    return consumed.has(id) || consumed.has(id.replace(/^pr-comment:/u, "comment:")) ||
      consumed.has(id.replace(/^comment:/u, "pr-comment:"))
  }

  private fenceSkippedStart(comment: Comment, existing: Job | undefined, consumed: ReadonlySet<string>): boolean {
    if (!existing) return false
    const receipt = `comment:${comment.id}`
    const retrying = existing.phase === "queued" && !existing.artifact && existing.health?.code === "command_rejected"
    if (retrying && !existing.commandReceipts?.some((item) => item.id === receipt)) return false
    if (!consumed.has(receipt)) this.database?.consumeReceipts?.([receipt])
    return true
  }

  private fencedDeletedStart(comment: Comment, number: number): boolean {
    const deletedAt = this.database?.issueDeletedAt?.(this.key(number))
    return deletedAt !== undefined && Date.parse(comment.created_at) <= deletedAt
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
      const commentObservation = discover || active.length ? await this.comments() : undefined
      const rows = commentObservation?.values ?? []
      const pendingCommentCommands = this.pendingCommentCommands = new Set<string>()
      this.activationCandidate = commentObservation ? this.activation(commentObservation.serverAt) : this.activationAt
      const consumed = this.consumedReceipts()
      if (!discover) {
        const enqueueUsers = new Set(this.state.enqueueUsers.map((login) => login.toLowerCase()))
        for (const row of rows) {
          const parsed = parseTaskfeedCommand(row.body)
          if (parsed.command?.action !== "start" || !row.user || !enqueueUsers.has(row.user.login.toLowerCase()) ||
              !this.eligibleCommand(row, this.activationCandidate)) continue
          const number = Number(row.issue_url.split("/").at(-1))
          if (!Number.isSafeInteger(number) || this.consumedComment(row.id, consumed) ||
              this.fencedDeletedStart(row, number) || this.fenceSkippedStart(row, tracked.get(number), consumed)) continue
          this.pendingCommentCommands.add(`comment:${row.id}`)
        }
      }
      const ready = discover ? await this.discover(tracked, rows, this.activationCandidate, consumed) : []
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
      const controls = await this.controls(tracked, rows, this.activationCandidate, consumed)
      await this.collectPRCommands(active, rows, this.activationCandidate, consumed)
      const acknowledgeCommand = commentObservation ? (id: string) => {
        const commentID = id.replace(/^pr-comment:/u, `comment:`)
        pendingCommentCommands.delete(commentID)
        if (!pendingCommentCommands.size) this.advanceComments(commentObservation)
      } : undefined
      const result = { ready, issues: states, pulls: artifacts, waiting, controls, rejections: this.prRejections,
        ...(acknowledgeCommand ? { acknowledgeCommand } : {}) }
      if (this.activationCandidate !== undefined && this.activationAt === undefined) this.saveActivation(this.activationCandidate)
      if (commentObservation && !this.pendingCommentCommands.size) this.advanceComments(commentObservation)
      return result
    } catch (error) { throw githubFailure(error) }
  }

  private async comments(): Promise<{ values: Comment[]; serverAt: number; page: number; since: number; nextPage: number; nextSince: number }> {
    const page = this.commentPage
    const since = this.commentSince
    const params = new URLSearchParams({ since: new Date(since).toISOString(),
      per_page: "100", sort: "updated", direction: "asc", page: String(page) })
    const response = await this.client.apiResponse<unknown>(`${this.base}/issues/comments?${params}`)
    const rows = z.array(Comment).parse(response.data)
    const serverAt = Date.parse(response.headers.date ?? "")
    if (!Number.isSafeInteger(serverAt)) throw new ActionError("GitHub did not provide a server timestamp for command activation", true)
    return { values: rows, serverAt, page, since, nextPage: rows.length === 100 ? page + 1 : 1,
      nextSince: rows.length === 100 || !rows.length ? since : Math.max(since, Date.parse(rows.at(-1)!.updated_at) - 1000) }
  }

  private advanceComments(page: { page: number; since: number; nextPage: number; nextSince: number }) {
    if (this.commentPage === page.page && this.commentSince === page.since) {
      this.commentPage = page.nextPage
      this.commentSince = page.nextSince
    }
  }

  private storedActivation(): number | undefined {
    if (this.activationAt !== undefined) return this.activationAt
    const raw = this.database?.readRemoteState(this.activationKey())
    if (raw === undefined) return undefined
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 0) throw new ActionError("The stored GitHub command activation timestamp is invalid")
    return this.activationAt = value
  }

  private activation(serverAt: number): number {
    return this.storedActivation() ?? serverAt
  }

  private activationKey() { return `taskfeed:github:command-activation:${this.repository.toLowerCase()}` }

  private saveActivation(value: number) {
    if (this.database) {
      this.activationAt = this.database.remoteState(this.activationKey(), (raw) => {
        const persisted = raw === undefined ? value : Number(raw)
        if (!Number.isSafeInteger(persisted) || persisted < 0) throw new ActionError("The stored GitHub command activation timestamp is invalid")
        return { body: raw ?? String(value), result: persisted }
      })
    } else this.activationAt ??= value
  }

  private eligibleCommand(comment: Comment, activationAt = this.activationCandidate ?? this.storedActivation()): boolean {
    return activationAt !== undefined && Date.parse(comment.created_at) > activationAt &&
      Date.parse(comment.created_at) >= Date.now() - CommandAge
  }

  private async validateCommand(id: number, action: ParsedPRCommand["action"], expected: {
    issueURL: string; actorID: string; actor: string; at: number; bodyHash: string
  }): Promise<Comment | undefined> {
    const live = await this.client.api(`${this.base}/issues/comments/${NumberId.parse(id)}`).then((value) => Comment.parse(value)).catch((error) => {
      if (error instanceof GitHubError && error.code === "not_found") return undefined
      throw error
    })
    if (!live || !live.node_id || live.id !== id || live.issue_url.toLowerCase() !== expected.issueURL.toLowerCase() ||
        !live.user || String(live.user.id) !== expected.actorID || live.user.login.toLowerCase() !== expected.actor.toLowerCase() ||
        Date.parse(live.created_at) !== expected.at || stableHash(live.body, 64) !== expected.bodyHash ||
        Date.parse(live.created_at) !== Date.parse(live.updated_at) || !this.eligibleCommand(live)) return undefined
    const edit = CommentEdit.parse(await this.client.api("graphql", { method: "POST", body: { query:
      "query($id:ID!){node(id:$id){... on IssueComment{lastEditedAt includesCreatedEdit}}}",
      variables: { id: live.node_id },
    } }))
    if (!edit.data.node || edit.data.node.includesCreatedEdit || edit.data.node.lastEditedAt !== null) return undefined
    const parsed = parseTaskfeedCommand(live.body)
    return parsed.command?.action === action && !parsed.error ? live : undefined
  }

  private async liveCommand(comment: Comment, action: ParsedPRCommand["action"], issueURL: string): Promise<Comment | undefined> {
    if (!comment.user) return
    return await this.validateCommand(comment.id, action, { issueURL, actorID: String(comment.user.id),
      actor: comment.user.login, at: Date.parse(comment.created_at), bodyHash: stableHash(comment.body, 64) })
  }

  private async discover(tracked: ReadonlyMap<number, Job>, rows: readonly Comment[], activationAt?: number,
    consumed = this.consumedReceipts()): Promise<Intake[]> {
    const enqueueUsers = new Set(this.state.enqueueUsers.map((login) => login.toLowerCase()))
    const starts: Intake[] = []
    for (const comment of rows) {
      const parsed = parseTaskfeedCommand(comment.body)
      if (parsed.command?.action !== "start" || !comment.user || !enqueueUsers.has(comment.user.login.toLowerCase())) continue
      const number = Number(comment.issue_url.split("/").at(-1))
      const existing = tracked.get(number)
      if (!Number.isSafeInteger(number) || !this.eligibleCommand(comment, activationAt) ||
          this.consumedComment(comment.id, consumed) || this.fencedDeletedStart(comment, number) ||
          this.fenceSkippedStart(comment, existing, consumed)) continue
      const item = ListIssue.parse(await this.client.api(`${this.base}/issues/${number}`))
      if (item.pull_request || item.number !== number) continue
      starts.push(this.discovered(item, comment))
      this.pendingCommentCommands.add(`comment:${comment.id}`)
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

  async authorize(intake: Intake, allowConsumed = false): Promise<Intake> {
    try {
      if (!allowConsumed && this.consumedReceipt(intake.authorization.id)) {
        throw new ActionError("This command was already consumed by a deleted Taskfeed job")
      }
      if (intake.authorization.command) {
        const id = Number(intake.authorization.id.slice("comment:".length))
        const live = await this.validateCommand(id, "start", {
          issueURL: `https://api.github.com/repos/${this.repository}/issues/${intake.issue.number}`,
          actorID: intake.authorization.command.actorID, actor: intake.authorization.actor,
          at: intake.authorization.at, bodyHash: intake.authorization.command.bodyHash,
        })
        const allowed = this.state.enqueueUsers.map((value) => value.toLowerCase())
        if (!live || !allowed.includes(live.user!.login.toLowerCase())) {
          throw new ActionError("The start command changed, was deleted, or is no longer authorized")
        }
      }
      const issue = await this.client.api(`${this.base}/issues/${intake.issue.number}`).then((value) => ListIssue.parse(value))
      if (issue.pull_request || issue.number !== intake.issue.number || issue.state !== "open") throw new ActionError("Start commands require an open issue")
      return IntakeSchema.parse({ ...intake, issue: { ...intake.issue, title: issue.title, url: issue.html_url } })
    } catch (error) { throw githubFailure(error) }
  }

  async authorizeStart(job: Job): Promise<boolean> {
    if (!job.authorization.command) return true // Existing jobs and trusted local controls remain valid.
    // A live tracked job consumes its own start receipt in fenceSkippedStart; validating it is not replay.
    await this.authorize(IntakeSchema.parse({ issue: job.issue, authorization: job.authorization, priority: job.priority }), true)
    return true
  }

  async requirements(job: Job): Promise<string> {
    if (job.issue.repository !== this.repository) throw new ActionError("Issue repository changed")
    try {
      const context = await this.source.loadContext({ repository: job.issue.repository, number: job.issue.number, url: job.issue.url })
      const instructions = job.feedback?.instructions ?? await this.startInstructions(job)
      const feedback = await this.feedbackForPrompt(job)
      return taskPrompt({ ...context, enqueuedBy: job.authorization.actor, enqueuedAt: job.authorization.at }, { instructions, feedback })
    } catch (error) { throw githubFailure(error) }
  }

  private async feedbackForPrompt(job: Job): Promise<string | undefined> {
    const feedback = job.feedback
    if (!feedback) return undefined
    // Older snapshots truncated feedback text to exactly 8,000 characters, and
    // pre-command records lacked instructions. Reload authoritative review
    // context inside the original authorization window instead of treating a
    // possibly truncated snapshot as complete.
    const historical = feedback.instructions === undefined || feedback.text.length === 8000
    if (!historical) return feedback.text
    const artifact = job.artifact && feedback.sha === job.artifact.sha ? job.artifact : undefined
    const openedAt = feedback.windowOpenedAt ?? job.reviewWindow?.openedAt ??
      (job.reviewContext && job.reviewContext.sha === artifact?.sha ? job.reviewContext.openedAt : undefined)
    if (!artifact || openedAt === undefined) return feedback.text
    const refreshed = await this.reviewsForCommand({ artifact, windowOpenedAt: openedAt, commandAt: feedback.at })
    if (!refreshed.text && feedback.text.trim()) {
      throw new ActionError("The stored review feedback for this historical job may have been truncated, and Taskfeed could not reload complete authorized feedback from the original review window. Restore or repost the authorized review feedback, then retry this job.")
    }
    return refreshed.text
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

  private async reviewComments(reviewID: string, openedAt: number, commandAt: number, reviewers: ReadonlySet<string>) {
    const values: Array<{ id: string; at: number; actor: string; text: string }> = []
    let after: string | null = null
    for (;;) {
      const parsed = z.object({ data: z.object({ node: z.object({ comments: z.object({
        nodes: z.array(ReviewInlineComment), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      }) }).nullable() }) }).parse(await this.client.api("graphql", { method: "POST", body: { query:
        "query($id:ID!,$after:String){node(id:$id){... on PullRequestReview{comments(first:100,after:$after){nodes{id body path createdAt author{login}} pageInfo{hasNextPage endCursor}}}}}",
        variables: { id: reviewID, after },
      } }))
      const page = parsed.data.node?.comments
      if (!page) break
      for (const comment of page.nodes) {
        const at = Date.parse(comment.createdAt)
        const actor = comment.author?.login ?? ""
        if (at > openedAt && this.beforeBoundary(at, commandAt) && comment.body.trim() && reviewers.has(actor.toLowerCase())) {
          values.push({ id: comment.id, at, actor, text: `${comment.path}: ${comment.body.trim()}` })
        }
      }
      if (!page.pageInfo.hasNextPage) break
      if (!page.pageInfo.endCursor || page.pageInfo.endCursor === after) throw new ActionError("GitHub review comment pagination did not advance", true)
      after = page.pageInfo.endCursor
    }
    return values.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  }

  private async controls(tracked: ReadonlyMap<number, Job>, rows: readonly Comment[], activationAt?: number,
    consumed = this.consumedReceipts()): Promise<Observation["controls"]> {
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
      if ((action !== "retry" && action !== "cancel") || !job || !row.user || !this.eligibleCommand(row, activationAt)) continue
      const authorized = isPR ? reviewers.has(row.user.login.toLowerCase())
        : isIssue && enqueueUsers.has(row.user.login.toLowerCase())
      if (!authorized) continue
      const receipt = `comment:${row.id}`
      if (this.consumedComment(row.id, consumed) || job.commandReceipts?.some((item) => item.id === receipt) ||
          job.controls.includes(receipt) || job.reviews.includes(`pr-comment:${row.id}`) ||
          job.completionReceipts?.some((item) => item.id === receipt)) continue
      this.pendingCommentCommands.add(receipt)
      if (parsed.error) {
        this.reject(job, receipt, parsed.error, this.commandReceipt(row, action,
          isPR && job.reviewWindow ? job.reviewWindow.id : undefined,
          { kind: isPR ? "pr" : "issue", number }))
        continue
      }
      result.push({ jobID: job.id, action, id: receipt, receipt: {
        id: receipt, action, actor: row.user.login, actorID: String(row.user.id),
        at: Date.parse(row.created_at), bodyHash: stableHash(row.body, 64), generation: job.operationGeneration,
        ...(isPR && job.reviewWindow ? { windowID: job.reviewWindow.id } : {}),
        context: { kind: isPR ? "pr" : "issue", number },
      } })
    }
    return result
  }

  private reject(job: Job, id: string, message: string, receipt?: CommandReceipt, renewReview = false) {
    if (!this.prRejections.some((item) => item.jobID === job.id && item.id === id && item.message === message)) {
      this.prRejections.push({ jobID: job.id, id, message, ...(receipt ? { receipt } : {}), ...(renewReview ? { renewReview: true } : {}) })
    }
  }

  private async collectPRCommands(jobs: readonly Job[], rows: readonly Comment[], activationAt?: number,
    consumed = this.consumedReceipts()) {
    this.prFeedback.clear()
    this.prCompletions.clear()
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    const byNumber = new Map(jobs.flatMap((job) => job.artifact ? [[job.artifact.number, job] as const] : []))
    for (const comment of rows) {
      const number = Number(comment.issue_url.split("/").at(-1))
      const job = byNumber.get(number)
      if (!job || !this.eligibleCommand(comment, activationAt)) continue
      const id = `pr-comment:${comment.id}`
      if (this.consumedComment(comment.id, consumed) || job.reviews.includes(id) || job.feedback?.id === id ||
          job.commandReceipts?.some((receipt) => receipt.id === `comment:${comment.id}`) ||
          job.completionReceipts?.some((receipt) => receipt.id === id)) continue
      if (!job.artifact || !comment.user || !reviewers.has(comment.user.login.toLowerCase()) ||
          comment.issue_url.toLowerCase() !== `https://api.github.com/repos/${this.repository}/issues/${number}`.toLowerCase()) continue
      const parsed = parseTaskfeedCommand(comment.body)
      if (parsed.action === "rework" || parsed.action === "merge") {
        this.pendingCommentCommands.add(`comment:${comment.id}`)
      }
      if (parsed.error) {
        const receipt = parsed.action ? this.commandReceipt(comment, parsed.action, job.reviewWindow?.id,
          { kind: "pr", number }) : undefined
        this.reject(job, `comment:${comment.id}`, parsed.error, receipt)
        continue
      }
      const command = parsed.command
      if (!command || (command.action !== "rework" && command.action !== "merge")) continue
      const pull = this.pulls.get(job.artifact.number)
      if (!pull || !this.samePull(job, pull) || pull.state !== "OPEN" || pull.headRefOid !== job.artifact.sha) {
        this.reject(job, `comment:${comment.id}`, "The PR revision changed before this command could be authorized. Review the current PR and post the command again.",
          this.commandReceipt(comment, command.action, job.reviewWindow?.id, { kind: "pr", number }))
        continue
      }
      const issueURL = `https://api.github.com/repos/${this.repository}/issues/${number}`
      const live = await this.liveCommand(comment, command.action, issueURL)
      if (!live) {
        this.reject(job, `comment:${comment.id}`, "This command was edited, deleted, or changed. Post a new command comment.",
          this.commandReceipt(comment, command.action, job.reviewWindow?.id, { kind: "pr", number }))
        continue
      }
      if (job.phase !== "review" || !job.reviewWindow || !this.afterBoundary(Date.parse(live.created_at), job.reviewWindow.openedAt)) {
        this.reject(job, `comment:${comment.id}`, "The command could not be tied to the current review window. Taskfeed opened a fresh review window; repeat the command.",
          this.commandReceipt(live, command.action, job.reviewWindow?.id, { kind: "pr", number }), job.phase === "review")
        continue
      }
      if (command.action === "rework") {
        const context = command.text ? { text: "", contributors: [] as string[] }
          : await this.reviewsForCommand({ artifact: job.artifact, windowOpenedAt: job.reviewWindow.openedAt,
              commandAt: Date.parse(live.created_at) })
        if (!command.text && !context.text) {
          this.reject(job, `comment:${comment.id}`, "No authorized review feedback was available for this rework. Add corrections below /taskfeed rework, or submit an authorized native review, then repeat the command.",
            this.commandReceipt(live, command.action, job.reviewWindow.id, { kind: "pr", number }), true)
          continue
        }
        const value: Feedback = { id, source: "comment", sha: job.artifact.sha, text: context.text, instructions: command.text,
          contributors: context.contributors, actor: live.user!.login, actorID: String(live.user!.id), bodyHash: stableHash(live.body, 64),
          windowID: job.reviewWindow.id, windowOpenedAt: job.reviewWindow.openedAt, at: Date.parse(live.created_at) }
        this.prFeedback.set(job.id, [...(this.prFeedback.get(job.id) ?? []), value])
      } else {
        const value = CompletionReceipt.parse({ id, sha: job.artifact.sha, actor: live.user!.login,
          actorID: String(live.user!.id), bodyHash: stableHash(live.body, 64), windowID: job.reviewWindow.id,
          at: Date.parse(live.created_at) })
        this.prCompletions.set(job.id, [...(this.prCompletions.get(job.id) ?? []), value])
      }
    }
  }

  private commandReceipt(comment: Comment, action: CommandReceipt["action"], windowID?: string,
    context?: CommandReceipt["context"]): CommandReceipt {
    return { id: `comment:${comment.id}`, action, actor: comment.user!.login, actorID: String(comment.user!.id),
      at: Date.parse(comment.created_at), bodyHash: stableHash(comment.body, 64),
      ...(windowID ? { windowID } : {}), ...(context ? { context } : {}) }
  }

  private async reviewsForCommand(input: {
    artifact: { number: number; sha: string }; windowOpenedAt: number; commandAt: number
  }): Promise<{ text: string; contributors: string[] }> {
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    const reviews = (await this.reviewRecords(input.artifact.number)).filter((review) =>
      review.submittedAt && Date.parse(review.submittedAt) > input.windowOpenedAt &&
      this.beforeBoundary(Date.parse(review.submittedAt), input.commandAt) && review.commit?.oid === input.artifact.sha &&
      ["CHANGES_REQUESTED", "COMMENTED", "APPROVED"].includes(review.state) &&
      review.author && reviewers.has(review.author.login.toLowerCase()))
      .sort((a, b) => Date.parse(a.submittedAt!) - Date.parse(b.submittedAt!) || a.id.localeCompare(b.id))
    const values: string[] = []
    const contributors = new Set<string>()
    const seen = new Set<string>()
    const append = (id: string, text: string, actor: string) => {
      if (!text.trim() || seen.has(id)) return
      seen.add(id)
      contributors.add(actor)
      values.push(text)
    }
    for (const review of reviews) {
      const author = review.author!.login
      if (["CHANGES_REQUESTED", "COMMENTED"].includes(review.state) && review.body.trim()) {
        append(review.id, `${author} (${review.state}): ${review.body.trim()}`, author)
      }
      const comments = await this.reviewComments(review.id, input.windowOpenedAt, input.commandAt, reviewers)
      for (const comment of comments) append(comment.id, `${comment.actor}: ${comment.text}`, comment.actor)
    }
    return { text: values.join("\n\n"), contributors: [...contributors].sort((a, b) => a.localeCompare(b)) }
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

  private afterBoundary(at: number, boundary: number): boolean {
    return at > boundary && Math.floor(at / 1000) > Math.floor(boundary / 1000)
  }

  private beforeBoundary(at: number, boundary: number): boolean {
    return at < boundary && Math.floor(at / 1000) < Math.floor(boundary / 1000)
  }

  private async disruptiveTimeline(job: Job, openedAt: number): Promise<"changed" | "ambiguous" | "clear" | "unavailable"> {
    const [owner, repo] = this.repository.split("/")
    let after: string | null = null
    try {
      for (;;) {
        const raw = await this.client.api("graphql", { method: "POST", body: { query:
          `query($owner:String!,$repo:String!,$number:Int!,$since:DateTime!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){timelineItems(first:100,after:$after,since:$since,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT,HEAD_REF_DELETED_EVENT,HEAD_REF_RESTORED_EVENT,BASE_REF_CHANGED_EVENT,REOPENED_EVENT]){nodes{__typename ... on HeadRefForcePushedEvent{createdAt} ... on HeadRefDeletedEvent{createdAt} ... on HeadRefRestoredEvent{createdAt} ... on BaseRefChangedEvent{createdAt} ... on ReopenedEvent{createdAt}} pageInfo{hasNextPage endCursor}}}}}`,
          variables: { owner, repo, number: job.artifact!.number, since: new Date(openedAt).toISOString(), after },
        } })
        const parsed = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({
          timelineItems: z.object({ nodes: z.array(z.object({ __typename: z.string(), createdAt: DateTime.optional() })),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }),
        }).nullable() }) }) }).safeParse(raw)
        if (!parsed.success) return "unavailable"
        const page = parsed.data.data.repository.pullRequest?.timelineItems
        if (!page) return "unavailable"
        for (const event of page.nodes) {
          if (!event.createdAt) return "ambiguous"
          const at = Date.parse(event.createdAt)
          if (!Number.isFinite(at)) return "ambiguous"
          if (at >= openedAt) return "changed"
        }
        if (!page.pageInfo.hasNextPage) return "clear"
        if (!page.pageInfo.endCursor || page.pageInfo.endCursor === after) return "ambiguous"
        after = page.pageInfo.endCursor
      }
    } catch { return "unavailable" }
  }

  async authorizeControl(job: Job, action: "retry" | "cancel", receipt: CommandReceipt): Promise<boolean> {
    if (this.consumedReceipt(receipt.id)) return false
    const context = receipt.context
    if (receipt.action !== action || !context ||
        context.kind === "issue" && context.number !== job.issue.number ||
        context.kind === "pr" && (!job.artifact || context.number !== job.artifact.number)) return false
    const commentID = Number(receipt.id.slice("comment:".length))
    const allowed = (context.kind === "issue" ? this.state.enqueueUsers : this.state.config.delivery.reviewers).map((value) => value.toLowerCase())
    const live = await this.validateCommand(commentID, action, { issueURL: `https://api.github.com/repos/${this.repository}/issues/${context.number}`,
      actorID: receipt.actorID, actor: receipt.actor, at: receipt.at, bodyHash: receipt.bodyHash })
    if (!live || !this.eligibleCommand(live)) return false
    return Boolean(live.user && allowed.includes(live.user.login.toLowerCase()))
  }

  private async reviewRecords(number: number): Promise<Review[]> {
    const [owner, repo] = this.repository.split("/")
    const reviews: Review[] = []
    let after: string | null = null
    for (;;) {
      const result = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({
        reviews: z.object({ nodes: z.array(Review), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }),
      }).nullable() }) }) }).parse(await this.client.api("graphql", { method: "POST", body: {
        query: `query($owner:String!,$repo:String!,$number:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviews(first:100,after:$after){nodes{id state body submittedAt commit{oid} author{login}} pageInfo{hasNextPage endCursor}}}}}`,
        variables: { owner, repo, number, after },
      } }))
      const page = result.data.repository.pullRequest?.reviews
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
    if (!job.artifact || !job.feedback || this.consumedReceipt(job.feedback.id)) return false
    const reviewers = new Set(this.state.config.delivery.reviewers.map((login) => login.toLowerCase()))
    if (job.feedback.contributors?.some((login) => !reviewers.has(login.toLowerCase()))) return false
    return this.authorizePRComment(job, job.feedback.id, "rework", job.feedback)
  }

  async completion(job: Job): Promise<CompletionReceiptValue | undefined> {
    return this.prCompletions.get(job.id)?.find((item) => !job.completionReceipts?.some((receipt) => receipt.id === item.id))
  }

  async authorizeCompletion(job: Job, receipt: CompletionReceiptValue): Promise<boolean> {
    if (this.consumedReceipt(receipt.id)) return false
    return this.authorizePRComment(job, receipt.id, "merge", receipt)
  }

  private async authorizePRComment(job: Job, id: string, action: "rework" | "merge", expected: Feedback | CompletionReceiptValue): Promise<boolean> {
    if (!job.artifact || !id.startsWith("pr-comment:")) return false
    const commentID = Number(id.slice("pr-comment:".length))
    if (!Number.isSafeInteger(commentID) || commentID <= 0) return false
    try {
      const comment = await this.validateCommand(commentID, action, {
        issueURL: `https://api.github.com/repos/${this.repository}/issues/${job.artifact.number}`,
        actorID: expected.actorID ?? "", actor: expected.actor, at: expected.at, bodyHash: expected.bodyHash ?? "",
      })
      if (!comment || !comment.user || !this.eligibleCommand(comment)) return false
      const reviewers = this.state.config.delivery.reviewers.map((login) => login.toLowerCase())
      if (!reviewers.includes(comment.user.login.toLowerCase()) || comment.user.login.toLowerCase() !== expected.actor.toLowerCase() ||
          String(comment.user.id) !== expected.actorID || !expected.bodyHash) return false
      const openedAt = action === "merge" ? job.reviewWindow?.openedAt : (expected as Feedback).windowOpenedAt
      if (!openedAt || action === "merge" && (!job.reviewWindow || expected.windowID !== job.reviewWindow.id) ||
          action === "rework" && (!expected.windowID || !this.afterBoundary(expected.at, openedAt))) return false
      if (action === "merge" && !this.afterBoundary(expected.at, openedAt)) return false
      const timeline = await this.disruptiveTimeline(job, openedAt)
      if (timeline === "changed" || timeline === "ambiguous") return false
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
      if (error instanceof SupersededClaimError) throw error
      if (error instanceof GitHubError) throw githubFailure(error)
      if (error instanceof CommandFailure) throw new ActionError(error.message, isTransientCommandFailure(error))
      throw githubFailure(error)
    }
  }
}
