import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { createJob, type Job } from "../../src/core/job.js"
import { GitHubClient, type GitHubTransport } from "../../src/sources/github/client.js"
import { GitHubRepository } from "../../src/sources/github/repository.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { NodeCommandRunner } from "../../src/util/process.js"

const repository = "example/fixture"
const sha = "a".repeat(40)
const otherSHA = "b".repeat(40)
type ReviewRow = { id: string; state: string; body: string; submittedAt: string; commit: { oid: string }; author: { login: string } }
type CommentRow = { id: number; issue_url: string; body: string; created_at: string; updated_at: string; node_id?: string; user: { id: number; login: string } }

function fixture() {
  const calls: string[] = []
  const queries: string[] = []
  let headSHA = sha
  let comments: CommentRow[] = []
  let reviews: ReviewRow[] = [{ id: "review-1", state: "CHANGES_REQUESTED", body: "Preserve the public interface.",
    submittedAt: "2025-01-02T00:00:00Z", commit: { oid: sha }, author: { login: "reviewer" } }]
  let mergeResponse: unknown = { merged: true, sha: otherSHA }
  let mergeError: { status: number; message: string } | undefined
  let mergeRequest: unknown
  let mergeable: boolean | null = true
  let now = Date.now()
  const transport: GitHubTransport = { async request<T>(request: Parameters<GitHubTransport["request"]>[0]) {
    const endpoint = request.endpoint
    calls.push(`${request.method} ${endpoint.split("?")[0]}`)
    const issue = (number: number) => ({ number, title: "Task", html_url: `https://github.com/${repository}/issues/${number}`,
      body: "Implement the requirement.", state: "open", updated_at: "2025-01-01T00:00:00Z", labels: [] })
    const pull = (number: number) => ({ number, html_url: `https://github.com/${repository}/pull/${number}`, state: "open",
      head: { sha: headSHA, ref: "task/1", repo: { full_name: repository } },
      base: { ref: "main", repo: { full_name: repository } }, mergeable })
    let data: unknown = []
    if (endpoint === `/repos/${repository}`) data = { id: 700 }
    if (endpoint === `/repos/${repository}/issues/1`) data = issue(1)
    if (endpoint === `/repos/${repository}/pulls/1`) data = pull(1)
    if (endpoint.startsWith(`/repos/${repository}/issues/comments?`)) data = comments
    if (endpoint.startsWith(`/repos/${repository}/issues/1/comments?`) && request.method === "GET") data = comments
    if (endpoint === `/repos/${repository}/issues/1/comments` && request.method === "POST") {
      const body = (request.body as { body: string }).body
      const date = new Date(++now + 5_000).toISOString()
      const comment: CommentRow = { id: comments.length + 100, issue_url: `https://api.github.com/repos/${repository}/issues/1`,
        body, created_at: date, updated_at: date, user: { id: 99, login: "taskfeed[bot]" } }
      comments.push(comment)
      data = comment
    }
    const commentID = new RegExp(`^/repos/${repository}/issues/comments/(\\d+)$`, "u").exec(endpoint)?.[1]
    if (commentID) data = comments.find((comment) => comment.id === Number(commentID))
    if (endpoint === `/repos/${repository}/pulls/1/merge` && request.method === "PUT") {
      mergeRequest = request.body
      if (mergeError) throw Object.assign(new Error(mergeError.message), { status: mergeError.status })
      data = mergeResponse
    }
    if (endpoint === "/graphql") {
      const { query } = request.body as { query: string }
      queries.push(query)
      if (query.includes("PullRequestReview")) data = { data: { node: { comments: { nodes: [
        { path: "src/api.ts", body: "Keep the exported signature." },
      ] } } } }
      else if (query.includes("latestOpinionatedReviews")) data = { data: { repository: { pullRequest: {
        latestOpinionatedReviews: { nodes: reviews, pageInfo: { hasNextPage: false, endCursor: null } },
      } } } }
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
    return { data: data as T, headers: { date: new Date(now).toUTCString() }, status: 200 }
  } }
  const client = new GitHubClient({ runner: new NodeCommandRunner(), cwd: "/tmp", repository, transport })
  const config = TaskfeedConfigSchema.parse({ version: 4, source: { repository, enqueue_users: ["owner"] },
    execution: { type: "agent", name: "build" }, publication: { enabled: true }, delivery: { reviewers: ["reviewer"] } })
  const source = new GitHubSource({ client, repository })
  const adapter = new GitHubRepository({ status: "valid", config, canonicalDirectory: "/project", path: "", contentHash: "",
    repository, enqueueUsers: ["owner"] }, client, source, () => { throw new Error("not used") })
  return {
    adapter, source, calls, queries,
    comment(id: number, body: string, login = "reviewer", userID = 20) {
      const date = new Date(++now + 5_000).toISOString()
      const row: CommentRow = { id, issue_url: `https://api.github.com/repos/${repository}/issues/1`, body,
        created_at: date, updated_at: date, user: { id: userID, login } }
      comments = [...comments.filter((item) => item.id !== id), row]
      return row
    },
    setHead(value: string) { headSHA = value },
    setReviews(value: ReviewRow[]) { reviews = value },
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
        reviewContext: { sha, openedAt: Date.parse("2024-12-01T00:00:00Z") } }
    },
  }
}

function job(phase: Job["phase"] = "review"): Job {
  const intake = { issue: { key: "github:700#1", repository, number: 1, title: "Task", url: `https://github.com/${repository}/issues/1` },
    authorization: { id: "local", actor: "owner", at: 1 }, priority: 1 }
  const base = createJob(intake, { id: "job-1", project: "fixture", now: 1,
    selection: { type: "agent", name: "build" }, publication: true })
  return { ...base, phase, artifact: { number: 1, url: `https://github.com/${repository}/pull/1`, sha,
    branch: "task/1", base: "main" } }
}

describe("GitHub command protocol and review context", () => {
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

  it("rejects stale review commands and invalidates their review window", async () => {
    const f = fixture()
    const active = await f.openWindow(job())
    f.comment(22, "/taskfeed merge")
    const stale = { ...active, reviewWindow: { ...active.reviewWindow!, openedAt: Date.now() + 60_000 } }
    const observed = await f.adapter.observe([stale], true)
    expect(await f.adapter.completion(stale)).toBeUndefined()
    expect(observed.rejections?.some((item) => item.renewReview)).toBe(true)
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

function commentsForTest(calls: readonly string[]) {
  return calls.filter((call) => call === `POST /repos/${repository}/issues/1/comments`).length
}
