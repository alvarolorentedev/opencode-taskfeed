import type { CommandRunner } from "../../util/process.js"
import { CommandFailure, jsonCommand, runRequired } from "../../util/process.js"
import { redact } from "../../util/redact.js"
import type { Logger } from "../../util/logger.js"
import { GitHubRateLimitStore, type GitHubApiDiagnostics, type RateLimitHeaders } from "../../storage/github-rate-limit.js"

export class GitHubError extends Error {
  readonly retryable: boolean
  readonly code: "auth" | "rate_limit" | "not_found" | "forbidden" | "network" | "unknown"
  readonly retryAt?: number

  constructor(
    message: string,
    code: GitHubError["code"],
    retryable = false,
    retryAt?: number,
  ) {
    super(redact(message))
    this.name = "GitHubError"
    this.code = code
    this.retryable = retryable
    this.retryAt = retryAt
  }
}

export interface GitHubClientOptions {
  readonly runner: CommandRunner
  readonly cwd: string
  readonly timeoutMs?: number
  readonly repository?: string
  readonly logger?: Logger
  readonly rateLimit?: GitHubRateLimitStore
}

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
  readonly body?: unknown
  readonly headers?: Record<string, string>
}

export class GitHubClient {
  private readonly counts = { cliInvocations: 0, knownApiRequests: 0, estimatedApiRequests: 0, unmeasuredApiInvocations: 0 }

  constructor(private readonly options: GitHubClientOptions) {}

  async gh<T = unknown>(args: readonly string[], input?: string): Promise<T> {
    const operation = operationName(args)
    const endpoint = args.find((item) => item === "graphql" || item.startsWith("repos/") || item === "user") ?? ""
    const resource = args.includes("graphql") ? "graphql" : endpoint.startsWith("search/") ? "search" : "core"
    await this.reserve(
      operation,
      resource,
      args[0] === "api" && !args.includes("--paginate"),
      estimatedRemoteCli(args),
      unmeasuredRemoteCli(args),
    )
    try {
      const requestArgs = args[0] === "api" && !args.includes("--include") ? [...args.slice(0, 1), "--include", ...args.slice(1)] : [...args]
      const result = await this.options.runner.run("gh", requestArgs, {
        cwd: this.options.cwd,
        timeoutMs: this.options.timeoutMs ?? 30_000,
        ...(input === undefined ? {} : { stdin: input }),
      })
      const response = parseIncludedResponse(result.stdout)
      const headers = parseRateLimitHeaders(response.headers)
      if (args[0] === "api" && result.exitCode === 0) await this.options.rateLimit?.recordResponse(resource, headers)
      if (result.exitCode !== 0) {
        const error = classify(new CommandFailure({ ...result, stdout: response.body }), headers, response.status)
        throw await this.withCooldown(error, resource, headers, operation)
      }
      if (response.body.trim() === "") return undefined as T
      return jsonCommand<T>(response.body, "gh")
    } catch (error) {
      if (error instanceof GitHubError) throw error
      const classified = classify(error)
      throw await this.withCooldown(classified, resource, {}, operation)
    }
  }

  async api<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    const args = ["api", "--method", options.method ?? "GET", endpoint, "-H", "Accept: application/vnd.github+json"]
    if (options.headers) for (const [key, value] of Object.entries(options.headers)) args.push("-H", `${key}: ${value}`)
    if (options.body !== undefined) {
      args.push("--input", "-")
      return await this.gh<T>(args, JSON.stringify(options.body))
    }
    return await this.gh<T>(args)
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

