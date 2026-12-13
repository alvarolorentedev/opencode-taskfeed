import type { CommandRunner } from "../util/process.js"

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u

export class RepositoryResolutionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RepositoryResolutionError"
  }
}

/** Parses only GitHub remotes and never retains embedded credentials. */
export function parseGitHubRemote(remote: string): string | undefined {
  const value = remote.trim()
  let host: string | undefined
  let pathname: string | undefined

  const scp = /^[^@\s]+@([^:\s]+):(.+)$/u.exec(value)
  if (scp) {
    host = scp[1]
    pathname = scp[2]
  } else {
    try {
      const url = new URL(value)
      host = url.hostname
      pathname = decodeURIComponent(url.pathname)
    } catch {
      if (/^github\.com\//iu.test(value)) {
        host = "github.com"
        pathname = value.slice("github.com/".length)
      }
    }
  }

  if (!host || !pathname || host.toLowerCase() !== "github.com") return undefined
  const normalized = pathname.replace(/^\/+/u, "").replace(/\.git$/u, "").replace(/\/+$/u, "")
  return REPOSITORY.test(normalized) ? normalized : undefined
}

export async function discoverRepository(
  runner: CommandRunner,
  canonicalDirectory: string,
  configured: string | "auto",
  signal?: AbortSignal,
): Promise<string> {
  if (configured !== "auto") return configured
  const remotes = await runner.run("git", ["remote"], { cwd: canonicalDirectory, timeoutMs: 10_000 })
  if (remotes.exitCode !== 0 || remotes.truncated) {
    throw new RepositoryResolutionError("could not list Git remotes; set source.repository explicitly")
  }
  const names = remotes.stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean)
  const preferred = names.includes("origin") ? ["origin"] : names
  if (preferred.length === 0) {
    throw new RepositoryResolutionError("no Git remotes found; set source.repository explicitly")
  }
  const found = new Map<string, string>()
  for (const name of preferred) {
    if (signal?.aborted) throw new Error("repository discovery cancelled")
    const result = await runner.run("git", ["remote", "get-url", name], { cwd: canonicalDirectory, timeoutMs: 10_000 })
    if (result.truncated) {
      throw new RepositoryResolutionError("Git remote output was incomplete; set source.repository explicitly")
    }
    if (result.exitCode !== 0) continue
    const repository = parseGitHubRemote(result.stdout)
    if (repository) found.set(name, repository)
  }
  const unique = [...new Set(found.values())]
  if (unique.length === 1) return unique[0]!
  if (unique.length === 0) {
    throw new RepositoryResolutionError("no GitHub remote found; set source.repository explicitly")
  }
  throw new RepositoryResolutionError(
    "multiple GitHub remotes found; set source.repository explicitly to choose one",
  )
}
