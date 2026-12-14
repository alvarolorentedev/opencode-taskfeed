import { describe, expect, it } from "vitest"
import { change, createJob, type Job } from "../../src/core/job.js"
import type { ExecutionRecovery, Executor } from "../../src/core/ports.js"
import type { ExecutionObservation } from "../../src/core/types.js"
import { Provider } from "../../src/executors/provider.js"

function executingJob(handle?: Job["handle"]): Job {
  const base = createJob({
    issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Orphan", url: "https://example.test/issues/1" },
    authorization: { id: "ready-event", actor: "maintainer", at: 1 }, priority: 1,
  }, { id: "job_1", project: "fixture", now: 1, selection: { type: "workflow", name: "development" }, publication: false })
  return change(base, 2, {
    phase: "executing", attempt: 1, started: 2,
    workspace: { directory: "/tmp/taskfeed-worktree", branch: "taskfeed/issue-1", baseSHA: "a".repeat(40),
      strategy: "git", createdAt: 1 },
    request: { id: "tf:job_1:1:run", prompt: "Implement the issue", dispatched: true },
    ...(handle ? { handle } : {}),
  })
}

function fakeExecutor(recovery: ExecutionRecovery, observations: ExecutionObservation[]) {
  const inspections: Array<{ runID?: string; sessionID?: string }> = []
  const executor: Executor = {
    mode: "workflow",
    async start() { throw new Error("not used") },
    async cancel() { return { confirmed: true } },
    async recover() { return recovery },
    async inspect(input) {
      inspections.push({ runID: input.runID, sessionID: input.sessionID })
      return observations.shift() ?? { state: "blocked", error: { code: "run_missing", message: "missing" } }
    },
  }
  return { executor, inspections }
}

describe("provider recovery of an orphaned admitted execution", () => {
  it("re-establishes a vanished run handle from the exact request instead of staying unverifiable", async () => {
    const { executor, inspections } = fakeExecutor(
      { kind: "found", handle: { runID: "run_found", runRevision: 4, rootSessionID: "ses_root" } },
      [{ state: "blocked", error: { code: "run_missing", message: "The recorded Flowgraph run or worktree is missing" } },
        { state: "running", runID: "run_found", runRevision: 4, rootSessionID: "ses_root" }],
    )
    const status = await new Provider(executor).observe(executingJob({ runID: "run_stale", runRevision: 2 }))
    expect(status).toMatchObject({ kind: "active", handle: { runID: "run_found", runRevision: 4, rootSessionID: "ses_root" } })
    expect(inspections).toEqual([{ runID: "run_stale", sessionID: undefined }, { runID: "run_found", sessionID: undefined }])
  })

  it("recovers admission when the crash happened before the handle was persisted", async () => {
    const { executor } = fakeExecutor(
      { kind: "found", handle: { runID: "run_admitted", runRevision: 3 } },
      [{ state: "completed", summary: "Implementation complete", runID: "run_admitted", runRevision: 3 }],
    )
    expect(await new Provider(executor).observe(executingJob())).toMatchObject({
      kind: "success", summary: "Implementation complete", handle: { runID: "run_admitted" },
    })
  })

  it("reports definitive provider absence with its actionable evidence", async () => {
    const { executor } = fakeExecutor(
      { kind: "not_admitted", message: "Flowgraph recorded no run for request tf:job_1:1:run in a complete 0-run inventory." },
      [],
    )
    expect(await new Provider(executor).observe(executingJob({ runID: "run_stale" }))).toEqual({
      kind: "not_admitted", message: "Flowgraph recorded no run for request tf:job_1:1:run in a complete 0-run inventory.",
    })
  })

  it("keeps the execution ambiguous when the inventory cannot prove absence", async () => {
    const { executor, inspections } = fakeExecutor(
      { kind: "unknown", message: "Flowgraph returned a full 200-run page without a run for this request" },
      [{ state: "blocked", error: { code: "run_missing", message: "The recorded Flowgraph run or worktree is missing" } }],
    )
    expect(await new Provider(executor).observe(executingJob({ runID: "run_stale" }))).toEqual({
      kind: "unknown", message: "Flowgraph returned a full 200-run page without a run for this request",
    })
    expect(inspections).toHaveLength(1)
  })
})
