import { describe, expect, it } from "vitest"
import { createJob, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { projectJob } from "../../src/runtime/projection.js"
import { executeServerCommand } from "../../src/runtime/server-commands.js"
import type { TaskfeedService } from "../../src/runtime/service.js"
import type { OrphanAssessmentView, TaskfeedOperation, TaskfeedSnapshot } from "../../src/ui/contracts.js"

function job(options: { phase?: Job["phase"]; health?: Job["health"]; artifact?: boolean } = {}): Job {
  const base = createJob({
    issue: { key: "github:1#41", repository: "owner/repo", number: 41, title: "Recover or delete",
      url: "https://github.com/owner/repo/issues/41" },
    authorization: { id: "comment:41", actor: "owner", at: 1, command: { actorID: "10", bodyHash: "h" } }, priority: 1,
  }, { id: "job-41", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: true })
  if (options.phase === "done") {
    const review = change(base, 2, { phase: "review", artifact: { number: 4, sha: "a".repeat(40),
      url: "https://example.test/pull/4", branch: "task/41", base: "main" } })
    return change(review, 3, { phase: "done", outcome: "merged", ...(options.health ? { health: options.health } : {}) })
  }
  return change(base, 2, {
    phase: "executing", attempt: 1, started: 2,
    workspace: { directory: "/tmp/worktree", branch: "task/41", baseBranch: "main", baseSHA: "b".repeat(40),
      strategy: "git", createdAt: 1 },
    request: { id: "request", prompt: "x", dispatched: true }, handle: { sessionID: "ses_old" },
    health: options.health ?? { kind: "unknown", code: "unknown", message: "waiting" },
  })
}

function snapshotFor(value: Job): TaskfeedSnapshot {
  return {
    stateVersion: 2,
    plugin: { name: "taskfeed", version: "test" },
    project: { id: "p", canonical: "/repo", directory: "/repo" },
    config: { status: "valid", path: "/repo/.taskfeed.yaml", repository: "owner/repo",
      execution: { type: "agent", name: "build" }, error: null },
    scheduler: { enabled: true, paused: false, leader: true, ready: true, concurrency: 1, running: 0,
      globalUsed: 0, globalLimit: 1, globalAmbiguous: 0, capacityAvailable: true,
      pollIntervalSeconds: 60, lastPollAt: null, lastSuccessfulPollAt: null, lastError: null },
    jobs: [projectJob(value)],
  }
}

function fakeService(value: Job, assessment?: Partial<OrphanAssessmentView>, deletedMessage = "deleted") {
  const calls: string[] = []
  const snapshot = snapshotFor(value)
  const success = (message: string): TaskfeedOperation => ({ outcome: "succeeded", message, snapshot })
  const service = {
    async requireCommandOwner() { calls.push("requireCommandOwner") },
    async snapshotStrict() { calls.push("snapshot"); return snapshot },
    async assessOrphan(input: { jobID: string }): Promise<OrphanAssessmentView> {
      calls.push(`assess:${input.jobID}`)
      return { jobID: input.jobID, revision: value.revision, outcome: "inactive", message: "session missing",
        evidence: "getSession not found", ...assessment }
    },
    async recoverOrphan(input: unknown) {
      calls.push(`recover:${JSON.stringify(input)}`)
      return success("orphaned attempt retired")
    },
    async deleteJob(input: unknown) {
      calls.push(`delete:${JSON.stringify(input)}`)
      return success(deletedMessage)
    },
  } as unknown as TaskfeedService
  return { service, calls, snapshot }
}

describe("local orphan recovery and delete commands", () => {
  it("runs a recover preflight without changing state and prints the bound confirmation form", async () => {
    const { service, calls } = fakeService(job())
    const preflight = await executeServerCommand(service, "taskfeed-recover-orphan", "41")
    expect(calls).toEqual(["snapshot", "assess:job-41"])
    expect(preflight).toContain("job-41")
    expect(preflight).toContain("Assessment: inactive")
    expect(preflight).toContain("/taskfeed-recover-orphan --confirm job-41")
    expect(preflight).not.toContain("Taskfeed recovered")

    const attested = await executeServerCommand(service, "taskfeed-recover-orphan", "41")
    expect(attested).toContain("--confirm job-41")

    const active = fakeService(job(), { outcome: "refused_active", message: "session still active" })
    const refused = await executeServerCommand(active.service, "taskfeed-recover-orphan", "41")
    expect(refused).toContain("refused_active")
    expect(refused).not.toContain("--confirm job-41")
    expect(active.calls).not.toContain(expect.stringContaining("recover:"))
  })

  it("shows attestation command and warning when provider checks cannot prove absence", async () => {
    const { service } = fakeService(job(), {
      outcome: "attestation_required", message: "0-run inventory", evidence: "checked 0 sessions",
      warning: "Retiring this attempt assumes the old execution has stopped.",
    })
    const output = await executeServerCommand(service, "taskfeed-recover-orphan", "41")
    expect(output).toContain("--attest job-41 <reason>")
    expect(output).toContain("Retiring this attempt assumes the old execution has stopped.")
  })

  it("refuses preflight for ineligible jobs and applies confirm or attest bound to the job ID", async () => {
    // A healthy running job has no ambiguous unknown health.
    const running = createJob({
      issue: { key: "github:1#41", repository: "owner/repo", number: 41, title: "Recover",
        url: "https://github.com/owner/repo/issues/41" },
      authorization: { id: "comment:41", actor: "owner", at: 1, command: { actorID: "10", bodyHash: "h" } }, priority: 1,
    }, { id: "job-41", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: true })
    const executing = change(running, 2, { phase: "executing", attempt: 1, started: 2,
      workspace: { directory: "/tmp/worktree", branch: "task/41", baseBranch: "main", baseSHA: "b".repeat(40),
        strategy: "git", createdAt: 1 },
      request: { id: "request", prompt: "x", dispatched: true }, handle: { sessionID: "ses" } })
    const ineligible = fakeService(executing)
    const refused = await executeServerCommand(ineligible.service, "taskfeed-recover-orphan", "41")
    expect(refused).toContain("Taskfeed refused")
    expect(ineligible.calls).toEqual(["snapshot"])

    const confirmed = fakeService(job())
    const confirmedOutput = await executeServerCommand(confirmed.service, "taskfeed-recover-orphan", "--confirm job-41")
    expect(confirmed.calls).toEqual(["requireCommandOwner", 'recover:{"jobID":"job-41","mode":"confirm"}'])
    expect(confirmedOutput).toContain("orphaned attempt retired")
    expect(confirmedOutput).toContain("#41")

    const attested = fakeService(job())
    await executeServerCommand(attested.service, "taskfeed-recover-orphan", "--attest job-41 operator verified host")
    expect(attested.calls).toEqual(["requireCommandOwner",
      'recover:{"jobID":"job-41","mode":"attest","reason":"operator verified host"}'])
  })

  it("validates usage and rejects malformed job bindings without calling state-changing operations", async () => {
    const { service, calls } = fakeService(job())
    expect(await executeServerCommand(service, "taskfeed-recover-orphan", "")).toContain("Usage /taskfeed-recover-orphan")
    expect(await executeServerCommand(service, "taskfeed-recover-orphan", "--confirm bad id")).toContain("Usage")
    expect(await executeServerCommand(service, "taskfeed-recover-orphan", "--attest job-41")).toContain("Usage")
    expect(calls).toEqual([])
  })

  it("prints a delete preflight with issue, job, state and exact confirmation form without deleting", async () => {
    const { service, calls } = fakeService(job({ phase: "done" }))
    const preflight = await executeServerCommand(service, "taskfeed-delete", "41")
    expect(calls).toEqual(["snapshot"])
    expect(preflight).toContain("owner/repo#41")
    expect(preflight).toContain("job-41")
    expect(preflight).toContain("never changed or removed")
    expect(preflight).toContain("/taskfeed-delete --confirm job-41")
  })

  it("refuses delete preflight for active or unsettled jobs with a clear reason", async () => {
    const executing = fakeService(job())
    const refused = await executeServerCommand(executing.service, "taskfeed-delete", "41")
    expect(refused).toContain("Taskfeed refused")
    expect(refused).not.toContain("--confirm job-41")
    expect(executing.calls).toEqual(["snapshot"])
  })

  it("binds delete confirmation to the job ID and sends the current revision", async () => {
    const settled = job({ phase: "done" })
    const confirmed = fakeService(settled, undefined, "permanently deleted")
    const output = await executeServerCommand(confirmed.service, "taskfeed-delete", "--confirm job-41")
    expect(confirmed.calls).toEqual(["requireCommandOwner", "snapshot",
      `delete:${JSON.stringify({ jobID: "job-41", confirm: true, expectedRevision: settled.revision })}`])
    expect(output).toContain("permanently deleted")

    const { service, calls } = fakeService(settled)
    expect(await executeServerCommand(service, "taskfeed-delete", "--confirm job-41 extra")).toContain("Usage")
    expect(calls).toEqual([])
  })
})
