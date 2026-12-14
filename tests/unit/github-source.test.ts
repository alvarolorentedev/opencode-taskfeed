import { describe, expect, it } from "vitest"
import { GitHubClient } from "../../src/sources/github/client.js"
import { GitHubSource } from "../../src/sources/github/source.js"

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
