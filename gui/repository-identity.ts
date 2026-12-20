const SHORTHAND = /^[\w.-]+\/[\w.-]+$/u
const SCP = /^(?:[^@/]+@)?([^:/]+):(.+)$/u

function trimGit(value: string): string {
  return value.replace(/[\\/]+$/u, "").replace(/\.git$/iu, "")
}

function segmentIdentity(host: string, repositoryPath: string): string {
  const cleanHost = host.toLowerCase()
  const cleanPath = trimGit(repositoryPath).replace(/^\/+/u, "")
  const foldedPath = cleanHost === "github.com" ? cleanPath.toLowerCase() : cleanPath
  return `${cleanHost}/${foldedPath}`
}

export function repositoryIdentity(value: string | null | undefined): string | null {
  const raw = value?.trim()
  if (!raw) return null
  if (SHORTHAND.test(raw)) return `github.com/${trimGit(raw).toLowerCase()}`
  if (/^file:/iu.test(raw) || raw.startsWith("/") || raw.startsWith(".")) return null
  const scp = SCP.exec(raw)
  if (scp && !raw.includes("://")) return segmentIdentity(scp[1]!, scp[2]!)
  const url = /^[a-z][\w+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?(\/.*)?$/iu.exec(raw)
  return url ? segmentIdentity(url[1]!, url[2] ?? "") : null
}

export function repositoryIdentityFor(repository: string | null | undefined, fallback: string): string {
  return repositoryIdentity(repository) ?? `checkout:${fallback}`
}

export function repositoryDisplayName(repository: string | null | undefined, fallback: string): string {
  const raw = repository?.trim()
  if (!raw) return fallback.split(/[\\/]/u).filter(Boolean).at(-1) ?? fallback
  const identity = repositoryIdentity(raw)
  if (!identity) return raw
  const slash = identity.indexOf("/")
  const host = identity.slice(0, slash)
  const path = identity.slice(slash + 1)
  return host === "github.com" ? path : `${host}/${path}`
}
