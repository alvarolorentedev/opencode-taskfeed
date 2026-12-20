import { describe, expect, it } from "vitest"
import { JobViewSchema } from "../../src/ui/contracts.js"
import { projectOverview } from "../../src/runtime/overview.js"
import type { TaskfeedSnapshot } from "../../src/ui/contracts.js"

function hasUndefined(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUndefined)
  if (value && typeof value === "object") {
    return Object.values(value).some((item) => item === undefined || hasUndefined(item))
  }
  return false
}

describe("project overview RPC output", () => {
  it("omits undefined optional job fields for OpenCode 2.6.6 strict JSON encoding", () => {
    const snapshot: TaskfeedSnapshot = {
      stateVersion: 2,
      plugin: { name: "taskfeed", version: "0.0.0" },
      project: { id: "p1", canonical: "/repo", directory: "/repo" },
      config: { status: "valid", path: "/repo/.taskfeed.yaml", repository: "owner/repo", execution: null, error: null },
      scheduler: {
        enabled: true, paused: false, leader: false, ready: true, concurrency: 1, running: 0,
        globalUsed: 0, globalLimit: 1, globalAmbiguous: 0, capacityAvailable: true,
        pollIntervalSeconds: 30, lastPollAt: null, lastSuccessfulPollAt: null, lastError: null,
      },
      jobs: [JobViewSchema.parse({
        jobID: "job-1",
        task: {
          source: "github", repository: "owner/repo", issueNumber: 1,
          issueURL: "https://github.com/owner/repo/issues/1", title: "Issue",
        },
        status: "queued", revision: 1, attempts: 0,
        execution: { type: "agent", name: "build" },
        branch: null, commitSHA: null, pullRequestURL: null, pullRequestNumber: null,
        publication: null, sessionID: null, runID: null, workspaceDirectory: null,
        capacity: null, blocker: null, queueReason: null,
        createdAt: 1, updatedAt: 1, startedAt: null, completedAt: null, lastError: null,
      })],
    }
    const overview = projectOverview(snapshot)
    expect(hasUndefined(overview)).toBe(false)
  })
})
