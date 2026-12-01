/** Return only canonical GitHub issue or pull request URLs suitable for external navigation. */
export function safeGitHubUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (
      url.protocol !== "https:" ||
      url.hostname !== "github.com" ||
      (url.port !== "" && url.port !== "443") ||
      url.username !== "" ||
      url.password !== ""
    ) return undefined
    const path = url.pathname.split("/").filter(Boolean)
    if (path.length !== 4 || !path[0] || !path[1] || !["issues", "pull"].includes(path[2] ?? "") || !/^[1-9]\d*$/u.test(path[3] ?? "")) {
      return undefined
    }
    return url.href
  } catch {
    return undefined
  }
}
