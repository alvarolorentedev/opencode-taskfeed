import { describe, expect, it } from "vitest"
import { JobViewSchema } from "../../src/ui/contracts.js"
import { createJob } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { projectJob } from "../../src/runtime/projection.js"
import { jobStatus } from "../../src/runtime/server-commands.js"

const job = JobViewSchema.parse({
  jobID: "tf_status",
  task: {
    source: "github",
    repository: "owner/repo",
    issueNumber: 147,
    issueURL: "https://github.com/owner/repo/issues/147",
    title: "Status outcome",
  },
  status: "blocked",
  revision: 3,
  attempts: 1,
  execution: { type: "workflow", name: "development" },
  branch: "taskfeed/issue-147",
  commitSHA: "a".repeat(40),
  pullRequestURL: "https://github.com/owner/repo/pull/149",
  pullRequestNumber: 149,
  publication: null,
  sessionID: null,
  runID: "run_147",
  workspaceDirectory: "/tmp/worktree",
  capacity: null,
  blocker: { code: "workflow_blocked", message: "No shell or file-write tools", at: 2 },
  queueReason: null,
  createdAt: 1,
  updatedAt: 2,
  startedAt: 1,
  completedAt: null,
  lastError: null,
})

describe("Taskfeed status command", () => {
  it("reports actionable blocker details", () => {
    expect(jobStatus(job)).toContain("[workflow_blocked] No shell or file-write tools")
  })

  it("distinguishes the execution sequence from the remaining cycle retry budget", () => {
    const retryingView = JobViewSchema.parse({ ...job, attempts: 14, remainingAttempts: 1 })
    expect(jobStatus(retryingView)).toContain("(execution 14) · priority")
    expect(jobStatus(retryingView)).toContain("1 automatic retry left in this cycle")
    expect(jobStatus(job)).not.toContain("retry left in this cycle")

    const base = createJob({ issue: { key: "x", repository: "fixture", number: 1, title: "T", url: "https://example.test/1" },
      authorization: { id: "evt", actor: "maintainer", at: 1 }, priority: 1 },
    { id: "projection", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: true })
    const published = { number: 2, url: "https://example.test/pull/2", sha: "a".repeat(40), branch: "task/1", base: "main" }
    const queuedRetry = change(base, 2, { attempt: 9, artifact: published, retry: { failures: 2, due: 3 } })
    const queuedView = projectJob(queuedRetry, 3)
    expect(queuedView).toMatchObject({ attempts: 9, status: "queued", remainingAttempts: 1 })
    expect(jobStatus(queuedView)).toContain("(execution 9) · priority")
    expect(jobStatus(queuedView)).toContain("1 automatic retry left in this cycle")
    expect(projectJob(base, 3).remainingAttempts).toBeUndefined()
    expect(projectJob(queuedRetry).remainingAttempts).toBeUndefined()

    // The final execution already in progress is not an available retry.
    const executingRetry = change(queuedRetry, 3, { phase: "executing", attempt: 10,
      request: { id: "start-10", prompt: "Rework", dispatched: true } })
    const executingView = projectJob(executingRetry, 3)
    expect(executingView.remainingAttempts).toBeUndefined()
    expect(jobStatus(executingView)).toContain("(execution 10) · priority")
    expect(jobStatus(executingView)).not.toContain("retry left in this cycle")

    const exhausted = change(executingRetry, 4, { phase: "review", retry: undefined,
      health: { kind: "blocked", code: "execution_failed", message: "Rework failed" } })
    expect(projectJob(exhausted, 3).remainingAttempts).toBeUndefined()
    expect(jobStatus(projectJob(exhausted, 3))).not.toContain("retry left in this cycle")

    // Cancellation and delivery backoff share job.retry but are not execution retry allowances.
    const cancelling = change(queuedRetry, 4, { cancellation: true })
    expect(projectJob(cancelling, 3).remainingAttempts).toBeUndefined()
    expect(jobStatus(projectJob(cancelling, 3))).not.toContain("retry left in this cycle")
    const deliveryRetry = change(executingRetry, 4, { phase: "review", retry: { failures: 1, due: 100 },
      health: { kind: "backoff", code: "retry_scheduled", message: "Merge attempt deferred" } })
    expect(projectJob(deliveryRetry, 3).remainingAttempts).toBeUndefined()
    expect(jobStatus(projectJob(deliveryRetry, 3))).not.toContain("retry left in this cycle")
    const publishingRetry = change(executingRetry, 4, { phase: "publishing", retry: { failures: 1, due: 100 },
      health: { kind: "backoff", code: "retry_scheduled", message: "Publication failed" } })
    expect(projectJob(publishingRetry, 3).remainingAttempts).toBeUndefined()
    expect(jobStatus(projectJob(publishingRetry, 3))).not.toContain("retry left in this cycle")
  })
})
