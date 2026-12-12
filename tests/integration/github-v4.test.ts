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
  const graphqlQueries: string[] = []
  let headSHA = sha
  let reviewRows: ReviewRow[] = [{ id: "native-review", state: "CHANGES_REQUESTED", body: "Improve the test",
    submittedAt: "2025-01-01T00:00:00Z", commit: { oid: sha }, author: { login: "reviewer" } }]
  let prState = "OPEN"
  let issueState: "open" | "closed" = "open"
  let pageTwo = false
  let commentRows: { id: number; issue_url: string; body: string; created_at: string; updated_at: string; user: { login: string } }[] = []
  let mergeRequest: unknown
  let mergeResponse: { merged?: boolean; sha?: string; message?: string } = { merged: true, sha: oldSHA }
  let mergeError: { status: number; message: string } | undefined
  let mergeable: boolean | null = true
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
        if (request.endpoint.startsWith(`/repos/${repository}/issues/comments?`)) body = commentRows
        const commentMatch = new RegExp(`^/repos/${repository}/issues/comments/(\\d+)$`, "u").exec(request.endpoint)
        if (commentMatch) body = commentRows.find((row) => row.id === Number(commentMatch[1]))
        if (request.endpoint === `/repos/${repository}/pulls/1` && request.method === "GET") {
          body = { number: 1, html_url: `https://github.com/${repository}/pull/1`, state: prState.toLowerCase(),
            head: { sha: headSHA, ref: "task/1", repo: { full_name: repository } },
            base: { ref: "main", repo: { full_name: repository } }, mergeable }
        }
        if (request.endpoint === `/repos/${repository}/pulls/1/merge` && request.method === "PUT") {
          mergeRequest = request.body
          if (mergeError) throw Object.assign(new Error(mergeError.message), { status: mergeError.status })
          body = mergeResponse
        }
        if (request.endpoint === "/graphql") {
          const { query, variables } = request.body as { query: string; variables: { after?: string | null } }
          graphqlQueries.push(query)
          if (query.includes("node(id:$id)")) {
            body = { data: { node: { comments: { nodes: [{ path: "src/core/task.ts", body: "Preserve the public interface." }] } } } }
          } else if (query.includes("latestOpinionatedReviews")) {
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
    adapter, source, calls, graphqlQueries,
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
    comment(id: number, body: string, author = "reviewer") {
      const created = new Date().toISOString()
      const row = { id, issue_url: `https://api.github.com/repos/${repository}/issues/1`, body,
        created_at: created, updated_at: created, user: { login: author } }
      commentRows = [...commentRows.filter((item) => item.id !== id), row]
      return row
    },
    editComment(id: number, body: string) {
      commentRows = commentRows.map((row) => row.id === id ? { ...row, body, updated_at: new Date(Date.now() + 10).toISOString() } : row)
    },
    mergeRequest: () => mergeRequest,
    mergeError(status: number, message: string) { mergeError = { status, message } },
    mergeable(value: boolean | null) { mergeable = value },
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

  it("accepts authorized PR rework comments from a PR author without issue admission identity", async () => {
    const f = fixture()
    f.reviews([])
    const comment = f.comment(41, `/taskfeed rework\n\nReviewed commit: \`${sha}\`\n\n## Required corrections\n\nFix the regression.`)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    expect(feedback).toMatchObject({ id: "pr-comment:41", source: "comment", actor: "reviewer", sha,
      text: "## Required corrections\n\nFix the regression." })
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(true)
    expect(comment.user.login).toBe("reviewer")
  })

  it("passes comment rework directly to the task prompt without native review lookup", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(42, `/taskfeed rework\n\nReviewed commit: \`${sha}\`\n\nFix the regression without changing the interface.`)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    const lookups = f.graphqlQueries.filter((query) => query.includes("node(id:$id)")).length
    const prompt = await f.adapter.requirements({ ...active, feedback })
    expect(prompt).toContain("Fix the regression without changing the interface.")
    expect(f.graphqlQueries.filter((query) => query.includes("node(id:$id)")).length).toBe(lookups)
  })

  it("retains inline review comments in native changes-requested feedback", async () => {
    const f = fixture()
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    const prompt = await f.adapter.requirements({ ...active, feedback })
    expect(prompt).toContain("Improve the test")
    expect(prompt).toContain("src/core/task.ts: Preserve the public interface.")
    expect(f.graphqlQueries.some((query) => query.includes("node(id:$id)"))).toBe(true)
  })

  it("ignores ordinary, quoted, fenced, unauthorized, and stale PR comments", async () => {
    const f = fixture()
    f.reviews([])
    const active = job(1, "review")
    f.comment(51, "Please run /taskfeed rework when ready.")
    f.comment(52, "> /taskfeed rework\n>\n> Reviewed commit: `" + sha + "`")
    f.comment(53, "```md\n/taskfeed rework\n\nReviewed commit: `" + sha + "`\n\nFix it.\n```")
    f.comment(54, `/taskfeed rework\n\nReviewed commit: \`${sha}\`\n\nFix it.`, "outsider")
    f.comment(55, `/taskfeed rework\n\nReviewed commit: \`${oldSHA}\`\n\nFix it.`)
    const observation = await f.adapter.observe([active], true)
    expect(await f.adapter.feedback(active)).toBeUndefined()
    expect(observation.rejections?.some((item) => item.id === "pr-comment:55")).toBe(true)
  })

  it("reports actionable errors for recognizable malformed commands from authorized reviewers", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(56, `/taskfeed complete ${sha}`)
    const active = job(1, "review")
    const observation = await f.adapter.observe([active], true)
    expect(await f.adapter.completion(active)).toBeUndefined()
    expect(observation.rejections).toContainEqual(expect.objectContaining({
      jobID: active.id, id: "pr-comment:56", message: expect.stringContaining("exact first line"),
    }))
  })

  it("ignores consumed rework and completion comments after the PR advances", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(91, `/taskfeed rework\n\nReviewed commit: \`${sha}\`\n\nFix the regression.`)
    f.comment(92, `/taskfeed complete\n\nReviewed commit: \`${sha}\``)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const completion = await f.adapter.completion(active)
    expect(completion?.id).toBe("pr-comment:92")
    f.review({ head: oldSHA })
    const advanced = { ...active, artifact: { ...active.artifact!, sha: oldSHA }, reviews: ["pr-comment:91"],
      completionReceipts: [completion!] }
    const observation = await f.adapter.observe([advanced], true)
    expect(observation.rejections?.some((item) => item.id === "pr-comment:91" || item.id === "pr-comment:92")).toBe(false)
    expect(await f.adapter.feedback(advanced)).toBeUndefined()
    expect(await f.adapter.completion(advanced)).toBeUndefined()
  })

  it("binds completion to the reviewed SHA and uses GitHub's conditional synchronous merge request", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(61, `/taskfeed complete\n\nReviewed commit: \`${sha}\``)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const receipt = await f.adapter.completion(active)
    expect(receipt).toMatchObject({ id: "pr-comment:61", sha, actor: "reviewer" })
    expect(await f.adapter.authorizeCompletion(active, receipt!)).toBe(true)
    expect(await f.adapter.merge(active, receipt!, async () => {})).toMatchObject({ kind: "merged", sha: oldSHA })
    expect(f.mergeRequest()).toEqual({ sha, merge_method: "merge" })
  })

  it("starts conflict resolution only after a 405 and a targeted PR read confirms mergeable false", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(71, `/taskfeed complete\n\nReviewed commit: \`${sha}\``)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const receipt = await f.adapter.completion(active)
    f.mergeError(405, "Pull Request is not mergeable")
    f.mergeable(false)
    expect(await f.adapter.merge(active, receipt!, async () => {})).toMatchObject({ kind: "conflict" })
    expect(f.calls.filter((call) => call === `/repos/${repository}/pulls/1`)).toHaveLength(1)
  })

  it("does not infer conflicts from a generic 405", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(72, `/taskfeed complete\n\nReviewed commit: \`${sha}\``)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const receipt = await f.adapter.completion(active)
    f.mergeError(405, "Policy rejected merge")
    f.mergeable(true)
    expect(await f.adapter.merge(active, receipt!, async () => {})).toMatchObject({ kind: "rejected" })
  })

  it("treats a 409 as a stale authorized head rather than as a merge conflict", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(73, `/taskfeed complete\n\nReviewed commit: \`${sha}\``)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const receipt = await f.adapter.completion(active)
    f.mergeError(409, "SHA does not match the pull request head")
    expect(await f.adapter.merge(active, receipt!, async () => {})).toMatchObject({ kind: "rejected", stale: true })
    expect(f.calls.filter((call) => call === `/repos/${repository}/pulls/1`)).toHaveLength(0)
  })

  it("rejects an obsolete completion comment changed after discovery", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(81, `/taskfeed complete\n\nReviewed commit: \`${sha}\``)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const receipt = await f.adapter.completion(active)
    f.editComment(81, `/taskfeed complete\n\nReviewed commit: \`${oldSHA}\``)
    expect(await f.adapter.authorizeCompletion(active, receipt!)).toBe(false)
  })

  it("rejects an edited rework comment at the execution boundary", async () => {
    const f = fixture()
    f.reviews([])
    f.comment(82, `/taskfeed rework\n\nReviewed commit: \`${sha}\`\n\nFix the regression.`)
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    const feedback = await f.adapter.feedback(active)
    f.editComment(82, `/taskfeed rework\n\nReviewed commit: \`${sha}\`\n\nDo something different.`)
    expect(await f.adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
  })
})
