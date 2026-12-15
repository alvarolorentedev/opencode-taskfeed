export interface TaskfeedMetadata {
  readonly managed?: boolean
  readonly jobID?: string
  readonly attempt?: number
  readonly executionID?: string
  readonly kind?: string
}

function flat(metadata: Record<string, unknown>, key: string): unknown {
  return metadata[`taskfeed.${key}`]
}

/**
 * Read Taskfeed ownership metadata from either the legacy nested
 * `metadata.taskfeed` object or the shared-adapter flat `taskfeed.*` keys.
 */
export function readTaskfeedMetadata(metadata: Record<string, unknown> | undefined | null): TaskfeedMetadata | undefined {
  if (!metadata) return undefined
  const nestedRaw = metadata.taskfeed
  const nested = nestedRaw && typeof nestedRaw === "object" && !Array.isArray(nestedRaw)
    ? nestedRaw as Record<string, unknown>
    : undefined
  const hasFlat = ["managed", "jobID", "attempt", "executionID", "kind"].some((key) => `taskfeed.${key}` in metadata)
  if (!nested && !hasFlat) return undefined
  const pick = (key: string): unknown => nested && key in nested ? nested[key] : flat(metadata, key)

  const managedRaw = pick("managed")
  const managed = typeof managedRaw === "boolean" ? managedRaw
    : managedRaw === "true" ? true
    : managedRaw === "false" ? false
    : undefined
  const jobIDRaw = pick("jobID")
  const jobID = typeof jobIDRaw === "string" && jobIDRaw.length > 0 ? jobIDRaw : undefined
  const attemptRaw = pick("attempt")
  const attempt = typeof attemptRaw === "number" && Number.isInteger(attemptRaw) && attemptRaw >= 0
    ? attemptRaw
    : typeof attemptRaw === "string" && /^\d+$/u.test(attemptRaw) ? Number(attemptRaw) : undefined
  const executionIDRaw = pick("executionID")
  const executionID = typeof executionIDRaw === "string" && executionIDRaw.length > 0 ? executionIDRaw : undefined
  const kindRaw = pick("kind")
  const kind = typeof kindRaw === "string" && kindRaw.length > 0 ? kindRaw : undefined

  return {
    ...(managed === undefined ? {} : { managed }),
    ...(jobID === undefined ? {} : { jobID }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(executionID === undefined ? {} : { executionID }),
    ...(kind === undefined ? {} : { kind }),
  }
}
