import type { CommandRunner } from "../../util/process.js"
import { jsonCommand, runRequired } from "../../util/process.js"
import { redact } from "../../util/redact.js"

export class GitHubError extends Error {
  readonly retryable: boolean
  readonly code: "auth" | "rate_limit" | "not_found" | "forbidden" | "network" | "unknown"

  constructor(
    message: string,
    code: GitHubError["code"],
    retryable = false,
  ) {
    super(redact(message))
    this.name = "GitHubError"
    this.code = code
    this.retryable = retryable
  }
}

export interface GitHubClientOptions {
  readonly runner: CommandRunner
  readonly cwd: string
  readonly timeoutMs?: number
}

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"
  readonly body?: unknown
  readonly headers?: Record<string, string>
}

export class GitHubClient {
  constructor(private readonly options: GitHubClientOptions) {}

  async gh<T = unknown>(args: readonly string[], input?: string): Promise<T> {
    try {
      const stdout = await runRequired(this.options.runner, "gh", [...args], {
        cwd: this.options.cwd,
        timeoutMs: this.options.timeoutMs ?? 30_000,
        ...(input === undefined ? {} : { stdin: input }),
      })
      if (stdout.trim() === "") return undefined as T
      return jsonCommand<T>(stdout, "gh")
    } catch (error) {
      throw classify(error)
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

  async raw(args: readonly string[], timeoutMs = 120_000): Promise<string> {
    try {
      return await runRequired(this.options.runner, "gh", [...args], {
        cwd: this.options.cwd,
        timeoutMs,
      })
    } catch (error) {
      throw classify(error)
    }
  }
}

function classify(error: unknown): GitHubError {
  if (error instanceof GitHubError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (/rate limit|HTTP 429/iu.test(message)) {
    return new GitHubError(`GitHub request was rate limited: ${message}`, "rate_limit", true)
  }
  if (/HTTP (?:408|50[0234])\b/iu.test(message)) {
    return new GitHubError(`GitHub is temporarily unavailable: ${message}`, "network", true)
  }
  if (/auth|login|credential|token/iu.test(message)) {
    return new GitHubError(`GitHub authentication failed: ${message}`, "auth", false)
  }
  if (/not found|404/iu.test(message)) return new GitHubError(message, "not_found", false)
  if (/forbidden|403/iu.test(message)) return new GitHubError(message, "forbidden", false)
  if (/timed out|network|socket|ECONN|ENOTFOUND/iu.test(message)) {
    return new GitHubError(message, "network", true)
  }
  return new GitHubError(message, "unknown", false)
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
