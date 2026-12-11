import { parseDependencyDeclaration } from "../core/dependencies.js"
import { taskKeyFor } from "../core/state.js"
import type { DependencyIssueSnapshot, DependencySource } from "../core/ports.js"
import type { DependencyBlocker, DependencyState, Job, LinkedPullRequest } from "../core/types.js"
import { errorMessage } from "./provider-utils.js"

const DEFAULT_DEPENDENCY_POLL_MS = 30_000
const MAX_GRAPH_NODES = 50
const MAX_GRAPH_DEPTH = 8
const MAX_REASON_LENGTH = 500

type SnapshotResult = DependencyIssueSnapshot | { readonly error: string }

/** The local durable fields dependency evaluation reads for a prerequisite. */
export type DependencyLocalJob = Pick<Job, "status" | "gate" | "publication">

export interface DependencyEvaluationInput {
  readonly repository: string
  readonly issueNumber: number
  readonly source: DependencySource
  readonly previous?: DependencyState
  readonly now: number
  readonly findJob?: (taskKey: string) => Promise<DependencyLocalJob | undefined>
  readonly signal?: AbortSignal
}

/** True while persisted evidence is fresh enough for scheduler dispatch. */
export function dependencyEvidenceFresh(
  state: DependencyState | undefined,
  now: number,
  pollIntervalMs = DEFAULT_DEPENDENCY_POLL_MS,
): boolean {
  return state !== undefined && now >= state.checkedAt && now - state.checkedAt < pollIntervalMs
}

/** The user-facing waiting reason; blockers are data, never instructions. */
export function dependencyQueueReason(state: DependencyState): string {
  const details = state.blockers.map((blocker) =>
    blocker.issueNumber === null ? blocker.reason : `#${blocker.issueNumber} ${blocker.reason}`,
  )
  return `Waiting for dependencies: ${details.join("; ")}`.slice(0, 2_000)
}

function blocker(issueNumber: number | null, reason: string): DependencyBlocker {
  return { issueNumber, reason: reason.slice(0, MAX_REASON_LENGTH) }
}

function normalizePullURL(url: string): string {
  return url.trim().replace(/\/+$/u, "").toLowerCase()
}

function sameRepositoryPull(url: string, repository: string, number: number): boolean {
  return normalizePullURL(url) === normalizePullURL(`https://github.com/${repository}/pull/${number}`)
}

interface RecordedPull {
  readonly number: number
  readonly urls: readonly string[]
}

/** Gate and publication pointers recorded by a prerequisite's own Taskfeed job. */
function recordedPulls(local: DependencyLocalJob | undefined): RecordedPull[] {
  const byNumber = new Map<number, Set<string>>()
  const add = (number: number | undefined, url: string | undefined) => {
    if (number === undefined) return
    const urls = byNumber.get(number) ?? new Set<string>()
    if (url !== undefined) urls.add(url)
    byNumber.set(number, urls)
  }
  add(local?.gate?.pullRequestNumber, local?.gate?.pullRequestURL)
  if (local?.publication?.status !== "pending") add(local?.publication?.pullRequestNumber, local?.publication?.pullRequestURL)
  return [...byNumber.entries()]
    .sort(([left], [right]) => left - right)
    .map(([number, urls]) => ({ number, urls: [...urls] }))
}

type RecordedPullCheck =
  | { readonly number: number; readonly merged: true }
  | { readonly number: number; readonly merged: false; readonly reason: string }

/**
 * A recorded implementation pull request is authoritative: only a verified,
 * identity-matching, merged pull request can represent integration. The read
 * may be shared with the current scheduler observation window; dispatch still
 * re-reads remote state before admission.
 */
