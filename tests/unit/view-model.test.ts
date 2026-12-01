import { describe, expect, it } from "vitest"
import { dashboardModel } from "../../src/ui/view-model.js"
import type { AttentionJob, ProjectCatalogEntry, ProjectOverview } from "../../src/project-contract.js"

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
    config: { status: "valid", path: canonical + "/.taskfeed/config.yaml", repository: "owner/" + id, execution: null, error: null },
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
      paused: 0,
      blocked: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      ...values,
    },
    attention: [],
  }
}

function attention(id: string, status: AttentionJob["status"], updatedAt: number, jobID: string): AttentionJob {
  return {
    project: { id, canonical: "/repo/" + id },
    jobID,
    status,
    sessionID: null,
    workspaceDirectory: null,
    pullRequestURL: null,
    pullRequestNumber: null,
    blocker: null,
    updatedAt,
    task: {
      repository: "owner/" + id,
      issueNumber: 1,
      issueURL: "https://github.com/owner/" + id + "/issues/1",
      title: jobID,
    },
  }
}

describe("dashboard view model", () => {
  it("aggregates known project counts, checks global limit consistency and orders attention", () => {
    const first = entry("a", "/repo/a")
    const second = entry("b", "/repo/b")
    const a = overview("a", "/repo/a", { discovered: 1, starting: 1, awaiting_approval: 2, blocked: 1 })
    const b = overview("b", "/repo/b", { queued: 2, running: 1 })
    a.attention.push(attention("a", "running", 50, "run"))
    a.attention.push(attention("a", "blocked", 20, "blocked"))
    b.attention.push(attention("b", "awaiting_approval", 30, "review"))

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
    expect(model.interventions).toBe(1)
    expect(model.capacityInconsistent).toBe(false)
    expect(model.attention.map((job) => job.status)).toEqual(["blocked", "awaiting_approval", "running"])
  })

  it("does not present unavailable project counts as zero", () => {
    const missing = entry("missing", "/repo/missing", "checkout_unavailable")
    const model = dashboardModel({ entries: [missing], overviews: new Map() })
    expect(model.queued).toBeNull()
    expect(model.running).toBeNull()
    expect(model.projects[0]?.counts.queued).toBeNull()
    expect(model.projects[0]?.error).toBe("checkout_unavailable")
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
