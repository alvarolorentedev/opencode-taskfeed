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

function fixture() {
  const calls: string[] = []
  let headSHA = sha
  let reviewSHA = sha
  let reviewState = "CHANGES_REQUESTED"
  let reviewer = "reviewer"
  let prState = "OPEN"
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
        if (request.endpoint === "/graphql") {
          const { query, variables } = request.body as { query: string; variables: { after?: string | null } }
          if (query.includes("latestOpinionatedReviews")) {
            const review = { id: "native-review", state: reviewState, body: "Improve the test", submittedAt: "2025-01-01T00:00:00Z",
              commit: { oid: reviewSHA }, author: { login: reviewer } }
            const nodes = pageTwo && !variables.after ? [] : [review]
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
  const adapter = new GitHubRepository({ status: "valid", config, canonicalDirectory: "/project", path: "", contentHash: "",
    repository, enqueueUsers: ["owner"] }, client, new GitHubSource({ client, repository }),
  () => { throw new Error("Publication is exercised separately") })
  return {
    adapter, calls,
    review(patch: { head?: string; commit?: string; state?: string; author?: string; prState?: string; paginate?: boolean }) {
      headSHA = patch.head ?? headSHA
      reviewSHA = patch.commit ?? reviewSHA
      reviewState = patch.state ?? reviewState
      reviewer = patch.author ?? reviewer
      prState = patch.prState ?? prState
      pageTwo = patch.paginate ?? pageTwo
    },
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
  })

  it("finds an authorized review beyond the first GitHub review page", async () => {
    const f = fixture()
    const active = job(1, "review")
    await f.adapter.observe([active], true)
    f.review({ paginate: true })
    expect((await f.adapter.feedback(active))?.id).toBe("native-review")
  })
})
