import { ProjectDatabase } from "../../src/storage/database.js"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { GitHubRateLimitStore } from "../../src/storage/github-rate-limit.js"
import { GitHubClient, GitHubError, type GitHubTransport } from "../../src/sources/github/client.js"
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

function httpError(status: number, headers: Record<string, string>, message: string): Error {
  return Object.assign(new Error(message), { status, response: { headers } })
}

class ResponseTransport implements GitHubTransport {
  readonly requests: Array<{ method: string; endpoint: string }> = []
  constructor(private readonly responses: Array<{
    data?: unknown
    headers?: Record<string, string>
    status?: number
    error?: Error
  }>) {}
  async request<T>(input: { method: string; endpoint: string }): Promise<{ data: T; headers: Record<string, string>; status: number }> {
    this.requests.push({ method: input.method, endpoint: input.endpoint })
    const response = this.responses.shift() ?? { data: {} }
    if (response.error) throw response.error
    return {
      data: response.data as T,
      headers: response.headers ?? {},
      status: response.status ?? 200,
    }
  }
}

function clientFor(store: GitHubRateLimitStore, transport: GitHubTransport): GitHubClient {
  return new GitHubClient({
    runner: new NoToolRunner(),
    cwd: "/tmp",
    repository: "owner/repo",
    rateLimit: store,
    transport,
  })
}

describe("shared GitHub rate-limit coordination", () => {
  it("shares cooldown state across store instances and keeps REST and GraphQL budgets distinct", async () => {
    let now = 1_800_000_000_000
    const file = await statePath()
    const first = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const resetAt = now + 60_000

    await first.reserve("one/repo", "GET issues", "core", true, false, false)
    await first.recordResponse("core", { limit: 5_000, remaining: 0, used: 5_000, resetAt, resource: "core" })

    const restarted = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    await expect(restarted.reserve("two/repo", "GET issues", "core", true, false, false)).resolves.toMatchObject({ retryAt: resetAt })
    await expect(restarted.reserve("two/repo", "graphql", "graphql", true, false, false)).resolves.toEqual({})
    await expect(restarted.reserve("two/repo", "raw command", "unknown", false, false, false)).resolves.toMatchObject({ retryAt: resetAt })

    now = resetAt + 1
    await restarted.recordResponse("core", { limit: 5_000, remaining: 4_999, used: 1, resetAt: now + 3_600_000, resource: "core" })
    await expect(restarted.cooldown("core")).resolves.toBeUndefined()
    await expect(restarted.reserve("two/repo", "GET issues", "core", true, false, false)).resolves.toEqual({})

    const diagnostics = await restarted.diagnostics()
    expect(diagnostics.repositories["one/repo"]?.["GET issues"]?.knownRequests).toBe(1)
    expect(diagnostics.resources.core?.remaining).toBe(4_999)
  })

  it("captures response headers and defers requests when a primary REST budget is exhausted", async () => {
    let now = Date.now()
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const resetSeconds = Math.ceil((now + 10_000) / 1_000)
    const transport = new ResponseTransport([
      { data: [], headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-used": "5000", "x-ratelimit-reset": String(resetSeconds), "x-ratelimit-resource": "core" } },
      { data: [] },
    ])
    const client = clientFor(store, transport)

    await expect(client.api("repos/owner/repo/issues")).resolves.toEqual([])
    expect(transport.requests).toHaveLength(1)
    await expect(client.api("repos/owner/repo/issues")).rejects.toMatchObject({ code: "rate_limit" })
    expect(transport.requests).toHaveLength(1)

    now = resetSeconds * 1_000 + 1
    await expect(client.api("repos/owner/repo/issues")).resolves.toEqual([])
    expect(transport.requests).toHaveLength(2)
    const diagnostics = await client.diagnostics()
    expect(diagnostics.repositories["owner/repo"]?.["GET repos/owner/repo/issues"]?.knownRequests).toBe(2)
    expect(diagnostics.resources.core?.remaining).toBe(0)
  })

  it("tracks GraphQL usage in its own resource budget", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const transport = new ResponseTransport([{
      data: { data: { viewer: { login: "taskfeed" } } },
      headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4999", "x-ratelimit-used": "1", "x-ratelimit-reset": "1800003600", "x-ratelimit-resource": "graphql" },
    }])
    const client = clientFor(store, transport)

    await expect(client.api("graphql", { method: "POST", body: { query: "query { viewer { login } }" } }))
      .resolves.toEqual({ data: { viewer: { login: "taskfeed" } } })
    const diagnostics = await client.diagnostics()
    expect(diagnostics.resources.graphql).toMatchObject({ remaining: 4_999, knownRequests: 1 })
    expect(diagnostics.resources.core).toBeUndefined()
  })

  it("respects Retry-After for secondary limits and shares it with other processes", async () => {
    const now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const transport = new ResponseTransport([{
      error: httpError(429, { "retry-after": "8", "x-ratelimit-resource": "core" }, "You have exceeded a secondary rate limit"),
    }])
    const client = clientFor(store, transport)

    let failure: unknown
    try {
      await client.api("repos/owner/repo/issues")
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(GitHubError)
    expect(failure).toMatchObject({ code: "rate_limit", retryAt: now + 8_000 })

    const otherProcess = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    await expect(otherProcess.reserve("other/repo", "GET issues", "core", true, false, false))
      .resolves.toMatchObject({ retryAt: now + 8_000 })
    expect((await readFile(file, "utf8"))).not.toMatch(/token|credential|secret/iu)
  })

  it("does not classify ordinary permission 403 responses as rate limits", async () => {
    const now = Date.now()
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const transport = new ResponseTransport([{
      error: httpError(403, { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "core" }, "Resource not accessible by integration"),
    }])
    const client = clientFor(store, transport)

    await expect(client.api("repos/owner/repo/issues")).rejects.toMatchObject({ code: "forbidden", retryable: false })
    await expect(client.assertAvailable()).resolves.toBeUndefined()
    expect(transport.requests).toHaveLength(1)
  })

  it("coordinates transient server failures across REST and GraphQL, then recovers", async () => {
    let now = 1_800_000_000_000
    const file = await statePath()
    const store = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    const transport = new ResponseTransport([{ error: httpError(502, {}, "temporary outage") }])
    const client = clientFor(store, transport)
    let failure: unknown
    try {
      await client.api("repos/owner/repo/issues")
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: "network", retryable: true })
    const retryAt = (failure as GitHubError).retryAt!
    const restarted = new GitHubRateLimitStore("github.com", database(file), () => now, 0)
    await expect(restarted.reserve("other/repo", "graphql", "graphql", true, false, false))
      .resolves.toMatchObject({ retryAt })

    now = retryAt
    await expect(restarted.reserve("other/repo", "graphql", "graphql", true, false, false)).resolves.toEqual({})
  })
})
