import { describe, expect, it } from "vitest"
import { JobViewSchema } from "../../src/ui/contracts.js"
import { jobStatus } from "../../src/runtime/server-commands.js"

const job = JobViewSchema.parse({
  jobID: "tf_status",
  task: {
    source: "github",
    repository: "owner/repo",
    issueNumber: 147,
    issueURL: "https://github.com/owner/repo/issues/147",
    title: "Status outcome",
    bodyHash: "hash",
    enqueuedBy: "alice",
    enqueuedAt: 1,
    updatedAt: "2026-12-09T00:00:00.000Z",
  },
  status: "blocked",
  revision: 3,
  attempts: 1,
  feedbackIterations: 1,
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
  gate: null,
  pendingDecision: null,
  executionOutcome: {
    status: "paused",
    node: "implementer",
    outcome: "blocked",
    reason: "No shell or file-write tools",
    at: 2,
  },
  blocker: { code: "workflow_blocked", message: "No shell or file-write tools", at: 2 },
  cancellation: null,
  queueReason: null,
  labels: [],
  createdAt: 1,
  updatedAt: 2,
  startedAt: 1,
  completedAt: null,
  lastError: null,
})

describe("Taskfeed status command", () => {
  it("reports the final provider outcome, failing node and reason", () => {
    expect(jobStatus(job)).toContain(
      "Last provider result: paused · node implementer · outcome blocked · No shell or file-write tools",
    )
  })
})
