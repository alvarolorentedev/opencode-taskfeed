import { ProjectDatabase } from "../../src/storage/database.js"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { GitHubRateLimitStore } from "../../src/storage/github-rate-limit.js"
import { GitHubClient, GitHubError } from "../../src/sources/github/client.js"
import type { CommandResult, CommandRunner } from "../../src/util/process.js"

const roots: string[] = []

const databases: ProjectDatabase[] = []
function database(file: string) {
  const db = new ProjectDatabase("rate-limit-test", 1, file)
  databases.push(db)
  return db
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

async function statePath(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-github-limit-"))
  roots.push(root)
  return path.join(root, "github-api.lock")
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

class NoToolRunner implements CommandRunner {
  async run(command: string, args: readonly string[]): Promise<CommandResult> {
    return { command, args, exitCode: 1, stdout: "", stderr: "not used" }
  }
}

function emptyResponse(): Response {
  return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } })
}

class MockFetch {
  readonly requests: Array<{ method: string; url: string }> = []
  constructor(private readonly responses: Array<{
    data?: unknown
    headers?: Record<string, string>
    status?: number
  }>) {}
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    this.requests.push({ method: init?.method ?? "GET", url: String(input) })
    const response = this.responses.shift()
    if (!response) return emptyResponse()
    return new Response(response.data === undefined ? "" : JSON.stringify(response.data), {
      status: response.status ?? 200,
      headers: { "content-type": "application/json", ...response.headers },
    })
  }
}

function clientFor(store: GitHubRateLimitStore, mock: MockFetch): GitHubClient {
  return new GitHubClient({
    runner: new NoToolRunner(),
    cwd: "/tmp",
    token: "test-token",
    repository: "owner/repo",
    rateLimit: store,
    fetch: (input, init) => mock.fetch(input, init),
  })
}

