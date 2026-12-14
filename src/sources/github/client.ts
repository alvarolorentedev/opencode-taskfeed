import { Octokit } from "@octokit/rest"
import type { CommandRunner } from "../../util/process.js"
import { redact } from "../../util/redact.js"
import type { Logger } from "../../util/logger.js"
import { GitHubRateLimitStore, type GitHubApiDiagnostics, type RateLimitHeaders } from "../../storage/github-rate-limit.js"

export class GitHubError extends Error {
  readonly retryable: boolean
  readonly code: "auth" | "rate_limit" | "not_found" | "forbidden" | "network" | "unknown"
  readonly retryAt?: number
  readonly status?: number

  constructor(message: string, code: GitHubError["code"], retryable = false, retryAt?: number, status?: number) {
    super(redact(message))
    this.name = "GitHubError"
    this.code = code
    this.retryable = retryable
    this.retryAt = retryAt
    this.status = status
  }
}

export interface GitHubClientOptions {
  readonly runner: CommandRunner
  readonly cwd: string
  readonly timeoutMs?: number
  readonly repository?: string
  readonly logger?: Logger
  readonly rateLimit?: GitHubRateLimitStore
  /** Explicit token; otherwise GITHUB_TOKEN/GH_TOKEN or git credential fill. */
  readonly token?: string
  readonly baseUrl?: string
  /** Test/integration boundary. Octokit itself is shared by production and tests. */
  readonly fetch?: typeof fetch
}

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
  readonly body?: unknown
}

type ResponseHeaders = Record<string, string>

const DEFAULT_BASE_URL = "https://api.github.com"

export class GitHubClient {
  private octokit?: Octokit
  private token?: string
  private authAttempted = false

  constructor(private readonly options: GitHubClientOptions) {}

  async api<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    return (await this.apiResponse<T>(endpoint, options)).data
  }

  async apiResponse<T>(endpoint: string, options: RequestOptions = {}): Promise<{ data: T; headers: ResponseHeaders; status: number }> {
    const method = options.method ?? "GET"
    const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`
    const response = await (await this.octokitClient()).request(`${method} ${path}`, {
      ...(options.body !== null && typeof options.body === "object" && !Array.isArray(options.body)
        ? options.body as Record<string, unknown>
        : {}),
    })
    return { data: response.data as T, headers: normalizeHeaders(response.headers), status: response.status }
  }

  async apiPages<T>(endpoint: string, maxPages = 100): Promise<readonly T[]> {
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 1_000) throw new Error("invalid GitHub page limit")
    const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`
    const values: T[] = []
    let pages = 0
    for await (const response of (await this.octokitClient()).paginate.iterator<unknown>(`GET ${path}`, { per_page: 100 })) {
      if (!Array.isArray(response.data)) throw new GitHubError("GitHub returned an invalid paginated response", "unknown")
      values.push(...response.data as T[])
      if (++pages >= maxPages && response.headers.link?.includes('rel="next"')) {
        throw new GitHubError(`GitHub pagination exceeded the configured safety limit of ${maxPages} pages`, "unknown")
      }
    }
    return values
  }

  async assertAvailable(): Promise<void> {
    const until = await this.options.rateLimit?.cooldown()
    if (until !== undefined) {
      throw new GitHubError(`GitHub operations are deferred until ${new Date(until).toISOString()}`, "rate_limit", true, until)
    }
  }

  async diagnostics(): Promise<GitHubApiDiagnostics> {
    if (this.options.rateLimit) return await this.options.rateLimit.diagnostics()
    return {
      host: "github.com",
      resources: {},
      repositories: {},
      recentFailures: [],
    }
  }

  private async octokitClient(): Promise<Octokit> {
    if (this.octokit) return this.octokit
    const octokit = new Octokit({
      auth: await this.getToken(),
      baseUrl: this.options.baseUrl ?? process.env.GITHUB_API_URL ?? DEFAULT_BASE_URL,
      userAgent: "taskfeed",
      ...(this.options.fetch === undefined ? {} : { request: { fetch: this.options.fetch } }),
    })
    octokit.hook.wrap("request", async (request, options) => {
      const url = new URL(options.url, options.baseUrl)
      const basePath = new URL(options.baseUrl).pathname.replace(/\/$/u, "")
      const path = basePath && url.pathname.startsWith(`${basePath}/`) ? url.pathname.slice(basePath.length) : url.pathname
      const operation = `${options.method} ${path.slice(1)}`.replace(/\/\d+(?=\/|$)/gu, "/:number").slice(0, 160)
      const resource = path.startsWith("/search/") ? "search" : path === "/graphql" ? "graphql" : "core"
      await this.reserve(operation, resource)
      try {
        options.request.signal = AbortSignal.timeout(this.options.timeoutMs ?? 30_000)
        const response = await request(options)
        await this.options.rateLimit?.recordResponse(resource, parseRateLimitHeaders(normalizeHeaders(response.headers)))
        return response
      } catch (error) {
        const headers = parseRateLimitHeaders(normalizeHeaders(errorHeaders(error)))
        throw await this.withCooldown(classify(error, headers), resource, headers, operation)
      }
    })
    return this.octokit = octokit
  }

  private async getToken(): Promise<string> {
    if (this.token) return this.token
    const environment = this.options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
    if (environment && environment.trim()) {
      this.token = environment.trim()
      return this.token
    }
    if (!this.authAttempted) {
      this.authAttempted = true
      try {
        const result = await this.options.runner.run("git", ["credential", "fill"], {
          cwd: this.options.cwd,
          timeoutMs: 5_000,
          stdin: "protocol=https\nhost=github.com\n\n",
        })
        if (result.exitCode === 0 && !result.truncated) {
          const password = result.stdout.split(/\r?\n/u)
            .find((line) => line.startsWith("password="))
            ?.slice("password=".length)
          if (password?.trim()) this.token = password.trim()
        }
      } catch {
        // Fall through to the actionable authentication error.
      }
    }
    if (!this.token) {
      throw new GitHubError(
        "GitHub authentication is not configured. Set GITHUB_TOKEN or GH_TOKEN, or configure a Git credential helper for github.com.",
        "auth",
      )
    }
    return this.token
  }

  private async reserve(operation: string, resource: string): Promise<void> {
    if (!this.options.rateLimit) return
    for (;;) {
      const wait = await this.options.rateLimit.reserve(this.options.repository ?? "unknown/unknown", operation, resource)
      if (wait.retryAt !== undefined) {
        this.options.logger?.warn("GitHub operation deferred by shared cooldown", {
          repository: this.options.repository,
          operation,
          resource,
          retryAt: wait.retryAt,
        })
        throw new GitHubError(`GitHub operations are deferred until ${new Date(wait.retryAt).toISOString()}`, "rate_limit", true, wait.retryAt)
      }
      if (!wait.waitMs) return
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait.waitMs!, 1_000)))
    }
  }

  private async withCooldown(
    error: GitHubError,
    resource: string,
    headers: RateLimitHeaders = {},
    operation = "unknown",
  ): Promise<GitHubError> {
    if (!this.options.rateLimit || !error.retryable) return error
    const kind = error.code === "rate_limit" ? "rate_limit" : "transient"
    const retryAt = await this.options.rateLimit.recordFailure({ resource, kind, headers })
    this.options.logger?.warn("GitHub request failed and was deferred", {
      repository: this.options.repository,
      operation,
      resource,
      kind,
      retryAt,
    })
    if (error.retryAt === retryAt) return error
    return new GitHubError(error.message, error.code, error.retryable, Math.max(retryAt, error.retryAt ?? 0), error.status)
  }
}