async function verifyRecordedPull(
  repository: string,
  recorded: RecordedPull,
  source: DependencySource,
  signal: AbortSignal | undefined,
): Promise<RecordedPullCheck> {
  try {
    const fresh = await source.getPullRequest(repository, recorded.number, { ...(signal === undefined ? {} : { signal }) })
    if (!fresh) return { number: recorded.number, merged: false, reason: "could not be found" }
    if (
      fresh.number !== recorded.number ||
      !sameRepositoryPull(fresh.url, repository, recorded.number) ||
      (recorded.urls.length > 0 &&
        !recorded.urls.some((url) => normalizePullURL(url) === normalizePullURL(fresh.url)))
    ) {
      return {
        number: recorded.number,
        merged: false,
        reason: "no longer matches the recorded repository, number or URL",
      }
    }
    return fresh.state === "merged"
      ? { number: recorded.number, merged: true }
      : { number: recorded.number, merged: false, reason: "is not merged" }
  } catch (error) {
    return { number: recorded.number, merged: false, reason: `could not be verified: ${errorMessage(error)}` }
  }
}

/**
 * Evaluates a queued job's declared prerequisites from fresh source evidence.
 * Any uncertainty becomes a blocker: a temporary provider failure must never
 * satisfy a dependency. The caller owns throttling and durable persistence.
 */
