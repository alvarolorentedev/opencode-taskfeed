import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { createJob } from "../../src/core/job.js"
import { SupersededClaimError } from "../../src/core/scheduler.js"
import { GitHubClient } from "../../src/sources/github/client.js"
import { GitHubRepository, githubFailure } from "../../src/sources/github/repository.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import type { GitHubPublisher } from "../../src/workspaces/publication.js"
import { fixtureChange } from "../helpers/job.js"

describe("GitHub task context", () => {
  it("loads only the associated issue title and description", async () => {
    const calls: string[] = []
    const repository = "owner/repo"
    const client = new GitHubClient({ runner: { run: async () => { throw new Error("not used") } }, cwd: "/tmp",
      repository, token: "test-token", fetch: async (input) => {
        calls.push(new URL(String(input)).pathname)
        return new Response(JSON.stringify({ number: 1, title: "Fix timeout", html_url: `https://github.com/${repository}/issues/1`,
          body: "The timeout is wrong.", state: "open", updated_at: "2026-01-01T00:00:00Z", labels: [{ name: "agent-ready" }] }),
        { status: 200, headers: { "content-type": "application/json" } })
      } })
    const source = new GitHubSource({ client, repository })
    const context = await source.loadContext({ repository, number: 1, url: `https://github.com/${repository}/issues/1` })
    expect(context).toMatchObject({ title: "Fix timeout", body: "The timeout is wrong." })
    expect(context).not.toHaveProperty("labels")
    expect(calls).toEqual(["/repos/owner/repo/issues/1"])
  })

  it("preserves a superseded publication claim through GitHub delivery", async () => {
    const repository = "owner/repo"
    const client = new GitHubClient({ runner: { run: async () => { throw new Error("not used") } }, cwd: "/tmp",
      repository, token: "test-token", fetch: async () => { throw new Error("not used") } })
    const config = TaskfeedConfigSchema.parse({ version: 4, source: { repository, enqueue_users: ["owner"] },
      execution: { type: "agent", name: "build" }, publication: { enabled: true }, delivery: { reviewers: ["reviewer"] } })
    const source = new GitHubSource({ client, repository })
    const publisher = { publish: async (_job: unknown, verify: () => Promise<void>) => {
      await verify()
      throw new Error("unreachable")
    } } as unknown as GitHubPublisher
    const adapter = new GitHubRepository({ status: "valid", config, canonicalDirectory: "/project", path: "", contentHash: "",
      repository, enqueueUsers: ["owner"] }, client, source, () => publisher)
    const base = createJob({
      issue: { key: "github:1#1", repository, number: 1, title: "Task", url: "https://github.com/owner/repo/issues/1" },
      authorization: { id: "local", actor: "owner", at: 1 }, priority: 1,
    }, { id: "job-1", project: repository, now: 1, selection: { type: "agent", name: "build" }, publication: true })
    const job = fixtureChange(base, 2, { phase: "publishing", workspace: { directory: "/tmp/work",
      branch: "taskfeed/issue-1-test", baseBranch: "main", baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 },
    candidate: "a".repeat(40) })
    const superseded = new SupersededClaimError()
    await expect(adapter.publish(job, async () => { throw superseded })).rejects.toBe(superseded)
    expect(githubFailure(superseded)).toBe(superseded)
  })

  it("loads the complete issue body beyond the former 32,000-character cap", async () => {
    const repository = "owner/repo"
    const body = `BODY-START-${"需求🙂".repeat(12_000)}-BODY-END`
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(32_000)
    const client = new GitHubClient({ runner: { run: async () => { throw new Error("not used") } }, cwd: "/tmp",
      repository, token: "test-token", fetch: async () =>
        new Response(JSON.stringify({ number: 1, title: "Large issue", html_url: `https://github.com/${repository}/issues/1`,
          body, state: "open", updated_at: "2026-01-01T00:00:00Z", labels: [] }),
        { status: 200, headers: { "content-type": "application/json" } }) })
    const source = new GitHubSource({ client, repository })
    const context = await source.loadContext({ repository, number: 1, url: `https://github.com/${repository}/issues/1` })
    expect(context.body).toBe(body)
  })
})