function errorStatus(error: unknown): number | undefined {
  const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined
  return typeof status === "number" ? status : undefined
}

function errorHeaders(error: unknown): Record<string, unknown> | undefined {
  if (typeof error !== "object" || error === null || !("response" in error)) return undefined
  const response = error.response
  if (typeof response !== "object" || response === null || !("headers" in response)) return undefined
  const headers = response.headers
  return typeof headers === "object" && headers !== null ? headers as Record<string, unknown> : undefined
}

function normalizeHeaders(headers: Record<string, unknown> | undefined): ResponseHeaders {
  if (!headers) return {}
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
}

function classify(error: unknown, headers: RateLimitHeaders = {}): GitHubError {
  if (error instanceof GitHubError) return error
  const status = errorStatus(error)
  const message = error instanceof Error ? error.message : String(error)
  const detail = `${message}${status === undefined ? "" : `\nHTTP ${status}`}`
  const permissionFailure = /resource not accessible|insufficient permission|permission denied|forbidden/iu.test(detail)
  if (
    status === 429 ||
    /rate limit/iu.test(detail) ||
    (headers.retryAfterMs !== undefined && !permissionFailure) ||
    (headers.remaining === 0 && !permissionFailure)
  ) {
    return new GitHubError(`GitHub request was rate limited: ${message}`, "rate_limit", true, undefined, status)
  }
  if (status === 401 || /auth|login|credential|token/iu.test(detail)) {
    return new GitHubError(`GitHub authentication failed: ${message}`, "auth", false, undefined, status)
  }
  if (status === 403 || /forbidden|403/iu.test(detail)) {
    return new GitHubError(message, "forbidden", false, undefined, status)
  }
  if (status === 404 || /not found|404/iu.test(detail)) return new GitHubError(message, "not_found", false, undefined, status)
  if (status === 408 || (status !== undefined && status >= 500 && status <= 504) ||
      /timed out|network|socket|ECONN|ENOTFOUND|abort/iu.test(detail)) {
    return new GitHubError(message, "network", true, undefined, status)
  }
  return new GitHubError(message, "unknown", status === undefined, undefined, status)
}

function parseRateLimitHeaders(headers: ResponseHeaders): RateLimitHeaders {
  const integer = (name: string): number | undefined => {
    const value = Number(headers[name])
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }
  const retryHeader = headers["retry-after"]
  const retrySeconds = retryHeader === undefined ? Number.NaN : Number(retryHeader)
  const retryDate = retryHeader === undefined ? Number.NaN : Date.parse(retryHeader)
  return {
    ...(integer("x-ratelimit-limit") === undefined ? {} : { limit: integer("x-ratelimit-limit") }),
    ...(integer("x-ratelimit-remaining") === undefined ? {} : { remaining: integer("x-ratelimit-remaining") }),
    ...(integer("x-ratelimit-used") === undefined ? {} : { used: integer("x-ratelimit-used") }),
    ...(integer("x-ratelimit-reset") === undefined ? {} : { resetAt: integer("x-ratelimit-reset")! * 1_000 }),
    ...(headers["x-ratelimit-resource"] === undefined ? {} : { resource: headers["x-ratelimit-resource"] }),
    ...(Number.isFinite(retrySeconds) && retrySeconds >= 0
      ? { retryAfterMs: retrySeconds * 1_000 }
      : Number.isFinite(retryDate)
        ? { retryAfterMs: Math.max(0, retryDate - Date.now()) }
        : {}),
  }
}

export function repositoryPath(repository: string): string {
  const [owner, name] = repository.split("/")
  if (!owner || !name || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/iu.test(repository)) throw new Error("invalid GitHub repository")
  return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
}

export function issuePath(repository: string, issueNumber: number): string {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error("invalid issue number")
  return `${repositoryPath(repository)}/issues/${issueNumber}`
}
