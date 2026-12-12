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
  const mutations: unknown[] = []
  let oid = sha
  let reviewOid = sha
  let reviewState = "CHANGES_REQUESTED"
  let login = "reviewer"
  let edited: string | null = null
  let githubStatus = "CLEAN"
  let bypass: unknown[] = []
  let merges = false
  let mergeCommitAvailable = true
  let mergeResponse: "success" | "rejected" | "lost" | "opaque" = "success"
  let prerequisiteState: "OPEN" | "CLOSED" = "OPEN"
  let prerequisitePullState: "OPEN" | "MERGED" | undefined
  let prerequisitePulls: string[] = []
  const client = new GitHubClient({
    runner: new NodeCommandRunner(), cwd: "/tmp", logger: new MemoryLogger(), repository,
    transport: {
      async request<T>(request: Parameters<GitHubTransport["request"]>[0]) {
        calls.push(request.endpoint.split("?")[0]!)
        const issue = (number: number) => ({
          number, title: "Test", body: number === 2 ? "Depends on: #1" : "Test", url: `https://github.com/${repository}/issues/${number}`,
          state: number === 1 ? prerequisiteState : "OPEN", stateReason: prerequisiteState === "CLOSED" ? "COMPLETED" : null,
          closedByPullRequestsReferences: { nodes: number === 1 ? prerequisitePulls.map((state) => ({ state })) : [], pageInfo: { hasNextPage: false } },
        })
        const pull = (number: number) => ({
          number, url: `https://github.com/${repository}/pull/${number}`, headRefName: "task/1", baseRefName: "main",
          state: number === 1 ? prerequisitePullState ?? (merges ? "MERGED" : "OPEN") : merges ? "MERGED" : "OPEN", isDraft: false, headRefOid: oid, headRepository: { nameWithOwner: repository },
          baseRepository: { nameWithOwner: repository }, mergeStateStatus: githubStatus,
          reviewDecision: reviewState === "APPROVED" ? "APPROVED" : "CHANGES_REQUESTED",
          mergeCommit: merges && mergeCommitAvailable ? { oid: oldSHA } : null,
          latestOpinionatedReviews: {
            nodes: [{ id: "native-review", state: reviewState, body: "Improve the test", submittedAt: "2025-01-01T00:00:00Z",
              lastEditedAt: edited, commit: { oid: reviewOid }, author: { login } }], pageInfo: { hasNextPage: false },
          },
        })
        let body: unknown = []
        if (request.endpoint === `/repos/${repository}`) body = { id: 700 }
        if (request.endpoint === "/graphql") {
          const { query } = request.body as { query: string }
          body = { data: { repository: Object.fromEntries([...query.matchAll(/([ip])(\d+):/gu)].map(([, kind, number]) =>
            [`${kind}${number}`, kind === "i" ? issue(Number(number)) : pull(Number(number))])) } }
        }
        if (request.endpoint.endsWith("/rules/branches/main")) body = [{ type: "pull_request", ruleset_id: 1,
          parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } }]
        if (request.endpoint.endsWith("/rulesets/1")) body = { enforcement: "active", bypass_actors: bypass }
        if (request.method === "PUT") {
          mutations.push(request.body)
          if (mergeResponse === "rejected") throw Object.assign(new Error("GitHub rejected the merge"), { status: 422 })
          if (mergeResponse === "opaque") throw new Error("opaque transport failure")
          merges = true
          if (mergeResponse === "lost") throw new Error("socket reset after merge")
          body = { merged: true, sha: oldSHA }
        }
        return { data: body as T, headers: {}, status: 200 }
      },
    },
  })
  const config = TaskfeedConfigSchema.parse({
    version: 4, source: { repository, enqueue_users: ["owner"] }, execution: { type: "agent", name: "test" },
    publication: { enabled: true }, delivery: { mode: "autonomous", reviewers: ["reviewer"] },
  })
  const adapter = new GitHubRepository({ status: "valid", config, canonicalDirectory: "/project", path: "",
    contentHash: "", repository, enqueueUsers: ["owner"] }, client, new GitHubSource({ client, repository }),
  () => { throw new Error("Publication is exercised by the Git integration suite") })
  return {
    adapter, calls, mutations,
    mergeResponse: (value: typeof mergeResponse) => { mergeResponse = value },
    mergeCommit: (available: boolean) => { mergeCommitAvailable = available },
    dependencyEvidence: (state: typeof prerequisiteState, pullStates: string[]) => {
      prerequisiteState = state
      prerequisitePulls = pullStates
    },
    prerequisitePull: (state: typeof prerequisitePullState) => { prerequisitePullState = state },
    review: (patch: { head?: string; commit?: string; state?: string; author?: string; edited?: string | null; githubStatus?: string; bypass?: unknown[] }) => {
      oid = patch.head ?? oid
      reviewOid = patch.commit ?? reviewOid
      reviewState = patch.state ?? reviewState
      login = patch.author ?? login
      edited = patch.edited === undefined ? edited : patch.edited
      githubStatus = patch.githubStatus ?? githubStatus
      bypass = patch.bypass ?? bypass
    },
  }
}

function job(number: number, phase: Job["phase"], completed?: Job["outcome"]): Job {
  const base = createJob({
    issue: { key: `github:700#${number}`, repository, number, title: "Test", url: `https://github.com/${repository}/issues/${number}` },
    authorization: { id: String(number), at: 1, actor: "owner" }, priority: 1,
  }, { id: `job-${number}`, project: "fixture", now: 1, selection: { type: "fixture", name: "work" },
    publication: true, autonomous: true, reviewers: ["reviewer"] })
  return { ...base, phase, reserved: phase === "executing", outcome: phase === "done" ? completed ?? "merged" : undefined,
    artifact: phase === "review" || phase === "done" ? { number, url: `https://github.com/${repository}/pull/${number}`,
      sha, branch: "task/1", base: "main" } : undefined }
}