  async raw(args: readonly string[], timeoutMs = 120_000): Promise<string> {
    const operation = operationName(args)
    await this.reserve(operation, "unknown", false, estimatedRemoteCli(args), unmeasuredRemoteCli(args))
    try {
      return await runRequired(this.options.runner, "gh", [...args], {
        cwd: this.options.cwd,
        timeoutMs,
      })
    } catch (error) {
      const classified = classify(error)
      throw await this.withCooldown(classified, "unknown", {}, operation)
    }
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

  private async reserve(
    operation: string,
    resource: string,
    knownApiRequest: boolean,
    estimatedApiRequest: boolean,
    unmeasuredApiInvocation: boolean,
  ): Promise<void> {
    const countInvocation = () => {
      this.counts.cliInvocations++
      if (knownApiRequest) this.counts.knownApiRequests++
      if (estimatedApiRequest) this.counts.estimatedApiRequests++
      if (unmeasuredApiInvocation) this.counts.unmeasuredApiInvocations++
    }
    if (!this.options.rateLimit) {
      countInvocation()
      return
    }
    for (;;) {
      const wait = await this.options.rateLimit.reserve(
        this.options.repository ?? "unknown/unknown",
        operation,
        resource,
        knownApiRequest,
        estimatedApiRequest,
        unmeasuredApiInvocation,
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
      if (!wait.waitMs) {
        countInvocation()
        return
      }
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
    return new GitHubError(error.message, error.code, error.retryable, Math.max(retryAt, error.retryAt ?? 0))
  }
}

function classify(error: unknown, headers: RateLimitHeaders = {}, status?: number): GitHubError {
  if (error instanceof GitHubError) return error
  const result = error instanceof CommandFailure ? error.result : undefined
  const message = error instanceof Error ? error.message : String(error)
  const detail = `${message}\n${status === undefined ? "" : `HTTP ${status}`}\n${result?.stdout ?? ""}`
  const explicitRateLimit = /HTTP 429\b|secondary rate limit|API rate limit exceeded|rate limit exceeded/iu.test(detail)
  const permissionFailure = /resource not accessible|insufficient permission|permission denied|forbidden/iu.test(detail)
  if (
    explicitRateLimit ||
    (headers.retryAfterMs !== undefined && !permissionFailure) ||
    (headers.remaining === 0 && !permissionFailure)
  ) {
    return new GitHubError(`GitHub request was rate limited: ${message}`, "rate_limit", true)
  }
  if (/HTTP (?:408|50[0234])\b/iu.test(detail)) {
    return new GitHubError(`GitHub is temporarily unavailable: ${message}`, "network", true)
  }
  if (/auth|login|credential|token/iu.test(detail)) {
    return new GitHubError(`GitHub authentication failed: ${message}`, "auth", false)
  }
  if (/not found|404/iu.test(detail)) return new GitHubError(message, "not_found", false)
  if (/forbidden|403/iu.test(detail)) return new GitHubError(message, "forbidden", false)
  if (/timed out|network|socket|ECONN|ENOTFOUND/iu.test(detail)) {
    return new GitHubError(message, "network", true)
  }
  return new GitHubError(message, "unknown", false)
}

function operationName(args: readonly string[]): string {
  if (args[0] === "api") {
    const endpoint = args.find((item) => item === "graphql" || item.startsWith("repos/") || item === "user") ?? "api"
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET"
    return `${method ?? "GET"} ${endpoint.split("?")[0]!.replace(/\/\d+(?=\/|$)/gu, "/:number")}`.slice(0, 160)
  }
  return args.slice(0, 2).join(" ").slice(0, 80)
}

function estimatedRemoteCli(args: readonly string[]): boolean {
  return args[0] === "issue" && args[1] === "edit" || args[0] === "label" && args[1] === "create"
}

function unmeasuredRemoteCli(args: readonly string[]): boolean {
  return args[0] === "label" && args[1] === "list"
}

function parseIncludedResponse(stdout: string): { status?: number; headers: Record<string, string>; body: string } {
  const firstLineEnd = stdout.indexOf("\n")
  const statusLine = stdout.slice(0, firstLineEnd < 0 ? stdout.length : firstLineEnd).trim()
  const statusMatch = /^HTTP\/\S+\s+(\d{3})/iu.exec(statusLine)
  if (!statusMatch) {
    return { headers: {}, body: stdout }
  }
  const boundary = /\r?\n\r?\n/u.exec(stdout)
  if (!boundary || boundary.index === undefined) return { headers: {}, body: stdout }
  const lines = stdout.slice(firstLineEnd + 1, boundary.index).split(/\r?\n/u)
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const separator = line.indexOf(":")
    if (separator <= 0) continue
    headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim()
  }
  return { status: Number(statusMatch[1]), headers, body: stdout.slice(boundary.index + boundary[0].length) }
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
