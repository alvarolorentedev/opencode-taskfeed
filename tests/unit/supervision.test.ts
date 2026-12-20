import { describe, expect, it } from "vitest"
import { repositoryIdentity } from "../../src/repository-identity.js"
import { AttentionNotifier, supervisionNotification } from "../../src/supervision.js"
import type { ProjectCatalogEntry, ProjectOverview } from "../../src/project-contract.js"
import { dashboardModel } from "../../src/ui/view-model.js"
import { isSupervisedEntry, supervisedEntries } from "../../src/client/projects.js"

function entry(canonical: string, input: Partial<ProjectCatalogEntry> & { repository?: string; config?: "valid" | "missing" | "invalid"; activated?: boolean } = {}): ProjectCatalogEntry {
  return {
    project: { id: `id:${canonical}`, canonical },
    name: canonical.split("/").at(-1) ?? canonical,
    archived: input.archived ?? false,
    availability: input.availability ?? "available",
    issue: input.issue ?? null,
    active: false,
    inspection: {
      project: { id: `id:${canonical}`, canonical },
      config: input.config ?? "valid",
      repository: input.repository ?? "owner/repo",
      automation: { enabled: true, paused: false },
      shouldActivate: input.activated ?? true,
      issue: null,
    },
    ...input,
  }
}

function overview(canonical: string, repository: string, jobs: ProjectOverview["jobs"] = []): ProjectOverview {
  return {
    project: { id: `id:${canonical}`, canonical },
    config: { status: "valid", path: `${canonical}/.taskfeed.yaml`, repository, execution: null, error: null },
    scheduler: {
      enabled: true, paused: false, leader: true, ready: true, concurrency: 1, running: 0, globalUsed: 0,
      globalLimit: 2, globalAmbiguous: 0, capacityAvailable: true, pollIntervalSeconds: 30,
      lastPollAt: null, lastSuccessfulPollAt: null, lastError: null,
    },
    counts: {
      discovered: 0, queued: 0, starting: 0, running: 0, awaiting_approval: 0, publishing: 0,
      blocked: 0, completed: 0, failed: 0, cancelled: 0,
    },
    jobs,
  }
}

describe("repository identity", () => {
  it("normalizes equivalent GitHub identities without folding unrelated hosts' paths", () => {
    expect(repositoryIdentity("https://github.com/Owner/Repo.git")).toBe("github.com/owner/repo")
    expect(repositoryIdentity("git@github.com:owner/repo.git")).toBe("github.com/owner/repo")
    expect(repositoryIdentity("Owner/Repo")).toBe("github.com/owner/repo")
    expect(repositoryIdentity("https://git.example/repo")).toBe("git.example/repo")
    expect(repositoryIdentity("https://git.example/Repo")).toBe("git.example/Repo")
    expect(repositoryIdentity("/local/checkout")).toBeNull()
  })
})

describe("supervised project discovery", () => {
  it("keeps configured and working projects but drops unrelated and idle archived ones", () => {
    expect(isSupervisedEntry(entry("/configured", { repository: "o/c" }))).toBe(true)
    expect(isSupervisedEntry(entry("/invalid", { config: "invalid" }))).toBe(true)
    expect(isSupervisedEntry(entry("/unrelated", { config: "missing", activated: false }))).toBe(false)
    expect(isSupervisedEntry(entry("/outstanding", { config: "missing", activated: true }))).toBe(true)
    expect(isSupervisedEntry(entry("/archived", { archived: true, activated: false }))).toBe(false)
    expect(isSupervisedEntry(entry("/archived-work", { archived: true, activated: true }))).toBe(true)
  })

  it("retains a previously known project that becomes unavailable during the session", () => {
    const unavailable = entry("/known", { availability: "unavailable", issue: "state_unavailable", inspection: null as never })
    expect(supervisedEntries([unavailable])).toEqual([])
    expect(supervisedEntries([unavailable], [entry("/known")])).toEqual([unavailable])
  })
})

describe("supervision model", () => {
  it("groups duplicate checkouts by repository and classifies only actionable jobs", () => {
    const job = (canonical: string, id: string, status: ProjectOverview["jobs"][number]["status"]): ProjectOverview["jobs"][number] => ({
      project: { id: `id:${canonical}`, canonical }, jobID: id, status, priority: "normal",
      execution: { type: "agent", name: "build" }, attempts: 1, sessionID: `ses-${id}`, runID: null,
      workspaceDirectory: null, pullRequestURL: status === "awaiting_approval" ? "https://github.com/o/r/pull/9" : null,
      pullRequestNumber: status === "awaiting_approval" ? 9 : null, blocker: status === "blocked" ? "Needs a secret" : null,
      lastError: null, queueReason: null, updatedAt: 1,
      task: { repository: status === "awaiting_approval" ? "o/r" : "https://github.com/o/r.git", issueNumber: 1, issueURL: "https://github.com/o/r/issues/1", title: "Task" },
    })
    const first = entry("/clone-a", { repository: "o/r" })
    const second = entry("/clone-b", { repository: "https://github.com/O/R.git" })
    const model = dashboardModel({
      entries: [first, second],
      overviews: new Map([
        [first.project.canonical, overview(first.project.canonical, "o/r", [job("/clone-a", "a", "awaiting_approval")])],
        [second.project.canonical, overview(second.project.canonical, "o/r", [job("/clone-b", "b", "running")])],
      ]),
    })
    expect(model.repositories).toHaveLength(1)
    expect(model.repositories[0]?.projects).toHaveLength(2)
    expect(model.repositories[0]?.capacity).toHaveLength(2)
    expect(model.conditions.map((condition) => condition.kind)).toEqual(["review"])
    expect(model.conditions[0]).toMatchObject({ issueNumber: 1, sessionID: "ses-a" })
  })

  it("does not treat ordinary execution, queueing or completion as attention", () => {
    const project = entry("/repo", { repository: "o/r" })
    const model = dashboardModel({
      entries: [project],
      overviews: new Map([[project.project.canonical, overview(project.project.canonical, "o/r")]]),
    })
    expect(model.conditions).toEqual([])
  })
})

describe("notification conditions", () => {
  it("notifies only newly opened conditions and re-arms after resolution", () => {
    const base = {
      id: "blocked:/repo:a", kind: "blocked" as const, project: { id: "a", canonical: "/repo" }, repositoryKey: "github.com/o/r",
      repository: "o/r", projectName: "repo", jobID: "a", taskTitle: "Task", issueNumber: 4, reason: "Needs input",
      sessionID: "session-1", pullRequestURL: null,
    }
    const notifier = new AttentionNotifier()
    expect(notifier.observe([base], "server")).toEqual([])
    expect(notifier.observe([base], "server")).toEqual([])
    expect(notifier.observe([], "server")).toEqual([])
    const reopened = notifier.observe([base], "server")
    expect(reopened).toHaveLength(1)
    expect(reopened[0]).toMatchObject({ id: "server:blocked:/repo:a", title: "o/r · Task blocked" })
    expect(supervisionNotification(base, "server").body).toContain("#4 Task")
  })
})