export async function evaluateDependencies(input: DependencyEvaluationInput): Promise<DependencyState> {
  const { repository, issueNumber, source, previous, now, findJob, signal } = input
  const snapshots = new Map<number, SnapshotResult>()
  const load = async (number: number): Promise<SnapshotResult> => {
    const cached = snapshots.get(number)
    if (cached) return cached
    let result: SnapshotResult
    try {
      const snapshot = await source.getDependencyIssue(repository, number, signal)
      result =
        snapshot.repository !== repository || snapshot.number !== number
          ? { error: `the response identity did not match issue #${number}` }
          : snapshot
    } catch (error) {
      result = { error: errorMessage(error) }
    }
    snapshots.set(number, result)
    return result
  }

  const own = await load(issueNumber)
  if ("error" in own) {
    return {
      declared: previous?.declared ?? [],
      checkedAt: now,
      blockers: [blocker(null, `Could not refresh issue #${issueNumber} while checking dependencies: ${own.error}`)],
    }
  }
  if (own.state !== "open" && own.state !== "closed") {
    return {
      declared: previous?.declared ?? [],
      checkedAt: now,
      blockers: [blocker(null, `Issue #${issueNumber} ${own.state === "missing" ? "does not exist or is inaccessible" : "is not a valid issue"}`)],
    }
  }

  const parsed = parseDependencyDeclaration(own.body)
  const blockers: DependencyBlocker[] = parsed.errors.map((reason) => blocker(null, reason))

  for (const reference of parsed.declared) {
    if (reference === issueNumber) {
      blockers.push(blocker(reference, "depends on itself"))
      continue
    }
    const snapshot = await load(reference)
    if ("error" in snapshot) {
      blockers.push(blocker(reference, `could not be verified: ${snapshot.error}`))
      continue
    }
    if (snapshot.state === "missing") {
      blockers.push(blocker(reference, "does not exist or is inaccessible"))
      continue
    }
    if (snapshot.state === "invalid") {
      blockers.push(blocker(reference, "is not a valid issue in the configured repository"))
      continue
    }
    if (snapshot.state === "open") {
      const cycle = await findCycle(reference, issueNumber, load)
      blockers.push(
        blocker(reference, cycle ? `is still open; dependency cycle ${cycle.map((number) => `#${number}`).join(" -> ")}` : "is still open"),
      )
      continue
    }
    if (snapshot.stateReason === "not_planned") {
      blockers.push(blocker(reference, "was closed as not planned, which is not successful completion"))
      continue
    }
    if (snapshot.stateReason === "duplicate") {
      blockers.push(blocker(reference, "was closed as a duplicate, which is not successful completion"))
      continue
    }
    if (snapshot.stateReason === "reopened") {
      blockers.push(blocker(reference, "was closed with state reason reopened; completion is unresolved"))
      continue
    }
    if (snapshot.stateReason === "unknown") {
      blockers.push(blocker(reference, "was closed with an unrecognized state reason; completion is unresolved"))
      continue
    }
    // The adapter contract types these fields, but an unexpected runtime value
    // must still fail closed rather than reaching the completion rules.
    if ((snapshot.state as string) !== "closed" || (snapshot.stateReason !== null && snapshot.stateReason !== "completed")) {
      blockers.push(blocker(reference, "has an unrecognized state or completion reason"))
      continue
    }

    // Closed as completed (or legacy closed without a reason): only a live
    // merged pull request or an explicit non-code completion may satisfy it.
    let local: DependencyLocalJob | undefined
    try {
      local = await findJob?.(taskKeyFor(repository, reference))
    } catch (error) {
      blockers.push(blocker(reference, `local Taskfeed state could not be read: ${errorMessage(error)}`))
      continue
    }
    const recorded = recordedPulls(local)
    if (recorded.length > 0) {
      // A recorded Taskfeed artifact is authoritative; timeline links cannot
      // stand in for an unmerged or unverifiable recorded implementation.
      const checks: Extract<RecordedPullCheck, { merged: false }>[] = []
      let satisfied = false
      for (const pull of recorded) {
        const check = await verifyRecordedPull(repository, pull, source, signal)
        if (check.merged) {
          satisfied = true
          break
        }
        checks.push(check)
      }
      if (satisfied) continue
      const allUnmerged = checks.every((check) => check.reason === "is not merged")
      blockers.push(
        blocker(
          reference,
          allUnmerged
            ? `is closed but its recorded implementation ${
                checks.length === 1 ? "pull request" : "pull requests"
              } ${checks.map((check) => `#${check.number}`).join(", ")} ${checks.length === 1 ? "is" : "are"} not merged`
            : `is closed but its recorded implementation ${
                checks.length === 1 ? "pull request" : "pull requests"
              } ${checks.map((check) => `#${check.number} ${check.reason}`).join("; ")}`,
        ),
      )
      continue
    }

    let links: readonly LinkedPullRequest[]
    try {
      links = await source.listLinkedPullRequests(repository, reference, signal)
    } catch (error) {
      blockers.push(blocker(reference, `is closed but its associated pull requests could not be verified: ${errorMessage(error)}`))
      continue
    }
    const associated = new Set<number>()
    let merged = false
    for (const link of links) {
      if (local?.publication?.status === "pending" && link.number === local.publication.pullRequestNumber) continue
      if (!Number.isSafeInteger(link.number) || link.number <= 0) continue
      if (!sameRepositoryPull(link.url, repository, link.number)) continue
      associated.add(link.number)
      if (link.state === "merged") merged = true
    }
    if (merged) continue
    if (associated.size > 0) {
      blockers.push(
        blocker(
          reference,
          `is closed but ${associated.size === 1 ? "pull request" : "pull requests"} ${[...associated]
            .sort((left, right) => left - right)
            .map((number) => `#${number}`)
            .join(", ")} ${associated.size === 1 ? "is" : "are"} not merged`,
        ),
      )
      continue
    }
    if (local && local.status !== "completed") {
      blockers.push(blocker(reference, `has a Taskfeed job in ${local.status} state, not completed`))
    }
  }

  return { declared: [...parsed.declared], checkedAt: now, blockers }
}

/**
 * Bounded depth-first search through currently open declarations. It reports
 * the first cycle reachable from a blocking prerequisite, including one that
 * loops back to the job being evaluated.
 */
async function findCycle(
  start: number,
  owner: number,
  load: (number: number) => Promise<SnapshotResult>,
): Promise<number[] | undefined> {
  let visitedNodes = 0
  const explored = new Set<number>([start])
  const walk = async (current: number, path: number[]): Promise<number[] | undefined> => {
    if (++visitedNodes > MAX_GRAPH_NODES || path.length > MAX_GRAPH_DEPTH) return undefined
    const snapshot = await load(current)
    if ("error" in snapshot || snapshot.state !== "open") return undefined
    const refs = parseDependencyDeclaration(snapshot.body).declared.filter((number) => number !== current)
    for (const next of refs) {
      if (next === owner) return [...path, owner, start]
      const index = path.indexOf(next)
      if (index >= 0) return [...path.slice(index), next]
      if (explored.has(next)) continue
      explored.add(next)
      const found = await walk(next, [...path, next])
      if (found) return found
    }
    return undefined
  }
  return await walk(start, [start])
}
