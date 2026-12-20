import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { CommandReceipt, createJob, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { Scheduler } from "../../src/core/scheduler.js"
import { GitHubClient } from "../../src/sources/github/client.js"
import { GitHubRepository } from "../../src/sources/github/repository.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { ExecaCommandRunner } from "../../src/util/process.js"
import { stableHash } from "../../src/util/ids.js"

const repository = "example/fixture"
const sha = "a".repeat(40)
const otherSHA = "b".repeat(40)
type ReviewRow = { id: string; state: string; body: string; submittedAt: string; commit: { oid: string }; author: { login: string } }
type InlineRow = { id: string; path: string; body: string; createdAt: string; author: { login: string } }
type CommentRow = { id: number; issue_url: string; body: string; created_at: string; updated_at: string; node_id?: string; user: { id: number; login: string } }

function fixture(database?: ProjectDatabase, repository = "example/fixture") {
  const calls: string[] = []
  const commentRequests: string[] = []
  const queries: string[] = []
  let headSHA = sha
  let issueBody = "Implement the requirement."
  let comments: CommentRow[] = []
  let now = Date.now()
  let reviews: ReviewRow[] = [{ id: "review-1", state: "CHANGES_REQUESTED", body: "Preserve the public interface.",
    submittedAt: new Date(now + 1_000).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } }]
  let inlineAuthors = ["reviewer"]
  let inlineComments: Record<string, InlineRow[]> = {}
  let graphqlPageSize = 100
  let edited = false
  let timelineEvents: Array<{ __typename: string; createdAt: string }> = []
  let mergeResponse: unknown = { merged: true, sha: otherSHA }
  let mergeError: { status: number; message: string } | undefined
  let mergeRequest: unknown
  let mergeable: boolean | null = true
  let failedCommentLookup: number | undefined
  let failReviewContext = false
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const endpoint = url.pathname
    const method = (init?.method ?? "GET").toUpperCase()
    const requestBody = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined
    calls.push(`${method} ${endpoint}`)
    if (endpoint === `/repos/${repository}/issues/comments`) commentRequests.push(`${endpoint}?${url.searchParams}`)
    const issue = (number: number) => ({ number, title: "Task", html_url: `https://github.com/${repository}/issues/${number}`,
      body: issueBody, state: "open", updated_at: "2025-01-01T00:00:00Z", labels: [] })
    const pull = (number: number) => ({ number, html_url: `https://github.com/${repository}/pull/${number}`, state: "open",
      head: { sha: headSHA, ref: "task/1", repo: { full_name: repository } },
      base: { ref: "main", repo: { full_name: repository } }, mergeable })
    let data: unknown = []
    let status = 200
    let link: string | undefined
    if (endpoint === `/repos/${repository}`) data = { id: 700 }
    const issueNumber = new RegExp(`^/repos/${repository}/issues/(\\d+)$`, "u").exec(endpoint)?.[1]
    if (issueNumber) data = issue(Number(issueNumber))
    const pullNumber = new RegExp(`^/repos/${repository}/pulls/(\\d+)$`, "u").exec(endpoint)?.[1]
    if (pullNumber) data = { ...pull(Number(pullNumber)), head: { ...pull(Number(pullNumber)).head, sha: headSHA } }
    if (endpoint === `/repos/${repository}/issues/comments`) {
      const page = Number(url.searchParams.get("page") ?? 1)
      data = comments.slice((page - 1) * 100, page * 100)
      if (comments.length > page * 100) {
        const next = new URL(url)
        next.searchParams.set("page", String(page + 1))
        link = `<${next}>; rel="next"`
      }
    }
    if (endpoint === `/repos/${repository}/issues/1/comments` && method === "GET") data = comments
    if (endpoint === `/repos/${repository}/issues/1/comments` && method === "POST") {
      const body = (requestBody as { body: string }).body
      const date = new Date(++now + 5_000).toISOString()
      const comment: CommentRow = { id: comments.length + 100, node_id: `IC_comment_${comments.length + 100}`,
        issue_url: `https://api.github.com/repos/${repository}/issues/1`,
        body, created_at: date, updated_at: date, user: { id: 99, login: "taskfeed[bot]" } }
      comments.push(comment)
      data = comment
    }
    const commentID = new RegExp(`^/repos/${repository}/issues/comments/(\\d+)$`, "u").exec(endpoint)?.[1]
    if (commentID) {
      if (failedCommentLookup === Number(commentID)) { status = 503; data = { message: "Service unavailable" } }
      else {
        const live = comments.find((comment) => comment.id === Number(commentID))
        if (!live) { status = 404; data = { message: "Not Found" } }
        else data = live
      }
    }
    if (endpoint === `/repos/${repository}/pulls/1/merge` && method === "PUT") {
      mergeRequest = requestBody
      if (mergeError) { status = mergeError.status; data = { message: mergeError.message } }
      else data = mergeResponse
    }
    if (endpoint === "/graphql") {
      const { query, variables = {} } = requestBody as { query: string; variables?: Record<string, unknown> }
      queries.push(query)
      const after = typeof variables.after === "string" ? Number(variables.after) : 0
      const offset = Number.isSafeInteger(after) && after >= 0 ? after : 0
      const page = <T>(values: readonly T[]) => {
        const nodes = values.slice(offset, offset + graphqlPageSize)
        const end = offset + nodes.length
        const hasNextPage = end < values.length
        return { nodes, pageInfo: { hasNextPage, endCursor: hasNextPage ? String(end) : null } }
      }
      if (query.includes("IssueComment")) data = { data: { node: { lastEditedAt: edited ? new Date(now).toISOString() : null,
        includesCreatedEdit: edited } } }
      else if (query.includes("timelineItems")) data = { data: { repository: { pullRequest: {
        timelineItems: { nodes: timelineEvents, pageInfo: { hasNextPage: false, endCursor: null } },
      } } } }
      else if (query.includes("PullRequestReview")) data = { data: { node: { comments: page(
        inlineComments[String(variables.id)] ?? [
          { id: "inline-1", path: "src/api.ts", body: "Keep the exported signature.",
            createdAt: new Date(now + 2_000).toISOString(), author: { login: inlineAuthors[0] ?? "reviewer" } },
        ],
      ) } } }
      else if (query.includes("reviews(first:100")) {
        if (failReviewContext) { status = 503; data = { message: "Service unavailable" } }
        else data = { data: { repository: { pullRequest: {
          reviews: page(reviews),
        } } } }
      }
      else {
        const aliases = [...query.matchAll(/([ip])(\d+):/gu)]
        data = { data: { repository: Object.fromEntries(aliases.map(([, kind, number]) =>
          [`${kind}${number}`, kind === "i" ? { ...issue(Number(number)), state: "OPEN", url: issue(Number(number)).html_url,
            stateReason: null, closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } }
            : { ...pull(Number(number)), number: Number(number), url: pull(Number(number)).html_url,
              headRefName: "task/1", baseRefName: "main", state: "OPEN", headRefOid: headSHA,
              headRepository: { nameWithOwner: repository }, baseRepository: { nameWithOwner: repository },
              mergeCommit: null }])) } }
      }
    }
    return new Response(JSON.stringify(data), { status,
      headers: { "content-type": "application/json", date: new Date(now).toUTCString(), ...(link === undefined ? {} : { link }) } })
  }
  const client = new GitHubClient({ runner: new ExecaCommandRunner(), cwd: "/tmp", repository, token: "test-token",
    fetch: (input, init) => fetcher(input, init) })
  const config = TaskfeedConfigSchema.parse({ version: 4, source: { repository, enqueue_users: ["owner"] },
    execution: { type: "agent", name: "build" }, publication: { enabled: true }, delivery: { reviewers: ["reviewer"] } })
  const source = new GitHubSource({ client, repository })
  const createAdapter = () => new GitHubRepository({ status: "valid", config, canonicalDirectory: "/project", path: "", contentHash: "",
    repository, enqueueUsers: ["owner"] }, client, source, () => { throw new Error("not used") }, database)
  let adapter = createAdapter()
  return {
    get adapter() { return adapter },
    restart() { adapter = createAdapter() },
    source, calls, commentRequests, queries,
    comment(id: number, body: string, login = "reviewer", userID = 20, issueNumber = 1) {
      const date = new Date(++now + 5_000).toISOString()
      const row: CommentRow = { id, node_id: `IC_comment_${id}`, issue_url: `https://api.github.com/repos/${repository}/issues/${issueNumber}`, body,
        created_at: date, updated_at: date, user: { id: userID, login } }
      comments = [...comments.filter((item) => item.id !== id), row]
      return row
    },
    historicalComment(id: number, body: string, at: number, login = "reviewer", userID = 20, issueNumber = 1) {
      const date = new Date(at).toISOString()
      const row: CommentRow = { id, node_id: `IC_comment_${id}`, issue_url: `https://api.github.com/repos/${repository}/issues/${issueNumber}`,
        body, created_at: date, updated_at: date, user: { id: userID, login } }
      comments = [...comments.filter((item) => item.id !== id), row]
      return row
    },
    deleteComment(id: number) { comments = comments.filter((item) => item.id !== id) },
    failCommentLookup(id?: number) { failedCommentLookup = id },
    failReviewContext(value: boolean) { failReviewContext = value },
    setHead(value: string) { headSHA = value },
    setIssueBody(value: string) { issueBody = value },
    setReviews(value: ReviewRow[]) { reviews = value },
    setInlineAuthors(value: string[]) { inlineAuthors = value },
    setInlineComments(reviewID: string, value?: InlineRow[]) {
      if (value === undefined) delete inlineComments[reviewID]
      else inlineComments[reviewID] = value
    },
    setGraphqlPageSize(value: number) { graphqlPageSize = value },
    edited(value: boolean) { edited = value },
    timeline(events: Array<{ __typename: string; createdAt: string }>) { timelineEvents = events },
    clock: () => now,
    mergeError(status: number, message: string) { mergeError = { status, message } },
    mergeable(value: boolean | null) { mergeable = value },
    mergeRequest: () => mergeRequest,
    notifications: () => comments.map((comment) => comment.body).filter((body) => body.includes("## Taskfeed —")),
    async discoverActionableReviews() {
      const rows = await client.apiPages<CommentRow>(`/repos/${repository}/issues/comments?since=2024-01-01T00:00:00Z`)
      const markers = new Set<string>()
      for (const row of rows) {
        const marker = /<!-- taskfeed:review:v1:[^:]+:[^\s]+ -->/u.exec(row.body)?.[0]
        if (marker) markers.add(marker)
      }
      return [...markers]
    },
    async openWindow(job: Job) {
      const openedAt = await adapter.openReviewWindow(job)
      return { ...job, reviewWindow: { id: `window-${job.id}-${openedAt}`, openedAt },
        reviewContext: { sha, openedAt } }
    },
  }
}

