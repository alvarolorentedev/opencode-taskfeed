import { describe, expect, it } from "vitest"
import { aggregateJobSummary, dashboardModel, filterAggregateJobs, projectFilterValue } from "../../src/ui/view-model.js"
import type { ProjectCatalogEntry, ProjectJob, ProjectOverview } from "../../src/project-contract.js"

function entry(id: string, canonical: string, issue: ProjectCatalogEntry["issue"] = null): ProjectCatalogEntry {
  return {
    project: { id, canonical },
    name: id,
    archived: false,
    availability: issue === "checkout_unavailable" ? "unavailable" : "available",
    issue,
    inspection: {
      project: { id, canonical },
      config: "valid",
      repository: "owner/" + id,
      automation: { enabled: true, paused: false },
      shouldActivate: true,
      issue,
    },
    active: issue === null,
  }
}

function overview(id: string, canonical: string, values: Partial<ProjectOverview["counts"]> = {}): ProjectOverview {
  return {
    project: { id, canonical },
    config: { status: "valid", path: canonical + "/.taskfeed.yaml", repository: "owner/" + id, execution: null, error: null },
    scheduler: {
      enabled: true,
      paused: false,
      leader: true,
      ready: true,
      concurrency: 1,
      running: 0,
      globalUsed: 1,
      globalLimit: 2,
      globalAmbiguous: 0,
      capacityAvailable: true,
      pollIntervalSeconds: 60,
      lastPollAt: null,
      lastSuccessfulPollAt: null,
      lastError: null,
    },
    counts: {
      discovered: 0,
      queued: 0,
      starting: 0,
      running: 0,
      awaiting_approval: 0,
      integrating: 0,
      blocked: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      ...values,
    },
    jobs: [],
  }
}

function job(project: ProjectOverview["project"], jobID: string, overrides: Partial<ProjectJob> = {}): ProjectJob {
  return {
    project,
    jobID,
    status: "queued",
    priority: "normal",
    execution: { type: "agent", name: "build" },
    attempts: 0,
    sessionID: null,
    runID: null,
    workspaceDirectory: null,
    pullRequestURL: null,
    pullRequestNumber: null,
    integrationStatus: null,
    blocker: null,
    lastError: null,
    executionOutcome: null,
    queueReason: null,
    updatedAt: 1,
    task: {
      repository: "owner/" + project.id,
      issueNumber: 1,
      issueURL: "https://github.com/owner/" + project.id + "/issues/1",
      title: jobID,
    },
    ...overrides,
  }
}

