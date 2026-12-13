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

export interface GitHubTransport {
  request<T>(input: {
    method: string
    endpoint: string
    body?: unknown
    headers?: Record<string, string>
    signal?: AbortSignal
  }): Promise<{ data: T; headers: Record<string, string>; status: number }>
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
  /** Test/integration transport. Production uses Octokit. */
  readonly transport?: GitHubTransport
}

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
  readonly body?: unknown
  readonly headers?: Record<string, string>
}

const DEFAULT_BASE_URL = "https://api.github.com"

export class GitHubClient {
  private readonly counts = { cliInvocations: 0, knownApiRequests: 0, estimatedApiRequests: 0, unmeasuredApiInvocations: 0 }
  private transport?: GitHubTransport
  private token?: string
  private authAttempted = false

  constructor(private readonly options: GitHubClientOptions) {}

  async api<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    return (await this.apiResponse<T>(endpoint, options)).data
  }

  async apiResponse<T>(endpoint: string, options: RequestOptions = {}): Promise<{ data: T; headers: Record<string, string>; status: number }> {
    const method = options.method ?? "GET"
    const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`
    const operation = `${method} ${endpoint.split("?")[0]!.replace(/\/\d+(?=\/|$)/gu, "/:number")}`.slice(0, 160)
    const resource = endpoint.startsWith("search/") ? "search" : endpoint === "graphql" ? "graphql" : "core"
    await this.reserve(operation, resource)
    try {
      const response = await this.request<T>({ method, endpoint: path, ...(options.body === undefined ? {} : { body: options.body }), ...(options.headers === undefined ? {} : { headers: options.headers }) })
      await this.options.rateLimit?.recordResponse(resource, parseRateLimitHeaders(response.headers))
      return response
    } catch (error) {
      const rawHeaders = errorHeaders(error)
      const headers = parseRateLimitHeaders(rawHeaders)
      const status = errorStatus(error)
      const classified = classify(error, headers, status)
      throw await this.withCooldown(classified, resource, headers, operation)
    }
  }

  async apiPages<T>(endpoint: string, maxPages = 100): Promise<readonly T[]> {
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 1_000) throw new Error("invalid GitHub page limit")
    const [path, query = ""] = endpoint.split("?", 2)
    const base = new URLSearchParams(query)
    const values: T[] = []
    for (let page = 1; page <= maxPages; page++) {
      const params = new URLSearchParams(base)
      params.set("per_page", "100")
      params.set("page", String(page))
      const batch = await this.api<unknown>(`${path}?${params.toString()}`)
      if (!Array.isArray(batch)) throw new GitHubError("GitHub returned an invalid paginated response", "unknown")
      values.push(...batch as T[])
      if (batch.length < 100) return values
    }
    throw new GitHubError(`GitHub pagination exceeded the configured safety limit of ${maxPages} pages`, "unknown")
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
      ...this.counts,
      resources: {},
      repositories: {},
      recentFailures: [],
    }
  }

  private async request<T>(input: {
    method: string
    endpoint: string
    body?: unknown
    headers?: Record<string, string>
  }): Promise<{ data: T; headers: Record<string, string>; status: number }> {
    const transport = await this.getTransport()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000)
    try {
      return await transport.request<T>({ ...input, signal: controller.signal })
    } finally {
      clearTimeout(timeout)
    }
  }

  private async getTransport(): Promise<GitHubTransport> {
    if (this.transport) return this.transport
    if (this.options.transport) {
      this.transport = this.options.transport
      return this.transport
    }
    const token = await this.getToken()
    const octokit = new Octokit({
      auth: token,
      baseUrl: this.options.baseUrl ?? process.env.GITHUB_API_URL ?? DEFAULT_BASE_URL,
      userAgent: "taskfeed",
    })
    this.transport = {
      request: async <T>(input: { method: string; endpoint: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal }) => {
        const payload = input.body !== null && typeof input.body === "object" && !Array.isArray(input.body)
          ? input.body as Record<string, unknown>
          : {}
        const response = await octokit.request(`${input.method} ${input.endpoint}`, {
          ...payload,
          ...(input.headers === undefined ? {} : { headers: input.headers }),
          request: { signal: input.signal },
        })
        return {
          data: response.data as T,
          headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key.toLowerCase(), String(value)])),
          status: response.status,
        }
      },
    }
    return this.transport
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
    this.counts.cliInvocations++
    this.counts.knownApiRequests++
    if (!this.options.rateLimit) return
    for (;;) {
      const wait = await this.options.rateLimit.reserve(
        this.options.repository ?? "unknown/unknown",
        operation,
        resource,
        true,
        false,
        false,
      )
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
  if (typeof error !== "object" || error === null) return undefined
  const status = "status" in error ? error.status : undefined
  return typeof status === "number" ? status : undefined
}

function errorHeaders(error: unknown): Record<string, string> {
  if (typeof error !== "object" || error === null || !("response" in error)) return {}
  const response = error.response
  if (typeof response !== "object" || response === null || !("headers" in response)) return {}
  const headers = response.headers
  if (headers === null || typeof headers !== "object") return {}
  return Object.fromEntries(Object.entries(headers as Record<string, unknown>).map(([key, value]) => [key.toLowerCase(), String(value)]))
}

function classify(error: unknown, headers: RateLimitHeaders = {}, status?: number): GitHubError {
  if (error instanceof GitHubError) return error
  const message = error instanceof Error ? error.message : String(error)
  const detail = `${message}${status === undefined ? "" : `\nHTTP ${status}`}`
  const explicitRateLimit = /HTTP 429\b|secondary rate limit|API rate limit exceeded|rate limit exceeded/iu.test(detail)
  const permissionFailure = /resource not accessible|insufficient permission|permission denied|forbidden/iu.test(detail)
  if (
    status === 429 ||
    explicitRateLimit ||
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

function parseRateLimitHeaders(headers: Record<string, string>): RateLimitHeaders {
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