describe("shared GitHub rate-limit coordination", () => {
  it("shares cooldown state across store instances and keeps REST and GraphQL budgets distinct", async () => {
    let now = 1_800_000_000_000
    const file = await statePath()
    const first = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const resetAt = now + 60_000

    await first.reserve("one/repo", "GET issues", "core")
    await first.recordResponse("core", { limit: 5_000, remaining: 0, used: 5_000, resetAt, resource: "core" })

    const restarted = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    await expect(restarted.reserve("two/repo", "GET issues", "core")).resolves.toMatchObject({ retryAt: resetAt })
    await expect(restarted.reserve("two/repo", "graphql", "graphql")).resolves.toEqual({})
    await expect(restarted.reserve("two/repo", "raw command", "unknown")).resolves.toMatchObject({ retryAt: resetAt })

    now = resetAt + 1
    await restarted.recordResponse("core", { limit: 5_000, remaining: 4_999, used: 1, resetAt: now + 3_600_000, resource: "core" })
    await expect(restarted.cooldown("core")).resolves.toBeUndefined()
    await expect(restarted.reserve("two/repo", "GET issues", "core")).resolves.toEqual({})

    const diagnostics = await restarted.diagnostics()
    expect(diagnostics.repositories["one/repo"]?.["GET issues"]?.knownRequests).toBe(1)
    expect(diagnostics.resources.core?.remaining).toBe(4_999)
  })

  it("captures response headers and defers requests when a primary REST budget is exhausted", async () => {
    let now = Date.now()
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const resetSeconds = Math.ceil((now + 10_000) / 1_000)
    const mock = new MockFetch([
      { data: [], headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-used": "5000", "x-ratelimit-reset": String(resetSeconds), "x-ratelimit-resource": "core" } },
      { data: [] },
    ])
    const client = clientFor(store, mock)

    await expect(client.api("repos/owner/repo/issues")).resolves.toEqual([])
    expect(mock.requests).toHaveLength(1)
    await expect(client.api("repos/owner/repo/issues")).rejects.toMatchObject({ code: "rate_limit" })
    expect(mock.requests).toHaveLength(1)

    now = resetSeconds * 1_000 + 1
    await expect(client.api("repos/owner/repo/issues")).resolves.toEqual([])
    expect(mock.requests).toHaveLength(2)
    const diagnostics = await client.diagnostics()
    expect(diagnostics.repositories["owner/repo"]?.["GET repos/owner/repo/issues"]?.knownRequests).toBe(2)
    expect(diagnostics.resources.core?.remaining).toBe(0)
  })

  it("tracks GraphQL usage in its own resource budget", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const mock = new MockFetch([{
      data: { data: { viewer: { login: "taskfeed" } } },
      headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4999", "x-ratelimit-used": "1", "x-ratelimit-reset": "1800003600", "x-ratelimit-resource": "graphql" },
    }])
    const client = clientFor(store, mock)

    await expect(client.api("graphql", { method: "POST", body: { query: "query { viewer { login } }" } }))
      .resolves.toEqual({ data: { viewer: { login: "taskfeed" } } })
    const diagnostics = await client.diagnostics()
    expect(diagnostics.resources.graphql).toMatchObject({ remaining: 4_999, knownRequests: 1 })
    expect(diagnostics.resources.core).toBeUndefined()
  })

  it("keeps resource classification under a custom API base path", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.example", database(file), () => now, 0)
    const mock = new MockFetch([{ data: { data: {} },
      headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-resource": "graphql" } }])
    const client = new GitHubClient({ runner: new NoToolRunner(), cwd: "/tmp", token: "test-token",
      repository: "owner/repo", rateLimit: store, baseUrl: "https://github.example/api/v3",
      fetch: (input, init) => mock.fetch(input, init) })

    await client.api("graphql", { method: "POST", body: { query: "query { viewer { login } }" } })
    const diagnostics = await client.diagnostics()
    expect(diagnostics.resources.graphql?.knownRequests).toBe(1)
    expect(diagnostics.repositories["owner/repo"]?.["POST graphql"]?.knownRequests).toBe(1)
  })

  it("respects Retry-After for secondary limits and shares it with other processes", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const mock = new MockFetch([{
      status: 429, data: { message: "You have exceeded a secondary rate limit" },
      headers: { "retry-after": "8", "x-ratelimit-resource": "core" },
    }])
    const client = clientFor(store, mock)

    let failure: unknown
    try {
      await client.api("repos/owner/repo/issues")
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(GitHubError)
    expect(failure).toMatchObject({ code: "rate_limit", retryAt: now + 8_000 })

    const otherProcess = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    await expect(otherProcess.reserve("other/repo", "GET issues", "core"))
      .resolves.toMatchObject({ retryAt: now + 8_000 })
    expect((await readFile(file, "utf8"))).not.toMatch(/token|credential|secret/iu)
  })

  it("does not classify ordinary permission 403 responses as rate limits", async () => {
    const now = Date.now()
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const mock = new MockFetch([{
      status: 403, data: { message: "Resource not accessible by integration" },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" },
    }])
    const client = clientFor(store, mock)

    await expect(client.api("repos/owner/repo/issues")).rejects.toMatchObject({ code: "forbidden", retryable: false })
    await expect(client.assertAvailable()).resolves.toBeUndefined()
    expect(mock.requests).toHaveLength(1)
  })

  it("coordinates transient server failures across REST and GraphQL, then recovers", async () => {
    let now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const mock = new MockFetch([{ status: 502, data: { message: "temporary outage" } }])
    const client = clientFor(store, mock)
    let failure: unknown
    try {
      await client.api("repos/owner/repo/issues")
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: "network", retryable: true })
    const retryAt = (failure as GitHubError).retryAt!
    const restarted = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    await expect(restarted.reserve("other/repo", "graphql", "graphql"))
      .resolves.toMatchObject({ retryAt })

    now = retryAt
    await expect(restarted.reserve("other/repo", "graphql", "graphql")).resolves.toEqual({})
  })

  it("honours an HTTP-date Retry-After header", async () => {
    const now = Date.now()
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const retryAt = now + 5_000
    const mock = new MockFetch([{ status: 429, data: { message: "You have exceeded a secondary rate limit" },
      headers: { "retry-after": new Date(retryAt).toUTCString() } }])
    const client = clientFor(store, mock)

    const failure = await client.api("repos/owner/repo/issues").catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: "rate_limit", retryable: true })
    expect((failure as GitHubError).retryAt).toBeGreaterThanOrEqual(retryAt - 1_000)
    expect((failure as GitHubError).retryAt).toBeLessThanOrEqual(retryAt + 1_000)
  })

  it("treats a timed-out request as a retryable network failure and defers other processes", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const client = new GitHubClient({
      runner: new NoToolRunner(), cwd: "/tmp", token: "test-token", repository: "owner/repo",
      rateLimit: store, timeoutMs: 20,
      fetch: async (_input, init) => await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")))
      }),
    })

    await expect(client.api("repos/owner/repo/issues")).rejects.toMatchObject({ code: "network", retryable: true })
    const otherProcess = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    await expect(otherProcess.reserve("other/repo", "GET issues", "core")).resolves.toMatchObject({ retryAt: expect.any(Number) })
  })

  it("does not retry definitive authentication failures", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const mock = new MockFetch([{ status: 401, data: { message: "Bad credentials" } }])
    const client = clientFor(store, mock)

    await expect(client.api("repos/owner/repo/issues")).rejects.toMatchObject({ code: "auth", retryable: false })
    await expect(client.assertAvailable()).resolves.toBeUndefined()
  })

  it("counts every Octokit pagination request and enforces the page bound", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const next = '<https://api.github.com/repos/owner/repo/issues?page=2>; rel="next"'
    const mock = new MockFetch([
      { data: [{ id: 1 }], headers: { link: next } },
      { data: [{ id: 2 }] },
      { data: [{ id: 3 }], headers: { link: next } },
    ])
    const client = clientFor(store, mock)

    await expect(client.apiPages("repos/owner/repo/issues")).resolves.toEqual([{ id: 1 }, { id: 2 }])
    const diagnostics = await client.diagnostics()
    expect(diagnostics.repositories["owner/repo"]?.["GET repos/owner/repo/issues"]?.knownRequests).toBe(2)
    expect(diagnostics.resources.core?.knownRequests).toBe(2)

    await expect(client.apiPages("repos/owner/repo/issues", 1)).rejects.toThrow(/safety limit/u)
    expect(mock.requests).toHaveLength(3)
  })

  it("upgrades persisted legacy counter fields in place", async () => {
    const file = await statePath()
    const db = database(file)
    db.remoteState("github.com", () => ({ body: JSON.stringify({ version: 1, nextRequestAt: 0, resources: {},
      repositories: { "a/b": { "GET issues": { cliInvocations: 3, knownRequests: 2, estimatedRequests: 1, unmeasuredApiInvocations: 0 } } },
      recentFailures: [] }), result: undefined }))
    const store = new GitHubRateLimitStore("github.com", db, () => 1_800_000_000_000, 0)

    await expect(store.reserve("a/b", "GET issues", "core")).resolves.toEqual({})
    expect((await store.diagnostics()).repositories["a/b"]?.["GET issues"]?.knownRequests).toBe(3)
    expect(JSON.parse(db.readRemoteState("github.com")!).repositories["a/b"]["GET issues"]).toEqual({ knownRequests: 3 })
  })
})