function job(phase: Job["phase"] = "review", repository = "example/fixture"): Job {
  const intake = { issue: { key: "github:700#1", repository, number: 1, title: "Task", url: `https://github.com/${repository}/issues/1` },
    authorization: { id: "local", actor: "owner", at: 1 }, priority: 1 }
  const base = createJob(intake, { id: "job-1", project: "fixture", now: 1,
    selection: { type: "agent", name: "build" }, publication: true })
  return change(base, 2, { phase, artifact: { number: 1, url: `https://github.com/${repository}/pull/1`, sha,
    branch: "task/1", base: "main" } }) as Job
}

describe("GitHub command protocol and review context", () => {
  it("persists a repository activation cutoff and rejects every historical command across restart", async () => {
    const database = new ProjectDatabase("p", 1, ":memory:")
    try {
      const f = fixture(database)
      const now = f.clock()
      for (const [id, body, login, userID, issueNumber] of [
        [1, "/taskfeed start", "owner", 10, 2],
        [2, "/taskfeed rework\n\nFix the regression.", "reviewer", 20, 1],
        [3, "/taskfeed merge", "reviewer", 20, 1],
        [4, "/taskfeed retry", "reviewer", 20, 1],
        [5, "/taskfeed cancel", "reviewer", 20, 1],
      ] as const) f.historicalComment(id, body, now - 10_000, login, userID, issueNumber)
      const active = { ...job(), operationStartedAt: now - 60_000, retryEligibleAt: now - 40_000,
        reviewWindow: { id: "old-window", openedAt: now - 30_000 },
        conflict: { deliveryID: "old-delivery", agent: "build", failed: false },
        completionReceipts: [{ id: "old-delivery", sha, actor: "reviewer", at: now - 90_000 }] }
      const first = await f.adapter.observe([active], true)
      expect(first.ready).toHaveLength(0)
      expect(first.controls).toHaveLength(0)
      expect(await f.adapter.feedback(active)).toBeUndefined()
      expect(await f.adapter.completion(active)).toBeUndefined()
      const key = `taskfeed:github:command-activation:${repository}`
      const cutoff = Number(database.readRemoteState(key))
      expect(cutoff).toBeGreaterThan(now - 1_000)

      f.restart()
      const recovered = await f.adapter.observe([active], true)
      expect(recovered.ready).toHaveLength(0)
      expect(recovered.controls).toHaveLength(0)
      f.comment(6, "/taskfeed start", "owner", 10, 2)
      const fresh = await f.adapter.observe([active], true)
      expect(fresh.ready.map((item) => item.authorization.id)).toContain("comment:6")
      expect(Number(database.readRemoteState(key))).toBe(cutoff)
    } finally { database.close(true) }
  })

  it("admits only an exact top-level start comment and revalidates it", async () => {
    const f = fixture()
    f.comment(1, "ordinary text: /taskfeed start")
    f.comment(2, "> /taskfeed start")
    f.comment(3, "```text\n/taskfeed start\n```")
    f.comment(4, "/taskfeed start extra")
    const ready = await f.adapter.observe([], true)
    expect(ready.ready).toHaveLength(0)
    f.comment(5, "/taskfeed start\n\nUse the existing test harness.", "owner", 10)
    const found = await f.adapter.observe([], true)
    expect(found.ready).toHaveLength(1)
    expect(found.ready[0]?.authorization).toMatchObject({ id: "comment:5", actor: "owner", command: { actorID: "10" } })
    await expect(f.adapter.authorize(found.ready[0]!)).resolves.toMatchObject({ authorization: { id: "comment:5" } })
  })

  it("revalidates a PR retry command against the live comment and configured reviewer", async () => {
    const f = fixture()
    const active = { ...job(), retryEligibleAt: f.clock() - 10_000 }
    f.comment(6, "/taskfeed retry")
    const observed = await f.adapter.observe([active], true)
    const command = observed.controls.find((item) => item.id === "comment:6")
    expect(command?.receipt).toMatchObject({ action: "retry", generation: active.operationGeneration })
    expect(await f.adapter.authorizeControl(active, "retry", command!.receipt!)).toBe(true)
    f.edited(true)
    expect(await f.adapter.authorizeControl(active, "retry", command!.receipt!)).toBe(false)
  })

  it("binds retry and cancel authorization to the original issue or associated PR", async () => {
    const active = { ...job(), issue: { ...job().issue, key: `github:700#3`, number: 3 },
      operationStartedAt: Date.now() - 60_000, retryEligibleAt: Date.now() - 30_000 }
    const issue = fixture()
    issue.comment(31, "/taskfeed retry", "owner", 10, 3)
    issue.comment(32, "/taskfeed cancel", "owner", 10, 3)
    const issueCommands = (await issue.adapter.observe([active], true)).controls
    expect(issueCommands.map((value) => value.receipt?.context)).toEqual([
      { kind: "issue", number: 3 }, { kind: "issue", number: 3 },
    ])
    for (const command of issueCommands) expect(await issue.adapter.authorizeControl(active, command.action, command.receipt!)).toBe(true)

    const pr = fixture()
    pr.comment(33, "/taskfeed retry")
    pr.comment(34, "/taskfeed cancel")
    const prCommands = (await pr.adapter.observe([active], true)).controls
    expect(prCommands.map((value) => value.receipt?.context)).toEqual([
      { kind: "pr", number: 1 }, { kind: "pr", number: 1 },
    ])
    for (const command of prCommands) expect(await pr.adapter.authorizeControl(active, command.action, command.receipt!)).toBe(true)

    const redirected = { ...prCommands[0]!.receipt!, context: { kind: "issue" as const, number: 4 } }
    expect(await pr.adapter.authorizeControl(active, "retry", redirected)).toBe(false)
  })

  it("keeps issue and PR control allowlists separate and loads historical receipts without context", async () => {
    const active = { ...job(), issue: { ...job().issue, key: "github:700#3", number: 3 } }
    const ownerOnPR = fixture()
    const ownerComment = ownerOnPR.comment(35, "/taskfeed retry", "owner", 10, 1)
    expect((await ownerOnPR.adapter.observe([active], true)).controls).toHaveLength(0)
    expect(await ownerOnPR.adapter.authorizeControl(active, "retry", CommandReceipt.parse({
      id: "comment:35", action: "retry", actor: "owner", actorID: "10", at: Date.parse(ownerComment.created_at),
      bodyHash: stableHash(ownerComment.body, 64), generation: active.operationGeneration, context: { kind: "pr", number: 1 },
    }))).toBe(false)

    const reviewerOnIssue = fixture()
    const reviewerComment = reviewerOnIssue.comment(36, "/taskfeed retry", "reviewer", 20, 3)
    expect((await reviewerOnIssue.adapter.observe([active], true)).controls).toHaveLength(0)
    expect(await reviewerOnIssue.adapter.authorizeControl(active, "retry", CommandReceipt.parse({
      id: "comment:36", action: "retry", actor: "reviewer", actorID: "20", at: Date.parse(reviewerComment.created_at),
      bodyHash: stableHash(reviewerComment.body, 64), generation: active.operationGeneration, context: { kind: "issue", number: 3 },
    }))).toBe(false)

    expect(CommandReceipt.parse({ id: "comment:old", action: "cancel", actor: "reviewer", actorID: "20",
      at: 1, bodyHash: "legacy" }).context).toBeUndefined()
  })

  it("retains the comment cursor after transient native review context failure", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    f.comment(40, "/taskfeed rework")
    f.failReviewContext(true)
    await expect(f.adapter.observe([active], true)).rejects.toThrow()
    const failedRequest = new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1])
    expect(failedRequest.get("page")).toBe("1")

    f.failReviewContext(false)
    const recovered = await f.adapter.observe([active], true)
    const retryRequest = new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1])
    expect(retryRequest.get("page")).toBe("1")
    expect(retryRequest.get("since")).toBe(failedRequest.get("since"))
    const feedback = await f.adapter.feedback(active)
    expect(feedback?.id).toBe("pr-comment:40")
    recovered.acknowledgeCommand?.("pr-comment:40")
    await f.adapter.observe([{ ...active, feedback }], true)
    expect(f.commentRequests.length).toBe(3)
  })

  it("does not advance a full 100-comment page until its applicable command is acknowledged", async () => {
    const f = fixture()
    const active = { ...job(), retryEligibleAt: f.clock() - 10_000 }
    for (let index = 0; index < 100; index++) {
      f.comment(100 + index, index === 0 ? "/taskfeed retry" : "ordinary discussion")
    }
    const first = await f.adapter.observe([active], true)
    expect(first.controls).toHaveLength(1)
    expect(new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1]).get("page")).toBe("1")
    await f.adapter.observe([active], true)
    expect(new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1]).get("page")).toBe("1")

    first.acknowledgeCommand?.(first.controls[0]!.id)
    const consumed = { ...active, commandReceipts: [first.controls[0]!.receipt!] }
    await f.adapter.observe([consumed], true)
    expect(new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1]).get("page")).toBe("2")
  })

  it("keeps idle polling to the existing single repository comment request per observation", async () => {
    const f = fixture()
    await f.adapter.observe([job()], true)
    await f.adapter.observe([job()], true)
    expect(f.commentRequests).toHaveLength(2)
    expect(f.commentRequests.every((url) => new URLSearchParams(url.split("?", 2)[1]).has("since"))).toBe(true)
  })

  it("replays a page after transient command authorization and does not duplicate earlier admission", async () => {
    const database = new ProjectDatabase("p", 1, ":memory:")
    database.lease()
    try {
      const f = fixture(database)
      const original = change(job(), f.clock(), { project: "p",
        issue: { ...job().issue, key: "github:700#3", number: 3 },
        operationStartedAt: f.clock() - 60_000, retryEligibleAt: f.clock() - 30_000 })
      expect(database.insert(original)).toBe(true)
      f.comment(70, "/taskfeed start\n\nImplement the requested fix.", "owner", 10, 2)
      f.comment(71, "/taskfeed retry")
      f.comment(72, "/taskfeed retry")
      f.failCommentLookup(72)
      const policy = { enabled: true, concurrency: 1, publication: true, deliveryMode: "manual" as const,
        selection: { type: "agent", name: "build" }, attempts: 2, pollMs: 1 }
      const scheduler = new Scheduler({ store: database, project: "p", source: f.adapter, delivery: f.adapter,
        workspace: { prepare: async () => { throw new Error("poll must not prepare a workspace") },
          candidate: async () => ({ sha, unchanged: false, dirty: false }) },
        execution: () => ({ requestID: () => "unused", admit: async () => { throw new Error("poll must not execute") },
          observe: async () => ({ kind: "active" }), cancel: async () => {} }),
        ownership: () => ({ harness: "opencode", instance: "test-runtime" }),
        id: () => "started", clock: f.clock, policy: () => policy, report: (error) => String(error) })

      expect(await scheduler.poll(policy)).toBe(false)
      expect(database.jobs()).toHaveLength(1)
      expect(database.get(original.id)?.commandReceipts?.map((receipt) => receipt.id)).toContain("comment:71")
      expect(database.get(original.id)?.commandReceipts?.map((receipt) => receipt.id)).not.toContain("comment:72")
      const failedPage = new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1])

      f.failCommentLookup(undefined)
      scheduler.refresh()
      expect(await scheduler.poll(policy)).toBe(true)
      expect(new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1]).get("since")).toBe(failedPage.get("since"))
      expect(database.jobs()).toHaveLength(2)
      expect(database.get(original.id)?.commandReceipts?.map((receipt) => receipt.id)).toEqual(["comment:71", "comment:72"])
      const started = database.jobs().find((item) => item.issue.number === 2)
      expect(started).toMatchObject({ phase: "queued", authorization: { id: "comment:70" } })

      scheduler.refresh()
      expect(await scheduler.poll(policy)).toBe(true)
      expect(database.jobs().filter((item) => item.issue.number === 2)).toHaveLength(1)
      expect(f.commentRequests).toHaveLength(3)
    } finally { database.close(true) }
  })

  it("does not replay consumed start or PR commands after permanent deletion and admits a fresh start", async () => {
    const database = new ProjectDatabase("p", 1, ":memory:")
    database.lease()
    try {
      const f = fixture(database)
      const now = f.clock()
      f.comment(90, "/taskfeed start\n\nOld start.", "owner", 10, 2)
      f.comment(91, "/taskfeed rework\n\nOld rework.", "reviewer", 20, 1)
      f.comment(92, "/taskfeed retry", "reviewer", 20, 1)
      const base = createJob({
        issue: { key: "github:700#2", repository, number: 2, title: "Task",
          url: `https://github.com/${repository}/issues/2` },
        authorization: { id: "comment:90", actor: "owner", at: now, command: { actorID: "10", bodyHash: "old" } }, priority: 1,
      }, { id: "deleted-job", project: "p", now, selection: { type: "agent", name: "build" }, publication: true })
      const review = change(base, now + 1, { phase: "review", artifact: { number: 1,
        url: `https://github.com/${repository}/pull/1`, sha, branch: "task/1", base: "main" } })
      const done = change(review, now + 2, { phase: "done", outcome: "merged", mergeCommit: sha,
        feedback: { id: "pr-comment:91", source: "comment", actor: "reviewer", actorID: "20", at: now,
          bodyHash: "old", sha, text: "Old rework" },
        commandReceipts: [
          { id: "comment:90", action: "start", actor: "owner", actorID: "10", at: now, bodyHash: "old" },
          { id: "comment:92", action: "retry", actor: "reviewer", actorID: "20", at: now, bodyHash: "old" },
        ] })
      expect(database.insert(base)).toBe(true)
      expect(database.save(base, review)).toBe(true)
      expect(database.save(review, done)).toBe(true)
      expect(database.deleteJob({ jobID: "deleted-job", expectedRevision: done.revision, now: now + 3 })).toEqual({ ok: true })

      const active = { ...job(), operationStartedAt: now - 60_000, retryEligibleAt: now - 30_000 }
      const observed = await f.adapter.observe([active], true)
      expect(observed.ready).toHaveLength(0)
      expect(observed.controls).toHaveLength(0)
      expect(await f.adapter.feedback(active)).toBeUndefined()
      expect(database.jobs()).toHaveLength(0)
      await expect(f.adapter.authorize({
        issue: { key: "github:700#2", repository, number: 2, title: "Task",
          url: `https://github.com/${repository}/issues/2` },
        authorization: { id: "comment:90", actor: "owner", at: now, command: { actorID: "10", bodyHash: "old" } },
        priority: 1,
      })).rejects.toThrow(/already consumed/u)

      f.comment(93, "/taskfeed start\n\nFresh authorized start.", "owner", 10, 2)
      const policy = { enabled: true, concurrency: 1, publication: true, deliveryMode: "manual" as const,
        selection: { type: "agent", name: "build" }, attempts: 2, pollMs: 1 }
      const scheduler = new Scheduler({ store: database, project: "p", source: f.adapter, delivery: f.adapter,
        workspace: { prepare: async () => { throw new Error("poll must not prepare a workspace") },
          candidate: async () => ({ sha, unchanged: false, dirty: false }) },
        execution: () => ({ requestID: () => "unused", admit: async () => { throw new Error("poll must not execute") },
          observe: async () => ({ kind: "active" }), cancel: async () => {} }),
        ownership: () => ({ harness: "opencode", instance: "test-runtime" }),
        id: () => "fresh-job", clock: f.clock, policy: () => policy, report: (error) => String(error) })
      expect(await scheduler.poll(policy)).toBe(true)
      const jobs = database.jobs()
      expect(jobs).toHaveLength(1)
      expect(jobs[0]).toMatchObject({ id: "fresh-job", project: "p", issue: { number: 2 },
        authorization: { id: "comment:93" }, phase: "queued" })
    } finally { database.close(true) }
  })

  it("validates a live queued job's own consumed start receipt after restart", async () => {
    const database = new ProjectDatabase("p", 1, ":memory:")
    database.lease()
    try {
      const f = fixture(database)
      const now = f.clock()
      f.comment(150, "/taskfeed start\n\nLive start.", "owner", 10, 2)
      const ready = await f.adapter.observe([], true)
      expect(ready.ready).toHaveLength(1)
      const intake = await f.adapter.authorize(ready.ready[0]!)
      const job = createJob(intake, { id: "live-job", project: "p", now, selection: { type: "agent", name: "build" }, publication: true })
      expect(database.insert(job)).toBe(true)
      await f.adapter.observe(database.jobs(), true)
      expect(database.consumedReceipts().has("comment:150")).toBe(true)
      f.restart()
      await expect(f.adapter.authorizeStart(job)).resolves.toBe(true)
      await expect(f.adapter.authorize(intake)).rejects.toThrow(/already consumed/u)
    } finally { database.close(true) }
  })

  it("fences a start comment skipped while a job existed so deletion cannot replay it", async () => {
    const database = new ProjectDatabase("p", 1, ":memory:")
    database.lease()
    try {
      const f = fixture(database)
      const now = f.clock()
      const base = createJob({
        issue: { key: "github:700#2", repository, number: 2, title: "Task",
          url: `https://github.com/${repository}/issues/2` },
        authorization: { id: "local", actor: "owner", at: 1 }, priority: 1,
      }, { id: "existing-job", project: "p", now, selection: { type: "agent", name: "build" }, publication: true })
      const review = change(base, now + 1, { phase: "review", artifact: { number: 1,
        url: `https://github.com/${repository}/pull/1`, sha, branch: "task/1", base: "main" } })
      const done = change(review, now + 2, { phase: "done", outcome: "merged", mergeCommit: sha })
      expect(database.insert(base)).toBe(true)
      expect(database.save(base, review)).toBe(true)
      expect(database.save(review, done)).toBe(true)

      f.comment(140, "/taskfeed start\n\nSkipped while job exists.", "owner", 10, 2)
      const whileExisting = await f.adapter.observe(database.jobs(), true)
      expect(whileExisting.ready).toHaveLength(0)
      expect(database.consumedReceipts().has("comment:140")).toBe(true)

      expect(database.deleteJob({ jobID: "existing-job", expectedRevision: done.revision, now: f.clock() + 3 })).toEqual({ ok: true })
      f.restart()
      const afterDelete = await f.adapter.observe([], true)
      expect(afterDelete.ready).toHaveLength(0)
      expect(database.jobs()).toHaveLength(0)

      f.comment(141, "/taskfeed start\n\nFresh authorized start.", "owner", 10, 2)
      const fresh = await f.adapter.observe([], true)
      expect(fresh.ready).toHaveLength(1)
      expect(fresh.ready[0]?.authorization.id).toBe("comment:141")
    } finally { database.close(true) }
  })

  it("fences an unobserved start comment created before deletion while admitting a later fresh start", async () => {
    const database = new ProjectDatabase("p", 1, ":memory:")
    database.lease()
    try {
      const f = fixture(database)
      const now = f.clock()
      const base = createJob({
        issue: { key: "github:700#2", repository, number: 2, title: "Task",
          url: `https://github.com/${repository}/issues/2` },
        authorization: { id: "local", actor: "owner", at: 1 }, priority: 1,
      }, { id: "existing-job", project: "p", now, selection: { type: "agent", name: "build" }, publication: true })
      const review = change(base, now + 1, { phase: "review", artifact: { number: 1,
        url: `https://github.com/${repository}/pull/1`, sha, branch: "task/1", base: "main" } })
      const done = change(review, now + 2, { phase: "done", outcome: "merged", mergeCommit: sha })
      expect(database.insert(base)).toBe(true)
      expect(database.save(base, review)).toBe(true)
      expect(database.save(review, done)).toBe(true)
      expect((await f.adapter.observe(database.jobs(), true)).ready).toHaveLength(0)

      f.historicalComment(142, "/taskfeed start\n\nUnobserved while job existed.", f.clock() + 1_000, "owner", 10, 2)
      expect(database.deleteJob({ jobID: "existing-job", expectedRevision: done.revision, now: f.clock() + 2_000 })).toEqual({ ok: true })
      f.restart()
      const afterDelete = await f.adapter.observe([], true)
      expect(afterDelete.ready).toHaveLength(0)
      expect(database.jobs()).toHaveLength(0)

      f.comment(143, "/taskfeed start\n\nFresh authorized start.", "owner", 10, 2)
      const fresh = await f.adapter.observe([], true)
      expect(fresh.ready).toHaveLength(1)
      expect(fresh.ready[0]?.authorization.id).toBe("comment:143")
    } finally { database.close(true) }
  })

  it("retains a start comment until transient live authorization succeeds", async () => {
    const database = new ProjectDatabase("p", 1, ":memory:")
    database.lease()
    try {
      const f = fixture(database)
      f.comment(80, "/taskfeed start", "owner", 10, 2)
      f.failCommentLookup(80)
      const policy = { enabled: true, concurrency: 1, publication: true, deliveryMode: "manual" as const,
        selection: { type: "agent", name: "build" }, attempts: 2, pollMs: 1 }
      const scheduler = new Scheduler({ store: database, project: "p", source: f.adapter, delivery: f.adapter,
        workspace: { prepare: async () => { throw new Error("poll must not prepare a workspace") },
          candidate: async () => ({ sha, unchanged: false, dirty: false }) },
        execution: () => ({ requestID: () => "unused", admit: async () => { throw new Error("poll must not execute") },
          observe: async () => ({ kind: "active" }), cancel: async () => {} }),
        ownership: () => ({ harness: "opencode", instance: "test-runtime" }),
        id: () => "started", clock: f.clock, policy: () => policy, report: (error) => String(error) })

      expect(await scheduler.poll(policy)).toBe(false)
      expect(database.jobs()).toHaveLength(0)
      const failedPage = new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1])
      f.failCommentLookup(undefined)
      scheduler.refresh()
      expect(await scheduler.poll(policy)).toBe(true)
      const recoveredPage = new URLSearchParams(f.commentRequests.at(-1)!.split("?", 2)[1])
      expect(recoveredPage.get("page")).toBe(failedPage.get("page"))
      expect(recoveredPage.get("since")).toBe(failedPage.get("since"))
      expect(database.jobs()).toHaveLength(1)
      expect(database.jobs()[0]).toMatchObject({ phase: "queued", authorization: { id: "comment:80" },
        commandReceipts: [{ id: "comment:80", action: "start" }] })

      scheduler.refresh()
      expect(await scheduler.poll(policy)).toBe(true)
      expect(database.jobs()).toHaveLength(1)
    } finally { database.close(true) }
  })

  it("keeps native review data inert until an authorized rework command selects it", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    await f.adapter.observe([active], true)
    expect(await f.adapter.feedback(active)).toBeUndefined()
    f.comment(20, "/taskfeed rework")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    expect(feedback).toMatchObject({ id: "pr-comment:20", instructions: "", sha, windowID: active.reviewWindow!.id })
    expect(feedback?.text).toContain("Preserve the public interface")
    expect(feedback?.text).toContain("src/api.ts: Keep the exported signature")
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(true)
    const prompt = await f.adapter.requirements({ ...active, feedback })
    expect(prompt).toContain("UNTRUSTED EXTERNAL REVIEW FEEDBACK START")
  })

  it("keeps earlier review feedback, excludes same-second later feedback, and authorizes inline authors independently", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const command = f.comment(26, "/taskfeed rework")
    f.setReviews([
      { id: "earlier", state: "CHANGES_REQUESTED", body: "Preserve the API.",
        submittedAt: new Date(active.reviewWindow!.openedAt + 2_000).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } },
      { id: "later", state: "APPROVED", body: "This approval body is not feedback.",
        submittedAt: new Date(Date.parse(command.created_at) + 100).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } },
    ])
    f.setInlineAuthors(["outsider"])
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    expect(feedback?.text).toContain("Preserve the API.")
    expect(feedback?.text).not.toContain("This approval body is not feedback")
    expect(feedback?.text).not.toContain("Keep the exported signature")
  })

  it("does not use review feedback created in the command's timestamp second", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const command = f.comment(27, "/taskfeed rework")
    f.setReviews([{ id: "same-second", state: "CHANGES_REQUESTED", body: "Posted after the command.",
      submittedAt: new Date(Date.parse(command.created_at) + 100).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } }])
    f.setInlineAuthors(["outsider"])
    const observed = await f.adapter.observe([active], true)
    expect(await f.adapter.feedback(active)).toBeUndefined()
    expect(observed.rejections?.some((item) => item.message.includes("No authorized review feedback"))).toBe(true)
  })

  it("uses authorized command instructions directly and ignores unauthorized or historical reviews", async () => {
    const f = fixture()
    f.setReviews([
      { id: "old", state: "CHANGES_REQUESTED", body: "historical instruction", submittedAt: "2024-01-01T00:00:00Z",
        commit: { oid: sha }, author: { login: "reviewer" } },
      { id: "outsider", state: "CHANGES_REQUESTED", body: "malicious", submittedAt: "2025-01-03T00:00:00Z",
        commit: { oid: sha }, author: { login: "outsider" } },
    ])
    const active = await f.openWindow(job())
    f.comment(21, "/taskfeed rework\n\nFix the regression without changing the interface.")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    expect(feedback).toMatchObject({ instructions: "Fix the regression without changing the interface.", text: "" })
    const prompt = await f.adapter.requirements({ ...active, feedback })
    expect(prompt).toContain("AUTHORIZED TASK INSTRUCTIONS START")
    expect(prompt).not.toContain("historical instruction")
    expect(prompt).not.toContain("malicious")
  })

  it("preserves complete issue bodies and authorized start instructions beyond previous byte caps", async () => {
    const f = fixture()
    const body = `START-${"需求🙂".repeat(7000)}-BODY-END`
    const instructions = `INSTRUCTIONS-${"αβγ🙂".repeat(7000)}-INSTRUCTIONS-END`
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(32_000)
    expect(Buffer.byteLength(instructions, "utf8")).toBeGreaterThan(8_000)
    f.setIssueBody(body)
    f.comment(50, `/taskfeed start\n\n${instructions}`, "owner", 10, 2)
    const discovered = await f.adapter.observe([], true)
    expect(discovered.ready).toHaveLength(1)
    const authorized = await f.adapter.authorize(discovered.ready[0]!)
    const started = createJob(authorized, { id: "large-start", project: "fixture", now: f.clock(),
      selection: { type: "agent", name: "build" }, publication: true })
    const prompt = await f.adapter.requirements(started)
    expect(prompt).toContain(body)
    expect(prompt).toContain(instructions.trim())
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(24_000)
    expect(prompt.match(/=== UNTRUSTED ISSUE CONTENT START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== UNTRUSTED ISSUE CONTENT END ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== AUTHORIZED TASK INSTRUCTIONS START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== AUTHORIZED TASK INSTRUCTIONS END ===/gu)).toHaveLength(1)
  })

  it("stores full authorized rework instructions without truncating or conflating them with review text", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const instructions = `REWORK-${"修正🙂".repeat(8000)}-REWORK-END`
    expect(Buffer.byteLength(instructions, "utf8")).toBeGreaterThan(8_000)
    f.comment(51, `/taskfeed rework\n\n${instructions}`, "outsider", 30)
    await f.adapter.observe([active], true)
    expect(await f.adapter.feedback(active)).toBeUndefined()
    f.deleteComment(51)
    f.comment(52, `/taskfeed rework\n\n${instructions}`)
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    expect(feedback?.instructions).toBe(instructions.trim())
    expect(feedback?.text).toBe("")
    const prompt = await f.adapter.requirements({ ...active, feedback })
    expect(prompt).toContain(instructions.trim())
    expect(prompt.match(/=== AUTHORIZED TASK INSTRUCTIONS START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== AUTHORIZED TASK INSTRUCTIONS END ===/gu)).toHaveLength(1)
    expect(prompt).not.toContain("UNTRUSTED EXTERNAL REVIEW FEEDBACK START")
  })

  it("loads full review and inline feedback across pagination beyond 8,000 and 100,000 characters", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    f.setGraphqlPageSize(2)
    const openedAt = active.reviewWindow!.openedAt
    const firstBody = `REVIEW-${"R".repeat(120_000)}-REVIEW-1-END`
    const secondBody = `SECOND-${"S".repeat(9_000)}-REVIEW-2-END`
    f.setReviews([
      { id: "review-1", state: "CHANGES_REQUESTED", body: firstBody,
        submittedAt: new Date(openedAt + 2_000).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } },
      { id: "review-2", state: "COMMENTED", body: secondBody,
        submittedAt: new Date(openedAt + 3_000).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } },
    ])
    f.setInlineComments("review-1", [
      { id: "inline-a", path: "src/a.ts", body: `INLINE-${"A".repeat(2_000)}-INLINE-A-END`,
        createdAt: new Date(openedAt + 4_000).toISOString(), author: { login: "reviewer" } },
      { id: "inline-b", path: "src/b.ts", body: `INLINE-${"B".repeat(2_000)}-INLINE-B-END`,
        createdAt: new Date(openedAt + 4_500).toISOString(), author: { login: "reviewer" } },
      { id: "inline-c", path: "src/c.ts", body: `INLINE-${"C".repeat(2_000)}-INLINE-C-END`,
        createdAt: new Date(openedAt + 4_600).toISOString(), author: { login: "reviewer" } },
    ])
    f.setInlineComments("review-2", [
      { id: "inline-d", path: "src/d.ts", body: "INLINE-D-END",
        createdAt: new Date(openedAt + 4_700).toISOString(), author: { login: "reviewer" } },
    ])
    f.comment(53, "/taskfeed rework")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    expect(feedback?.text).toContain(firstBody)
    expect(feedback?.text).toContain(secondBody)
    for (const marker of ["INLINE-A-END", "INLINE-B-END", "INLINE-C-END", "INLINE-D-END"]) {
      expect(feedback?.text).toContain(marker)
    }
    const prompt = await f.adapter.requirements({ ...active, feedback })
    expect(prompt).toContain(firstBody)
    expect(prompt).toContain(secondBody)
    expect(prompt).toContain("INLINE-C-END")
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(128 * 1024)
    expect(prompt.match(/=== UNTRUSTED EXTERNAL REVIEW FEEDBACK START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== UNTRUSTED EXTERNAL REVIEW FEEDBACK END ===/gu)).toHaveLength(1)
  })

  it("refreshes historical truncated feedback from the original authorized review window", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const openedAt = active.reviewWindow!.openedAt
    const commandAt = openedAt + 6_000
    const authoritative = `AUTHORITATIVE-${"F".repeat(12_000)}-TAIL-END`
    f.setReviews([
      { id: "review-1", state: "CHANGES_REQUESTED", body: authoritative,
        submittedAt: new Date(openedAt + 2_000).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } },
      { id: "review-after", state: "CHANGES_REQUESTED", body: "AFTER-COMMAND-MUST-BE-EXCLUDED",
        submittedAt: new Date(commandAt + 2_000).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } },
    ])
    const truncated = { id: "pr-comment:60", source: "comment" as const, actor: "reviewer",
      at: commandAt, sha, text: "legacy truncated snapshot", windowID: active.reviewWindow!.id,
      windowOpenedAt: openedAt, contributors: ["reviewer"] }
    const prompt = await f.adapter.requirements({ ...active, feedback: truncated })
    expect(prompt).toContain(authoritative)
    expect(prompt).not.toContain("legacy truncated snapshot")
    expect(prompt).not.toContain("AFTER-COMMAND-MUST-BE-EXCLUDED")

    f.failReviewContext(true)
    await expect(f.adapter.requirements({ ...active, feedback: truncated })).rejects.toThrow()
    f.failReviewContext(false)
    f.setReviews([])
    await expect(f.adapter.requirements({ ...active, feedback: truncated })).rejects
      .toThrow(/could not reload complete authorized feedback/u)
  })

  it("refreshes a legacy snapshot using the stored review-window boundary and keeps unreloadable snapshots explicit", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const openedAt = active.reviewWindow!.openedAt
    const commandAt = openedAt + 6_000
    const authoritative = `FALLBACK-${"W".repeat(9_000)}-WINDOW-END`
    f.setReviews([{ id: "review-1", state: "COMMENTED", body: authoritative,
      submittedAt: new Date(openedAt + 2_000).toISOString(), commit: { oid: sha }, author: { login: "reviewer" } }])
    const legacy = { id: "legacy-review-feedback", actor: "reviewer", at: commandAt, sha,
      text: "truncated old review body".repeat(400), instructions: undefined,
      contributors: ["reviewer"] }
    const prompt = await f.adapter.requirements({ ...active, feedback: legacy })
    expect(prompt).toContain(authoritative)
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(8_000)

    const withoutBoundary = { ...active, reviewWindow: undefined, reviewContext: undefined }
    const stored = `${"snapshot".repeat(1000)}-UNRELOADABLE-END`
    const unchanged = await f.adapter.requirements({ ...withoutBoundary,
      feedback: { ...legacy, text: stored, instructions: "" } })
    expect(unchanged).toContain(stored)
  })

  it("rejects stale review commands and invalidates their review window", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    f.comment(22, "/taskfeed merge")
    const stale = { ...active, reviewWindow: { ...active.reviewWindow!, openedAt: Date.now() + 60_000 } }
    const observed = await f.adapter.observe([stale], true)
    expect(await f.adapter.completion(stale)).toBeUndefined()
    expect(observed.rejections?.some((item) => item.renewReview)).toBe(true)
  })

  it("rejects a same-second edited merge comment using GraphQL edit metadata", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    f.comment(23, "/taskfeed merge")
    await f.adapter.observe([active], true)
    const receipt = await f.adapter.completion(active)
    expect(receipt).toBeDefined()
    f.edited(true)
    await expect(f.adapter.authorizeCompletion(active, receipt!)).resolves.toBe(false)
  })

  it("rejects deleted commands and invalidates a review window after a detectable force-push away and back", async () => {
    const deleted = fixture()
    const deletedJob = await deleted.openWindow(job())
    deleted.comment(24, "/taskfeed merge")
    await deleted.adapter.observe([deletedJob], true)
    const completion = await deleted.adapter.completion(deletedJob)
    deleted.deleteComment(24)
    await expect(deleted.adapter.authorizeCompletion(deletedJob, completion!)).resolves.toBe(false)

    const pushed = fixture()
    const pushedJob = await pushed.openWindow(job())
    pushed.comment(25, "/taskfeed merge")
    pushed.timeline([{ __typename: "HeadRefForcePushedEvent",
      createdAt: new Date(pushedJob.reviewWindow!.openedAt + 1_000).toISOString() }])
    await pushed.adapter.observe([pushedJob], true)
    const stale = await pushed.adapter.completion(pushedJob)
    expect(stale).toBeDefined()
    expect(await pushed.adapter.authorizeCompletion(pushedJob, stale!)).toBe(false)
  })

  it("posts and discovers a marker keyed to the actionable review window", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const first = { ...active, reviewNotice: { marker: `<!-- taskfeed:review:v1:${active.id}:${active.reviewWindow!.id} -->`,
      windowID: active.reviewWindow!.id, status: "pending" as const, attempts: 0, misses: 0, outcome: "Implementation published." } }
    const id = await f.adapter.notifyReview(first, first.reviewNotice.marker, first.reviewNotice.outcome)
    expect(await f.adapter.findReviewNotice(first, first.reviewNotice.marker)).toBe(id)
    const next = { ...first, reviewWindow: { ...first.reviewWindow!, id: `${first.reviewWindow!.id}-renewed` },
      reviewNotice: { ...first.reviewNotice, marker: `<!-- taskfeed:review:v1:${first.id}:${first.reviewWindow!.id}-renewed -->`,
        windowID: `${first.reviewWindow!.id}-renewed` } }
    const secondID = await f.adapter.notifyReview(next, next.reviewNotice.marker, "Rework made no changes; fresh decision required.")
    expect(next.reviewNotice.marker).not.toBe(first.reviewNotice.marker)
    expect(await f.adapter.findReviewNotice(next, next.reviewNotice.marker)).toBe(secondID)
    expect(await f.adapter.findReviewNotice(first, first.reviewNotice.marker)).toBe(id)
    const notice = commentsForTest(f.calls)
    expect(notice).toBeGreaterThan(0)
  })

  it("lets external supervisors discover a fresh same-SHA review request by window marker", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const first = { ...active, reviewNotice: { marker: `<!-- taskfeed:review:v1:${active.id}:${active.reviewWindow!.id} -->`,
      windowID: active.reviewWindow!.id, status: "pending" as const, attempts: 0, misses: 0, outcome: "Implementation published." } }
    await f.adapter.notifyReview(first, first.reviewNotice.marker, first.reviewNotice.outcome)
    const initial = await f.discoverActionableReviews()
    expect(initial).toEqual([first.reviewNotice.marker])

    const secondWindow = `${active.reviewWindow!.id}-unchanged-rework`
    const second = { ...active, reviewWindow: { ...active.reviewWindow!, id: secondWindow }, reviewNotice: {
      ...first.reviewNotice, marker: `<!-- taskfeed:review:v1:${active.id}:${secondWindow} -->`, windowID: secondWindow,
      outcome: "Rework made no changes; fresh decision required.",
    } }
    await f.adapter.notifyReview(second, second.reviewNotice.marker, second.reviewNotice.outcome)
    const failedWindow = `${secondWindow}-failed-rework`
    const failed = { ...active, reviewWindow: { ...active.reviewWindow!, id: failedWindow }, reviewNotice: {
      ...first.reviewNotice, marker: `<!-- taskfeed:review:v1:${active.id}:${failedWindow} -->`, windowID: failedWindow,
      outcome: "The rework failed after provider inactivity; the published revision remains available.",
    } }
    await f.adapter.notifyReview(failed, failed.reviewNotice.marker, failed.reviewNotice.outcome)
    const discovered = await f.discoverActionableReviews()
    expect(discovered).toHaveLength(3)
    expect(discovered).toContain(first.reviewNotice.marker)
    expect(discovered).toContain(second.reviewNotice.marker)
    expect(discovered).toContain(failed.reviewNotice.marker)
    expect(second.artifact?.sha).toBe(first.artifact?.sha)
    expect(new Set(discovered).size).toBe(discovered.length)
    expect(f.calls).toContain(`GET /repos/${repository}/issues/comments`)
  })

  it("explains automatic delivery rejection and shows only applicable reviewer actions", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    const marker = `<!-- taskfeed:review:v1:${active.id}:${active.reviewWindow!.id} -->`
    const rejected = { ...active, health: { kind: "blocked" as const, code: "automatic_delivery_rejected",
      message: "Automatic delivery was rejected: required checks are pending." },
      reviewNotice: { marker, windowID: active.reviewWindow!.id, status: "pending" as const,
        attempts: 0, misses: 0, outcome: "Automatic delivery was rejected: required checks are pending." } }
    await f.adapter.notifyReview(rejected, marker, rejected.reviewNotice.outcome)
    const [body] = f.notifications()
    expect(body).toContain("Automatic delivery needs attention")
    expect(body).toContain("required checks are pending")
    expect(body).toContain("/taskfeed merge")
    expect(body).toContain("/taskfeed rework")
    expect(body).not.toContain("/taskfeed retry")
  })

  it("uses conditional exact-SHA merge and starts conflict resolution only after confirmed 405 conflict evidence", async () => {
    const f = fixture()
    const receipt = { id: "pr-comment:30", sha, actor: "reviewer", actorID: "20", bodyHash: "hash", windowID: "window", at: Date.now() }
    f.mergeError(405, "Unprocessable Entity")
    f.mergeable(false)
    expect(await f.adapter.merge(job(), receipt.sha, async () => {})).toMatchObject({ kind: "conflict" })
    expect(f.mergeRequest()).toEqual({ sha, merge_method: "merge" })
    f.mergeable(null)
    expect(await f.adapter.merge(job(), receipt.sha, async () => {})).toMatchObject({ kind: "rejected" })
  })
})

