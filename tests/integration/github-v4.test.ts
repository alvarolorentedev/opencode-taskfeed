import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { createJob, type Job } from "../../src/core/job.js"
import { GitHubClient, type GitHubTransport } from "../../src/sources/github/client.js"
import { GitHubRepository } from "../../src/sources/github/repository.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { NodeCommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"

const repository = "example/fixture"
const sha = "a".repeat(40)
const oldSHA = "b".repeat(40)
type ReviewRow = { id: string; state: string; body: string; submittedAt: string; commit: { oid: string }; author: { login: string } }

function fixture() {
  const calls: string[] = []
  let headSHA = sha
  let reviewRows: ReviewRow[] = [{ id: "native-review", state: "CHANGES_REQUESTED", body: "Improve the test",
    submittedAt: "2025-01-01T00:00:00Z", commit: { oid: sha }, author: { login: "reviewer" } }]
  let prState = "OPEN"
  let issueState: "open" | "closed" = "open"
  let pageTwo = false
  const client = new GitHubClient({
    runner: new NodeCommandRunner(), cwd: "/tmp", logger: new MemoryLogger(), repository,
    transport: {
      async request<T>(request: Parameters<GitHubTransport["request"]>[0]) {
        calls.push(request.endpoint.split("?")[0]!)
        const issue = (number: number) => ({ number, title: "Test", body: "Test", url: `https://github.com/${repository}/issues/${number}`,
          state: "OPEN", stateReason: null, closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } })
        const pull = (number: number) => ({ number, url: `https://github.com/${repository}/pull/${number}`,
          headRefName: "task/1", baseRefName: "main", state: prState, headRefOid: headSHA,
          headRepository: { nameWithOwner: repository }, baseRepository: { nameWithOwner: repository },
          mergeCommit: prState === "MERGED" ? { oid: oldSHA } : null })
        let body: unknown = []
        if (request.endpoint === `/repos/${repository}`) body = { id: 700 }
        if (request.endpoint === `/repos/${repository}/issues/1`) body = { number: 1, title: "Closed task", body: "Keep this context",
          html_url: `https://github.com/${repository}/issues/1`, state: issueState, updated_at: "2025-01-01T00:00:00Z", labels: [] }
        if (request.endpoint.startsWith(`/repos/${repository}/issues/1/comments`)) body = []
        if (request.endpoint === "/graphql") {
          const { query, variables } = request.body as { query: string; variables: { after?: string | null } }
          if (query.includes("latestOpinionatedReviews")) {
            const nodes = pageTwo && !variables.after ? [] : reviewRows
            body = { data: { repository: { pullRequest: { latestOpinionatedReviews: { nodes,
              pageInfo: { hasNextPage: pageTwo && !variables.after, endCursor: pageTwo && !variables.after ? "cursor-2" : null } } } } } }
          } else {
            const aliases = [...query.matchAll(/([ip])(\d+):/gu)]
            body = { data: { repository: Object.fromEntries(aliases.map(([, kind, number]) =>
              [`${kind}${number}`, kind === "i" ? issue(Number(number)) : pull(Number(number))])) } }
          }
        }
        return { data: body as T, headers: {}, status: 200 }
      },
    },
  })
  const config = TaskfeedConfigSchema.parse({ version: 4, source: { repository, enqueue_users: ["owner"] },
    execution: { type: "agent", name: "test" }, publication: { enabled: true }, delivery: { reviewers: ["reviewer"] } })
  const source = new GitHubSource({ client, repository })
  const adapter = new GitHubRepository({ status: "valid", config, canonicalDirectory: "/project", path: "", contentHash: "",
    repository, enqueueUsers: ["owner"] }, client, source,
  () => { throw new Error("Publication is exercised separately") })
  return {
    adapter, source, calls,
    review(patch: { head?: string; commit?: string; state?: string; author?: string; body?: string; prState?: string; paginate?: boolean }) {
      headSHA = patch.head ?? headSHA
      reviewRows = reviewRows.map((row) => ({ ...row, ...(patch.commit ? { commit: { oid: patch.commit } } : {}),
        ...(patch.state ? { state: patch.state } : {}), ...(patch.author ? { author: { login: patch.author } } : {}),
        ...(patch.body ? { body: patch.body } : {}) }))
      prState = patch.prState ?? prState
      pageTwo = patch.paginate ?? pageTwo
    },
    reviews(rows: ReviewRow[]) { reviewRows = rows },
    issue(state: "open" | "closed") { issueState = state },
  }
}

