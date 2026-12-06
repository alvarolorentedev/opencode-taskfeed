const DECLARATION = /^\s*depends\s+on\s*:\s*(.*)$/iu
const REFERENCE = /^#([1-9]\d*)$/u

/** A dependency declaration larger than this is rejected rather than traversed. */
export const MAX_DEPENDENCY_REFS = 20
const MAX_DEPENDENCY_ERRORS = 5

export interface DependencyDeclaration {
  /** Same-repository issue numbers, deduplicated across declaration lines. */
  readonly declared: readonly number[]
  /** Declaration problems that must keep the job waiting until corrected. */
  readonly errors: readonly string[]
}

/**
 * Extracts `Depends on: #12, #14` lines from an issue body. The text is data:
 * it never grants authorization, and malformed declarations fail closed.
 */
export function parseDependencyDeclaration(body: string): DependencyDeclaration {
  const declared: number[] = []
  const errors: string[] = []
  const seen = new Set<number>()
  let count = 0
  const pushError = (message: string): void => {
    if (errors.length < MAX_DEPENDENCY_ERRORS) errors.push(message)
    else if (errors.length === MAX_DEPENDENCY_ERRORS) errors.push("Additional dependency declaration errors were omitted")
  }
  for (const line of body.split(/\r?\n/u)) {
    const match = DECLARATION.exec(line)
    if (!match) continue
    const value = match[1]!.trim()
    if (!value) {
      pushError("A Depends on declaration has an empty issue list")
      continue
    }
    for (const part of value.split(",")) {
      const token = part.trim()
      if (!token) {
        pushError("A Depends on declaration contains an empty reference")
        continue
      }
      const reference = REFERENCE.exec(token)
      if (!reference) {
        pushError(`Invalid dependency "${token.slice(0, 80)}": use #<issue number> from the same repository`)
        continue
      }
      const number = Number(reference[1])
      if (!Number.isSafeInteger(number) || number <= 0) {
        pushError(`Invalid dependency "${token.slice(0, 80)}": issue numbers must be positive integers`)
        continue
      }
      if (seen.has(number)) continue
      seen.add(number)
      count++
      // Keep the returned list bounded even when the declaration is invalid.
      if (declared.length < MAX_DEPENDENCY_REFS) declared.push(number)
    }
  }
  if (count > MAX_DEPENDENCY_REFS) {
    pushError(`Too many dependencies (${count}); the limit is ${MAX_DEPENDENCY_REFS} per issue`)
  }
  return { declared, errors }
}