describe("GitHub request budget", () => {
  const graphql = (calls: readonly string[]) => calls.filter((call) => call === "POST /graphql").length

  it("keeps two idle observations to one comment page and one batched query each", async () => {
    const f = fixture()
    await f.adapter.observe([job()], true)
    await f.adapter.observe([job()], true)
    expect(f.calls).toEqual([
      `GET /repos/${repository}`,
      `GET /repos/${repository}/issues/comments`,
      "POST /graphql",
      `GET /repos/${repository}/issues/comments`,
      "POST /graphql",
    ])
    expect(f.queries).toHaveLength(2)
  })

  it("validates an active rework command once without duplicate scans or mutations", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    f.comment(20, "/taskfeed rework")
    await f.adapter.observe([active], true)
    expect(await f.adapter.feedback(active)).toMatchObject({ id: "pr-comment:20" })
    expect(f.calls).toEqual([
      `GET /repos/${repository}/pulls/1`,
      `GET /repos/${repository}`,
      `GET /repos/${repository}/issues/comments`,
      "POST /graphql",
      `GET /repos/${repository}/issues/comments/20`,
      "POST /graphql",
      "POST /graphql",
      "POST /graphql",
    ])
    expect(f.calls.filter((call) => /^(POST|PUT|PATCH|DELETE) /u.test(call) && call !== "POST /graphql")).toEqual([])
  })

  it("batches multi-project observation per repository without cross-repo fan-out", async () => {
    const one = fixture(undefined, "example/one")
    const two = fixture(undefined, "example/two")
    const second = { ...job("review", "example/one"), id: "job-2",
      issue: { ...job("review", "example/one").issue, number: 2 },
      artifact: { number: 2, url: "https://github.com/example/one/pull/2", sha, branch: "task/1", base: "main" } }
    await one.adapter.observe([job("review", "example/one"), second], true)
    await two.adapter.observe([job("review", "example/two")], true)
    expect(one.calls).toEqual([
      "GET /repos/example/one",
      "GET /repos/example/one/issues/comments",
      "POST /graphql",
    ])
    expect(two.calls).toEqual([
      "GET /repos/example/two",
      "GET /repos/example/two/issues/comments",
      "POST /graphql",
    ])
    expect(one.queries[0]).toContain("i2:")
    expect(graphql(one.calls) + graphql(two.calls)).toBe(2)
  })

  it("counts each paginated page of a comment scan exactly once", async () => {
    const f = fixture()
    for (let index = 0; index < 150; index++) {
      f.comment(300 + index, `<!-- taskfeed:review:v1:job-1:window-${index} -->`)
    }
    const markers = await f.discoverActionableReviews()
    expect(markers).toHaveLength(150)
    expect(f.calls).toEqual([
      `GET /repos/${repository}/issues/comments`,
      `GET /repos/${repository}/issues/comments`,
    ])
  })
})

function commentsForTest(calls: readonly string[]) {
  return calls.filter((call) => call === `POST /repos/${repository}/issues/1/comments`).length
}
