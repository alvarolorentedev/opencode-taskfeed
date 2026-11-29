import { describe, expect, it } from "vitest"
import { canTransition, createJob, InvalidTransition, labelPlan, transition } from "../../src/core/state.js"
import type { IssueTask } from "../../src/core/types.js"

const labels = { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" }
const issue: IssueTask = {
  repository: "owner/repo",
  number: 1,
  title: "Task",
  url: "https://github.com/owner/repo/issues/1",
  body: "body",
  bodyHash: "hash",
  labels: ["agent-ready"],
  updatedAt: "now",
  enqueuedBy: "alice",
  enqueuedAt: 1,
  comments: [],
  linkedPullRequests: [],
}

function newJob() {
  return createJob({
    projectKey: "p",
    issue,
    execution: { type: "agent", name: "build" },
    idempotencyKey: "key",
    statusLabels: labels,
    now: 1,
    jobID: "job",
  })
}

describe("job state machine", () => {
  it("allows only explicit transitions", () => {
    expect(canTransition("queued", "starting")).toBe(true)
    expect(canTransition("completed", "starting")).toBe(false)
    expect(canTransition("cancelled", "queued")).toBe(false)
    const job = newJob()
    expect(transition(job, "starting", "start", 2).status).toBe("starting")
    expect(() => transition(job, "completed", "bad", 2)).toThrow(InvalidTransition)
  })

  it("plans labels without touching unrelated labels", () => {
    const job = newJob()
    const plan = labelPlan({
      status: "running",
      ready: ["agent-ready", "team-backlog"],
      applied: ["agent-running"],
      labels,
      triggerLabels: ["agent-ready"],
    })
    expect(plan.add).toEqual([])
    expect(plan.remove).toContain("agent-ready")
    expect(plan.remove).not.toContain("team-backlog")
    expect(
      labelPlan({
        status: "cancelled",
        ready: ["agent-ready"],
        applied: ["agent-running"],
        labels,
        triggerLabels: ["agent-ready"],
      }),
    ).toMatchObject({ add: [], remove: expect.arrayContaining(["agent-ready", "agent-running"]) })
  })

  it("adds review and completion labels in sequence", () => {
    const job = newJob()
    expect(
      labelPlan({ status: "awaiting_approval", ready: [], applied: [], labels, triggerLabels: ["agent-ready"] }).add,
    ).toEqual(["agent-review"])
    expect(
      labelPlan({
        status: "completed",
        ready: [],
        applied: ["agent-review"],
        labels,
        triggerLabels: ["agent-ready"],
      }),
    ).toMatchObject({
      add: ["agent-completed"],
      remove: ["agent-review"],
    })
  })
})