function job(number: number, phase: Job["phase"], completed?: Job["outcome"]): Job {
  const base = createJob({
    issue: { key: `github:700#${number}`, repository, number, title: "Test", url: `https://github.com/${repository}/issues/${number}` },
    authorization: { id: String(number), at: 1, actor: "owner" }, priority: 1,
  }, { id: `job-${number}`, project: "fixture", now: 1, selection: { type: "agent", name: "work" }, publication: true })
  return { ...base, phase, reserved: phase === "executing", outcome: phase === "done" ? completed ?? "merged" : undefined,
    artifact: phase === "review" || phase === "done" ? { number, url: `https://github.com/${repository}/pull/${number}`,
      sha, branch: "task/1", base: "main" } : undefined }
}

describe("GitHub observation and review feedback", () => {
  it("keeps a closed original issue readable as task context", async () => {
    const f = fixture()
    f.issue("closed")
    const context = await f.source.loadContext({ repository, number: 1, title: "Closed task",
      url: `https://github.com/${repository}/issues/1`, updatedAt: "2025-01-01T00:00:00Z", labels: [] })
    expect(context).toMatchObject({ title: "Closed task", body: "Keep this context" })
  })

  it("observes associated PR merge and closure without requiring its head to match the old candidate", async () => {
    const f = fixture()
    const active = job(1, "review")
    f.review({ head: oldSHA, prState: "MERGED" })
    expect((await f.adapter.observe([active], true)).pulls.get(active.id)).toEqual({ kind: "merged", sha: oldSHA })
    f.review({ prState: "CLOSED" })
    expect((await f.adapter.observe([active], true)).pulls.get(active.id)).toEqual({ kind: "closed" })
  })

  it("accepts authorized changes-requested review only for the current PR commit", async () => {
    const f = fixture()
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    expect(feedback).toMatchObject({ id: "native-review", actor: "reviewer", sha })
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(true)
    f.review({ author: "outsider" })
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
    f.review({ author: "reviewer", commit: oldSHA })
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
    f.review({ commit: sha, head: oldSHA })
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
    f.review({ head: sha, body: "A different review body" })
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
  })

  it("selects the first unconsumed authorized review after filtering", async () => {
    const f = fixture()
    const active = { ...job(1, "review"), reviews: ["consumed-review"] }
    f.reviews([
      { id: "consumed-review", state: "CHANGES_REQUESTED", body: "Consumed", submittedAt: "2025-01-01T00:00:00Z",
        commit: { oid: sha }, author: { login: "reviewer" } },
      { id: "next-review", state: "CHANGES_REQUESTED", body: "New request", submittedAt: "2025-01-02T00:00:00Z",
        commit: { oid: sha }, author: { login: "reviewer" } },
    ])
    await f.adapter.observe([active], true)
    expect(await f.adapter.feedback(active)).toMatchObject({ id: "next-review", actor: "reviewer", sha, text: "New request" })
  })

  it("skips unauthorized reviews and selects the next authorized review", async () => {
    const f = fixture()
    const active = job(1, "review")
    f.reviews([
      { id: "unauthorized-review", state: "CHANGES_REQUESTED", body: "Outsider", submittedAt: "2025-01-01T00:00:00Z",
        commit: { oid: sha }, author: { login: "outsider" } },
      { id: "authorized-review", state: "CHANGES_REQUESTED", body: "Maintainer request", submittedAt: "2025-01-02T00:00:00Z",
        commit: { oid: sha }, author: { login: "reviewer" } },
    ])
    await f.adapter.observe([active], true)
    expect(await f.adapter.feedback(active)).toMatchObject({ id: "authorized-review", actor: "reviewer", text: "Maintainer request" })
  })

  it("finds an authorized review beyond the first GitHub review page", async () => {
    const f = fixture()
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    f.review({ paginate: true })
    expect((await f.adapter.feedback(active))?.id).toBe("native-review")
  })
})
