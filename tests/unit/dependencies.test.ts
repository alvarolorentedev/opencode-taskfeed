import { describe, expect, it } from "vitest"
import { parseDependencyDeclaration } from "../../src/core/dependencies.js"
import type { DependencyIssueSnapshot, DependencySource } from "../../src/core/ports.js"
import type { LinkedPullRequest, PullRequestInfo } from "../../src/core/types.js"
import { evaluateDependencies, type DependencyLocalJob } from "../../src/runtime/dependencies.js"

function snapshot(
  number: number,
  state: DependencyIssueSnapshot["state"],
  options: { reason?: DependencyIssueSnapshot["stateReason"]; body?: string } = {},
): DependencyIssueSnapshot {
  return {
    repository: "owner/repo",
    number,
    state,
    stateReason: options.reason ?? null,
    body: options.body ?? "",
  }
}

class FakeDependencySource implements DependencySource {
  readonly issues = new Map<number, DependencyIssueSnapshot>()
  readonly links = new Map<number, LinkedPullRequest[]>()
  readonly pulls = new Map<number, PullRequestInfo>()
  readonly issueErrors = new Map<number, Error>()
  readonly linkErrors = new Map<number, Error>()
  linkedReads = 0
  async getDependencyIssue(repository: string, issueNumber: number): Promise<DependencyIssueSnapshot> {
    const error = this.issueErrors.get(issueNumber)
    if (error) throw error
    const value = this.issues.get(issueNumber)
    if (!value) return { repository, number: issueNumber, state: "missing", stateReason: null, body: "" }
    return { ...value, repository, number: issueNumber }
  }
  async listLinkedPullRequests(_repository: string, issueNumber: number): Promise<readonly LinkedPullRequest[]> {
    this.linkedReads += 1
    const error = this.linkErrors.get(issueNumber)
    if (error) throw error
    return this.links.get(issueNumber) ?? []
  }
  async getPullRequest(_repository: string, pullRequestNumber: number): Promise<PullRequestInfo | undefined> {
    return this.pulls.get(pullRequestNumber)
  }
}

type PullRecord = number | { number: number; url?: string }

function recordedPull(value: PullRecord | undefined) {
  if (value === undefined) return null
  const number = typeof value === "number" ? value : value.number
  const url = typeof value === "number" ? undefined : value.url
  return { pullRequestNumber: number, ...(url === undefined ? {} : { pullRequestURL: url }) }
}

function pull(
  number: number,
  state: PullRequestInfo["state"],
  url = `https://github.com/owner/repo/pull/${number}`,
): PullRequestInfo {
  return { number, url, state, headSHA: "c".repeat(40), draft: false }
}

function job(status: DependencyLocalJob["status"], pull?: { gate?: PullRecord; publication?: PullRecord }): DependencyLocalJob {
  return {
    status,
    gate: recordedPull(pull?.gate) as DependencyLocalJob["gate"],
    publication: recordedPull(pull?.publication) as DependencyLocalJob["publication"],
  }
}

async function evaluate(input: {
  source: FakeDependencySource
  body: string
  issueNumber?: number
  findJob?: (taskKey: string) => Promise<DependencyLocalJob | undefined>
  now?: number
}) {
  const issueNumber = input.issueNumber ?? 12
  input.source.issues.set(issueNumber, snapshot(issueNumber, "open", { body: input.body }))
  return await evaluateDependencies({
    repository: "owner/repo",
    issueNumber,
    source: input.source,
    now: input.now ?? 100_000,
    ...(input.findJob === undefined ? {} : { findJob: input.findJob }),
  })
}

