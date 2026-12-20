/** Return only canonical GitHub issue or pull request URLs suitable for external navigation. */
export function safeGitHubUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  const match = /^https:\/\/github\.com\/([^/?#\u0000-\u0020]+)\/([^/?#\u0000-\u0020]+)\/(issues|pull)\/([1-9]\d*)(?:[?#][^\u0000-\u001f]*)?$/u.exec(value)
  if (!match) return undefined
  const [, owner, repository, , number] = match
  if (!owner || !repository || !number) return undefined
  if (owner === "." || owner === ".." || repository === "." || repository === "..") return undefined
  return value
}
