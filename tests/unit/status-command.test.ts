import { describe, expect, it } from "vitest"
import { JobViewSchema } from "../../src/ui/contracts.js"
import { change, createJob } from "../../src/core/job.js"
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
    const retrying = change(base, 2, { attempt: 9, retry: { failures: 2, due: 3 } })
    expect(projectJob(retrying, 3)).toMatchObject({ attempts: 9, remainingAttempts: 1 })
    expect(projectJob(base, 3).remainingAttempts).toBeUndefined()
    expect(projectJob(retrying).remainingAttempts).toBeUndefined()
  })
})
