import type { CommandRunner } from "../../src/util/process.js"
import type { GitHubTransport } from "../../src/sources/github/client.js"

function parseIncluded(stdout: string): { status?: number; headers: Record<string, string>; body: string } {
  const firstLineEnd = stdout.indexOf("\n")
  const statusLine = stdout.slice(0, firstLineEnd < 0 ? stdout.length : firstLineEnd).trim()
  const statusMatch = /^HTTP\/\S+\s+(\d{3})/iu.exec(statusLine)
  if (!statusMatch) return { headers: {}, body: stdout }
  const boundary = /\r?\n\r?\n/u.exec(stdout)
  if (!boundary) return { headers: {}, body: stdout }
  const headers: Record<string, string> = {}
  for (const line of stdout.slice(firstLineEnd + 1, boundary.index).split(/\r?\n/u)) {
    const separator = line.indexOf(":")
    if (separator <= 0) continue
    headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim()
  }
  return { status: Number(statusMatch[1]), headers, body: stdout.slice(boundary.index + boundary[0].length) }
}

/** Test-only adapter that preserves the existing fake `gh` fixtures. */
export function ghTransport(runner: CommandRunner, cwd = "/tmp"): GitHubTransport {
  return {
    async request<T>(input: { method: string; endpoint: string; body?: unknown; headers?: Record<string, string> }) {
      const endpoint = input.endpoint.replace(/^\/+/, "")
      const args = ["api", "--include", "--method", input.method, endpoint, "-H", "Accept: application/vnd.github+json"]
      for (const [key, value] of Object.entries(input.headers ?? {})) args.push("-H", `${key}: ${value}`)
      const stdin = input.body === undefined ? undefined : JSON.stringify(input.body)
      if (stdin !== undefined) args.push("--input", "-")
      const result = await runner.run("gh", args, { cwd, ...(stdin === undefined ? {} : { stdin }) })
      const response = parseIncluded(result.stdout)
      if (result.exitCode !== 0) {
        throw Object.assign(new Error(response.body.trim() || result.stderr || "GitHub request failed"), {
          status: response.status,
          response: { headers: response.headers },
        })
      }
      return {
        data: (response.body.trim() ? JSON.parse(response.body) : undefined) as T,
        headers: response.headers,
        status: response.status ?? 200,
      }
    },
  }
}