describe("dashboard view model", () => {
  it("counts every active lane, including integrating and failed jobs", () => {
    const first = entry("a", "/repo/a")
    const second = entry("b", "/repo/b")
    const a = overview("a", "/repo/a", {
      discovered: 1, starting: 1, awaiting_approval: 2, integrating: 1, blocked: 1, failed: 1,
    })
    const b = overview("b", "/repo/b", { queued: 2, running: 1 })
    a.jobs.push(
      job(a.project, "blocked", { status: "blocked", blocker: "Session unavailable", updatedAt: 30 }),
      job(a.project, "review", { status: "awaiting_approval", pullRequestNumber: 9, updatedAt: 20 }),
      job(a.project, "integrating", { status: "integrating", integrationStatus: "running", updatedAt: 10 }),
    )
    b.jobs.push(job(b.project, "queued", { status: "queued", queueReason: "Waiting for capacity" }))

    const model = dashboardModel({
      entries: [first, second],
      overviews: new Map([
        ["a\u0000/repo/a", a],
        ["b\u0000/repo/b", b],
      ]),
      capacity: { limit: 2, used: 1, ambiguous: 0 },
    })
    expect(model.queued).toBe(3)
    expect(model.running).toBe(2)
    expect(model.reviews).toBe(2)
    expect(model.integrating).toBe(1)
    expect(model.interventions).toBe(2)
    expect(model.capacityInconsistent).toBe(false)
    expect(model.jobs.map((item) => item.status)).toEqual([
      "queued", "awaiting_approval", "integrating", "blocked",
    ])
    expect(model.jobs[0]?.summary).toBe("Waiting for capacity")
    expect(model.jobs[3]?.summary).toBe("Session unavailable")
  })

  it("summarizes integration, PR and failure state without inventing progress", () => {
    const project = { id: "a", canonical: "/repo/a" }
    expect(aggregateJobSummary(job(project, "integrating", { status: "integrating" }))).toBe("Integrating")
    expect(aggregateJobSummary(job(project, "review", { status: "awaiting_approval", pullRequestNumber: 3 }))).toBe("PR #3")
    expect(aggregateJobSummary(job(project, "failed", { status: "failed", lastError: "boom" }))).toBe("boom")
    expect(aggregateJobSummary(job(project, "queued", { status: "queued", queueReason: "Waiting for capacity" }))).toBe("Waiting for capacity")
  })

  it("keeps identical job IDs and issue numbers distinct across projects", () => {
    const first = entry("a", "/repo/a")
    const second = entry("b", "/repo/b")
    const a = overview("a", "/repo/a")
    const b = overview("b", "/repo/b")
    a.jobs.push(job(a.project, "same", { status: "running", updatedAt: 10 }))
    b.jobs.push(job(b.project, "same", { status: "blocked", updatedAt: 20, task: {
      repository: "owner/b", issueNumber: 7, issueURL: "https://github.com/owner/b/issues/7", title: "Same issue",
    } }))

    const model = dashboardModel({
      entries: [first, second],
      overviews: new Map([
        ["a\u0000/repo/a", a],
        ["b\u0000/repo/b", b],
      ]),
    })
    expect(model.jobs).toHaveLength(2)
    expect(new Set(model.jobs.map((item) => item.key)).size).toBe(2)
    expect(projectFilterValue(a.project)).not.toContain("\u0000")
    expect(projectFilterValue(a.project)).not.toBe(projectFilterValue(b.project))
    expect(filterAggregateJobs(model.jobs, { project: projectFilterValue(a.project) }).map((item) => item.job.project.id)).toEqual(["a"])
    expect(filterAggregateJobs(model.jobs, { project: projectFilterValue(b.project) }).map((item) => item.job.task.issueNumber)).toEqual([7])
    expect(filterAggregateJobs(model.jobs, { lane: "attention" }).map((item) => item.job.jobID)).toEqual(["same"])
  })

  it("does not present unavailable project counts as zero and keeps readable jobs usable", () => {
    const missing = entry("missing", "/repo/missing", "checkout_unavailable")
    const readable = entry("a", "/repo/a")
    const a = overview("a", "/repo/a")
    a.jobs.push(job(a.project, "queued", { status: "queued" }))
    const model = dashboardModel({
      entries: [missing, readable],
      overviews: new Map([["a\u0000/repo/a", a]]),
      errors: new Map([["missing\u0000/repo/missing", "checkout_unavailable"]]),
    })
    expect(model.queued).toBeNull()
    expect(model.running).toBeNull()
    expect(model.integrating).toBeNull()
    expect(model.jobs.map((item) => item.jobID)).toEqual(["queued"])
    expect(model.projects[0]?.counts.queued).toBeNull()
    expect(model.projects[0]?.error).toBe("checkout_unavailable")
  })

  it("keeps a failed current-project read unknown instead of zero", () => {
    const model = dashboardModel({ entries: [], overviews: new Map(), scope: "current", capacityError: "capacity unavailable" })
    expect(model.scope).toBe("current")
    expect(model.queued).toBeNull()
    expect(model.running).toBeNull()
    expect(model.reviews).toBeNull()
    expect(model.integrating).toBeNull()
    expect(model.interventions).toBeNull()
    expect(model.capacity).toBeNull()
  })

  it("distinguishes a loading or failed registry from a successful empty one", () => {
    const unknown = dashboardModel({ entries: [], overviews: new Map(), unknownCounts: true })
    expect([unknown.queued, unknown.running, unknown.reviews, unknown.integrating, unknown.interventions])
      .toEqual([null, null, null, null, null])
    const empty = dashboardModel({ entries: [], overviews: new Map(), scope: "all" })
    expect([empty.queued, empty.running, empty.reviews, empty.integrating, empty.interventions])
      .toEqual([0, 0, 0, 0, 0])
  })

  it("reports capacity limit disagreement instead of combining project limits", () => {
    const first = overview("a", "/repo/a")
    const second = { ...overview("b", "/repo/b"), scheduler: { ...overview("b", "/repo/b").scheduler, globalLimit: 4 } }
    const model = dashboardModel({
      entries: [entry("a", "/repo/a"), entry("b", "/repo/b")],
      overviews: new Map([
        ["a\u0000/repo/a", first],
        ["b\u0000/repo/b", second],
      ]),
      capacity: { limit: 2, used: 1, ambiguous: 0 },
    })
    expect(model.capacityInconsistent).toBe(true)
  })
})
