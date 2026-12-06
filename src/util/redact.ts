const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/gu, "[redacted-github-token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, "[redacted-github-token]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/gu, "[redacted-api-key]"],
  [/\bAKIA[0-9A-Z]{16}\b/gu, "[redacted-aws-key]"],
  [/(authorization\s*:\s*bearer\s+)[^\s]+/giu, "$1[redacted]"],
  [/\b(password|token|secret|api[_-]?key)\s*[=:]\s*["']?[^"'\s]+/giu, "$1=[redacted]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu, "$1[redacted]@"],
]

export function redact(value: string): string {
  let result = value
  for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement)
  return result
}

export function redactRecord(value: unknown): unknown {
  if (typeof value === "string") return redact(value)
  if (Array.isArray(value)) return value.map(redactRecord)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        /token|secret|password|authorization|credential/i.test(key) ? "[redacted]" : redactRecord(item),
      ]),
    )
  }
  return value
}