describe("GitHub repository observation and native review", () => {
  it.each([
    ["idle", [], 1], ["running", Array.from({ length: 20 }, (_, i) => job(i + 1, "executing")), 3],
    ["review", Array.from({ length: 20 }, (_, i) => job(i + 1, "review")), 3],
    ["completed", Array.from({ length: 100 }, (_, i) => job(i + 1, "done")), 2],
  ] as const)("bounds %s observation per repository after warmup", async (_name, jobs, count) => {
    const { adapter, calls } = fixture()
    await adapter.observe(jobs, true)
    calls.length = 0
    for (let tick = 0; tick < 12; tick++) await adapter.observe(jobs, true)
    expect(calls).toHaveLength(count * 12)
    expect(calls.some((call) => /\/issues\/\d+$|\/pulls\/\d+$/u.test(call))).toBe(false)
  })

  it("uses the current GitHub review and rejects changed, edited, stale, and unauthorized feedback", async () => {
    const { adapter, review } = fixture()
    const active = job(1, "review")
    await adapter.observe([active], true)
    const feedback = await adapter.feedback(active)
    expect(feedback?.id).toBe("native-review")
    expect(await adapter.authorizeFeedback({ ...active, feedback })).toBe(true)
    review({ edited: "2025-01-02T00:00:00Z" })
    expect(await adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
    review({ edited: null, commit: oldSHA })
    expect(await adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
    review({ commit: sha, author: "owner" })
    expect(await adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
    review({ head: oldSHA, author: "reviewer" })
    expect(await adapter.authorizeFeedback({ ...active, feedback })).toBe(false)
  })

  it("keeps dependents waiting when their prerequisite has only unpublished local work", async () => {
    const { adapter, dependencyEvidence } = fixture()
    const dependent = job(2, "queued")
    const prerequisite = { ...job(1, "done", "local"), artifact: undefined }
    const observed = await adapter.observe([dependent, prerequisite], true)
    expect(observed.waiting.get(dependent.issue.key)).toContain("Waiting for prerequisite #1")
    dependencyEvidence("CLOSED", ["MERGED", "OPEN"])
    expect((await adapter.observe([dependent, prerequisite], true)).waiting.get(dependent.issue.key)).toContain("Waiting for prerequisite #1")
    dependencyEvidence("CLOSED", ["MERGED"])
    expect((await adapter.observe([dependent, prerequisite], true)).waiting.has(dependent.issue.key)).toBe(false)
  })

  it("observes a terminal prerequisite PR and releases a dependent after confirmed delivery", async () => {
    const { adapter, dependencyEvidence, prerequisitePull } = fixture()
    const dependent = job(2, "queued")
    const prerequisite = job(1, "done", "cancelled")
    dependencyEvidence("CLOSED", [])
    expect((await adapter.observe([dependent, prerequisite], true)).waiting.get(dependent.issue.key))
      .toContain("Waiting for prerequisite #1")
    prerequisitePull("MERGED")
    expect((await adapter.observe([dependent, prerequisite], true)).waiting.has(dependent.issue.key)).toBe(false)
  })

  it("merges only the verified head once GitHub reports ready and effective protection denies bypass", async () => {
    const { adapter, mutations, review } = fixture()
    const active = job(1, "review")
    review({ state: "APPROVED", githubStatus: "BLOCKED" })
    await adapter.observe([active], true)
    expect(await adapter.merge(active, async () => {})).toBe(false)
    review({ githubStatus: "CLEAN", bypass: [{ actor_type: "RepositoryRole" }] })
    await adapter.observe([active], true)
    expect(await adapter.merge(active, async () => {})).toBe(false)
    review({ bypass: [] })
    await adapter.observe([active], true)
    review({ head: oldSHA })
    expect(await adapter.merge(active, async () => {})).toBe(false)
    review({ head: sha })
    expect(await adapter.merge({ ...active, reviewers: [] }, async () => {})).toBe(false)
    expect(await adapter.merge(active, async () => {})).toEqual({ sha: oldSHA })
    expect(mutations).toEqual([{ sha }])
  })

  it("clears definitive merge rejection and reconciles a lost response from GitHub without another request", async () => {
    const { adapter, mutations, review, mergeResponse, mergeCommit } = fixture()
    const active = job(1, "review")
    review({ state: "APPROVED" })
    await adapter.observe([active], true)
    mergeResponse("rejected")
    expect(await adapter.merge(active, async () => {})).toBe(false)

    mergeResponse("lost")
    await expect(adapter.merge(active, async () => {})).rejects.toThrow(/socket reset/u)
    const pending = { ...active, mergeIntent: 1 }
    mergeCommit(false)
    expect((await adapter.observe([pending], true)).pulls.get(pending.id)).toEqual({ kind: "merged" })
    expect(mutations).toEqual([{ sha }, { sha }])
  })

  it("does not treat an unrecognized merge transport failure as a definitive rejection", async () => {
    const { adapter, review, mergeResponse } = fixture()
    const active = job(1, "review")
    review({ state: "APPROVED" })
    await adapter.observe([active], true)
    mergeResponse("opaque")
    await expect(adapter.merge(active, async () => {})).rejects.toMatchObject({ retryable: true })
  })
})
