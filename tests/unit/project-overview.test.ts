import { describe, expect, it } from "vitest"
import { createJob, toJobView } from "../../src/core/state.js"
import { TaskfeedSnapshotSchema, type IssueTask, type Job, type JobStatus, type TaskfeedSnapshot } from "../../src/core/types.js"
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

function job(number: number, status: JobStatus, jobID: string): Job {
  return {
    ...createJob({
      projectKey: "project",
      issue: issue(number),
      execution: { type: "agent", name: "build" },
      idempotencyKey: `task-${number}`,
      statusLabels: { running: "r", review: "v", blocked: "b", completed: "c" },
      now: number,
      jobID,
    }),
    status,
  }
}

describe("project overview contracts", () => {
  it("counts every status and exposes every nonterminal job with card fields", () => {
    const snapshot = emptySnapshot()
    const queued = job(1, "queued", "queued")
    const blocked = {
      ...job(2, "blocked", "blocked"),
      blocker: { code: "workflow_blocked", message: "Review the worktree", at: 2 },
      executionOutcome: {
        status: "paused", node: "implementer", outcome: "blocked", reason: "Review the worktree", at: 2,
      },
    }
    const failed = { ...job(3, "failed", "failed"), priority: "high" as const, lastError: "Provider failed" }
    const integrating = {
      ...job(4, "integrating", "integrating"),
      integration: {
        agent: "integrator",
        purpose: "integration" as const,
        candidateSHA: "a".repeat(40),
        requestID: "request",
        executionRef: { mode: "agent" as const, sessionID: "session", startedAt: 4 },
        status: "running" as const,
        startedAt: 4,
        updatedAt: 4,
      },
    }
    const completed = job(5, "completed", "completed")
    const cancelled = job(6, "cancelled", "cancelled")
    const overview = projectOverview({
      ...snapshot,
      jobs: [queued, blocked, failed, integrating, completed, cancelled].map((item) => toJobView(item)),
    })

    expect(overview.counts.queued).toBe(1)
    expect(overview.counts.blocked).toBe(1)
    expect(overview.counts.failed).toBe(1)
    expect(overview.counts.integrating).toBe(1)
    expect(Object.keys(overview.counts)).toHaveLength(10)
    expect(overview.jobs.map((item) => item.jobID)).toEqual(["queued", "blocked", "failed", "integrating"])
    expect(overview.jobs).toEqual([
      expect.objectContaining({
        project: { id: "project-id", canonical: "/tmp/project" },
        jobID: "queued",
        status: "queued",
        priority: "normal",
        execution: { type: "agent", name: "build" },
      }),
      expect.objectContaining({
        jobID: "blocked",
        blocker: "Review the worktree",
        executionOutcome: "Last provider result: paused · node implementer · outcome blocked · Review the worktree",
      }),
      expect.objectContaining({ jobID: "failed", priority: "high", lastError: "Provider failed" }),
      expect.objectContaining({ jobID: "integrating", integrationStatus: "running" }),
    ])
    expect(JSON.stringify(overview.jobs[0])).not.toContain("gate")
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
