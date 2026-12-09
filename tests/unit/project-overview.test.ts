import { describe, expect, it } from "vitest"
import { createJob, toJobView } from "../../src/core/state.js"
import { TaskfeedSnapshotSchema, type IssueTask, type TaskfeedSnapshot } from "../../src/core/types.js"
import { projectOverview, globalCapacity } from "../../src/runtime/overview.js"

const issue = (number: number): IssueTask => ({
  repository: "owner/repo",
  number,
  title: "Issue " + number,
  url: "https://github.com/owner/repo/issues/" + number,
  body: "Task",
  bodyHash: "hash-" + number,
  labels: [],
  updatedAt: "now",
  enqueuedBy: "alice",
  enqueuedAt: 1,
  comments: [],
  linkedPullRequests: [],
})

const emptySnapshot = (): TaskfeedSnapshot =>
  TaskfeedSnapshotSchema.parse({
    plugin: { name: "taskfeed", version: "0.4.1" },
    project: { id: "project-id", canonical: "/tmp/project", directory: "/tmp/project" },
    config: {
      status: "valid",
      path: "/tmp/project/.taskfeed.yaml",
      repository: "owner/repo",
      execution: { type: "agent", name: "build" },
      error: null,
    },
    scheduler: {
      enabled: true,
      paused: false,
      leader: true,
      ready: true,
      concurrency: 1,
      running: 0,
      globalUsed: 0,
      globalLimit: 2,
      globalAmbiguous: 0,
      capacityAvailable: true,
      pollIntervalSeconds: 60,
      lastPollAt: null,
      lastSuccessfulPollAt: null,
      lastError: null,
    },
    jobs: [],
    controls: [],
    warnings: [],
  })

describe("project overview contracts", () => {
  it("counts every status and exposes only actionable attention fields", () => {
    const snapshot = emptySnapshot()
    const queued = createJob({
      projectKey: "project",
      issue: issue(1),
      execution: { type: "agent", name: "build" },
      idempotencyKey: "task-1",
      statusLabels: { running: "r", review: "v", blocked: "b", completed: "c" },
      now: 1,
      jobID: "queued",
    })
    const blocked = {
      ...createJob({
        projectKey: "project",
        issue: issue(2),
        execution: { type: "agent", name: "build" },
        idempotencyKey: "task-2",
        statusLabels: { running: "r", review: "v", blocked: "b", completed: "c" },
        now: 2,
        jobID: "blocked",
      }),
      status: "blocked" as const,
      blocker: { code: "workflow_blocked", message: "Review the worktree", at: 2 },
      executionOutcome: {
        status: "paused", node: "implementer", outcome: "blocked", reason: "Review the worktree", at: 2,
      },
    }
    const overview = projectOverview({
      ...snapshot,
      jobs: [toJobView(queued), toJobView(blocked)],
    })
    expect(overview.counts.queued).toBe(1)
    expect(overview.counts.blocked).toBe(1)
    expect(Object.keys(overview.counts)).toHaveLength(10)
    expect(overview.attention).toEqual([
      expect.objectContaining({
        project: { id: "project-id", canonical: "/tmp/project" },
        jobID: "blocked",
        status: "blocked",
        blocker: "Review the worktree",
        executionOutcome: "Last provider result: paused · node implementer · outcome blocked · Review the worktree",
      }),
    ])
    expect(JSON.stringify(overview.attention[0])).not.toContain("gate")
  })

  it("returns only aggregate capacity fields", () => {
    expect(
      globalCapacity({
        limit: 3,
        used: 2,
        ambiguous: 1,
        slots: [
          {
            version: 1,
            jobID: "secret-job",
            projectKey: "private-project-key",
            token: "private-token",
            generation: 1,
            state: "ambiguous",
            acquiredAt: 1,
            heartbeatAt: 2,
            pid: 3,
            hostname: "host",
          },
        ],
      }),
    ).toEqual({ limit: 3, used: 2, ambiguous: 1 })
  })
})