describe("dependency declaration parser", () => {
  it("treats issues without a declaration as unchanged", () => {
    expect(parseDependencyDeclaration("Please fix it.\n\nDepends on this later.")).toEqual({ declared: [], errors: [] })
  })

  it("parses case-insensitive declarations, unions lines and deduplicates references", () => {
    expect(
      parseDependencyDeclaration("depends on: #12, #14\n\nText\ndEpEnDs   On:  #14, #15"),
    ).toEqual({ declared: [12, 14, 15], errors: [] })
  })

  it("accepts a trailing inline note only as invalid data, never as a reference", () => {
    const parsed = parseDependencyDeclaration("Depends on: #12, owner/other#3, https://github.com/owner/repo/issues/4, #0, soon")
    expect(parsed.declared).toEqual([12])
    expect(parsed.errors).toHaveLength(4)
    expect(parsed.errors.join(" ")).toMatch(/#0|issue numbers must be positive/)
  })

  it("rejects an empty list and more than twenty references", () => {
    expect(parseDependencyDeclaration("Depends on:").errors[0]).toMatch(/empty issue list/)
    const many = Array.from({ length: 21 }, (_, index) => `#${index + 1}`).join(", ")
    const parsed = parseDependencyDeclaration(`Depends on: ${many}`)
    expect(parsed.declared).toHaveLength(20)
    expect(parsed.errors[0]).toMatch(/limit is 20/)
  })
})

describe("dependency evaluation", () => {
  it("dispatches when the issue declares no dependencies", async () => {
    const state = await evaluate({ source: new FakeDependencySource(), body: "No dependencies here." })
    expect(state).toEqual({ declared: [], checkedAt: 100_000, blockers: [] })
  })

  it("waits for open and reopened prerequisites", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "open", { reason: "reopened" }))
    source.issues.set(15, snapshot(15, "open"))
    const state = await evaluate({ source, body: "Depends on: #14, #15" })
    expect(state.declared).toEqual([14, 15])
    expect(state.blockers.map((blocker) => blocker.issueNumber)).toEqual([14, 15])
    expect(state.blockers[0]?.reason).toContain("still open")
  })

  it("reports self-dependencies and bounded cycles with the path", async () => {
    const self = await evaluate({ source: new FakeDependencySource(), body: "Depends on: #12" })
    expect(self.blockers[0]?.reason).toContain("depends on itself")

    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "open", { body: "Depends on: #15" }))
    source.issues.set(15, snapshot(15, "open", { body: "Depends on: #12" }))
    const cycle = await evaluate({ source, body: "Depends on: #14" })
    expect(cycle.blockers[0]?.reason).toContain("#14 -> #15 -> #12 -> #14")
  })

  it("fails closed for missing, invalid and transient prerequisite reads", async () => {
    const missing = await evaluate({ source: new FakeDependencySource(), body: "Depends on: #14" })
    expect(missing.blockers[0]?.reason).toContain("does not exist")

    const source = new FakeDependencySource()
    source.issueErrors.set(14, new Error("GitHub unavailable"))
    const transient = await evaluate({ source, body: "Depends on: #14" })
    expect(transient.blockers[0]?.reason).toContain("could not be verified")

    const invalid = await evaluate({ source: new FakeDependencySource(), body: "Depends on: #0" })
    expect(invalid.blockers[0]?.issueNumber).toBeNull()
  })

  it("waits for closed prerequisites that are not successful completion", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "not_planned" }))
    source.issues.set(15, snapshot(15, "closed", { reason: "duplicate" }))
    source.issues.set(16, snapshot(16, "closed", { reason: "unknown" }))
    const state = await evaluate({ source, body: "Depends on: #14, #15, #16" })
    expect(state.blockers).toHaveLength(3)
    expect(state.blockers[0]?.reason).toContain("not planned")
    expect(state.blockers[1]?.reason).toContain("duplicate")
    expect(state.blockers[2]?.reason).toContain("unrecognized")
  })

  it("requires a live merged pull request for code prerequisites", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    source.links.set(14, [{ number: 9, url: "https://github.com/owner/repo/pull/9", state: "open" }])
    const unmerged = await evaluate({ source, body: "Depends on: #14" })
    expect(unmerged.blockers[0]?.reason).toContain("pull request #9 is not merged")

    source.links.set(14, [{ number: 9, url: "https://github.com/owner/repo/pull/9", state: "merged" }])
    const merged = await evaluate({ source, body: "Depends on: #14" })
    expect(merged.blockers).toEqual([])
  })

  it("verifies recorded Taskfeed pull requests and fails closed if they cannot be refreshed", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    const merged = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () => job("completed", { gate: 30 }),
    })
    expect(merged.blockers[0]?.reason).toContain("pull request #30 could not be found")

    source.pulls.set(30, {
      number: 30,
      url: "https://github.com/owner/repo/pull/30",
      state: "merged",
      headSHA: "a".repeat(40),
      draft: false,
    })
    const satisfied = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () => job("completed", { gate: 30 }),
    })
    expect(satisfied.blockers).toEqual([])
  })

  it("waits for an unmerged recorded implementation even when a timeline link is merged", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    source.links.set(14, [
      { number: 9, url: "https://github.com/owner/repo/pull/9", state: "merged" },
      { number: 30, url: "https://github.com/owner/repo/pull/30", state: "open" },
    ])
    source.pulls.set(30, pull(30, "open"))
    const state = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () => job("completed", { gate: { number: 30, url: "https://github.com/owner/repo/pull/30" } }),
    })
    expect(state.blockers).toHaveLength(1)
    expect(state.blockers[0]?.issueNumber).toBe(14)
    expect(state.blockers[0]?.reason).toContain("recorded implementation pull request #30 is not merged")
    expect(source.linkedReads).toBe(0)
  })

  it("prefers a merged recorded implementation over unmerged timeline links", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    source.links.set(14, [{ number: 9, url: "https://github.com/owner/repo/pull/9", state: "open" }])
    source.pulls.set(30, pull(30, "merged"))
    const state = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () => job("completed", { gate: { number: 30, url: "https://github.com/owner/repo/pull/30" } }),
    })
    expect(state.blockers).toEqual([])
    expect(source.linkedReads).toBe(0)
  })

  it("never satisfies a recorded pull request whose refreshed identity differs", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    const recorded = { number: 30, url: "https://github.com/owner/repo/pull/30" }
    const evaluateRecorded = async () =>
      await evaluate({
        source,
        body: "Depends on: #14",
        findJob: async () => job("completed", { gate: recorded }),
      })
    const reason = (blockers: Awaited<ReturnType<typeof evaluate>>["blockers"]) => blockers[0]?.reason ?? ""

    source.pulls.set(30, pull(31, "merged"))
    expect(reason((await evaluateRecorded()).blockers)).toContain("no longer matches the recorded repository, number or URL")

    source.pulls.set(30, pull(30, "merged", "https://github.com/other/repo/pull/30"))
    expect(reason((await evaluateRecorded()).blockers)).toContain("no longer matches the recorded repository, number or URL")

    source.pulls.set(30, pull(30, "merged"))
    const mismatchedURL = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () =>
        job("completed", { gate: { number: 30, url: "https://github.com/owner/repo/pull/31" } }),
    })
    expect(reason(mismatchedURL.blockers)).toContain("no longer matches the recorded repository, number or URL")
  })

  it("allows an explicitly closed non-code prerequisite only without unfinished local work", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    const manual = await evaluate({ source, body: "Depends on: #14" })
    expect(manual.blockers).toEqual([])

    const queued = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () => job("queued"),
    })
    expect(queued.blockers[0]?.reason).toContain("queued state, not completed")

    const cancelled = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () => job("cancelled"),
    })
    expect(cancelled.blockers[0]?.reason).toContain("cancelled state, not completed")

    const completed = await evaluate({
      source,
      body: "Depends on: #14",
      findJob: async () => job("completed"),
    })
    expect(completed.blockers).toEqual([])
  })

  it("never satisfies a dependency from a transient associated-PR failure", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    source.linkErrors.set(14, new Error("rate limited"))
    const state = await evaluate({ source, body: "Depends on: #14" })
    expect(state.blockers[0]?.reason).toContain("could not be verified")
  })

  it("ignores cross-repository pull-request references", async () => {
    const source = new FakeDependencySource()
    source.issues.set(14, snapshot(14, "closed", { reason: "completed" }))
    source.links.set(14, [{ number: 9, url: "https://github.com/other/repo/pull/9", state: "merged" }])
    const state = await evaluate({ source, body: "Depends on: #14" })
    expect(state.blockers).toEqual([])
  })

  it("keeps the previous declaration when the issue body cannot be refreshed", async () => {
    const source = new FakeDependencySource()
    source.issueErrors.set(12, new Error("network down"))
    const state = await evaluateDependencies({
      repository: "owner/repo",
      issueNumber: 12,
      source,
      previous: { declared: [14], checkedAt: 1, blockers: [] },
      now: 100_000,
    })
    expect(state.declared).toEqual([14])
    expect(state.blockers[0]?.reason).toContain("Could not refresh issue #12")
  })
})
