import { describe, expect, it } from "vitest"
import { canTransition, createJob, InvalidTransition, labelPlan, toJobView, transition } from "../../src/core/state.js"
import { JobSchema, type IssueTask } from "../../src/core/types.js"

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
    expect(canTransition("cancelled", "queued")).toBe(true)
    const job = newJob()
    expect(transition(job, "starting", "start", 2).status).toBe("starting")
    expect(() => transition(job, "completed", "bad", 2)).toThrow(InvalidTransition)
  })

  it("repeats an existing blocked observation idempotently", () => {
    const blocked = transition(newJob(), "starting", "start", 2)
    const observed = transition(
      transition(blocked, "blocked", "provider unavailable", 3, {
        blocker: { code: "provider_error", message: "provider unavailable", at: 3 },
      }),
      "blocked",
      "provider unavailable",
      4,
      { blocker: { code: "provider_error", message: "provider unavailable", at: 4 } },
    )
    expect(observed.status).toBe("blocked")
    expect(observed.revision).toBe(3)
    expect(observed.events).toHaveLength(3)
    expect(observed.blocker?.at).toBe(4)
  })

  it("scopes a stall marker to its blocked episode", () => {
    const running = transition(newJob(), "starting", "start", 2)
    const progress = {
      stage: "implementation" as const, attempt: 1, startedAt: 2, at: 2, fingerprint: "1:1:1", thresholdSeconds: 60,
    }
    const stalled = transition({ ...running, stageProgress: progress }, "blocked", "no progress", 3, {
      stageProgress: { ...progress, stalledAt: 3 },
      blocker: { code: "stage_stalled", message: "no progress", at: 3 },
    })
    expect(stalled.stageProgress?.stalledAt).toBe(3)
    expect(toJobView(stalled).progress?.stalledAt).toBe(3)
    expect(toJobView(stalled).progress?.activity).toBe("execution")
    expect(toJobView({
      ...stalled,
      stageProgress: { ...stalled.stageProgress!, observedAt: 2, fingerprint: "delivery:abc" },
    }).progress).toMatchObject({ activity: "delivery", lastObservedAt: 2 })

    const resumed = transition(stalled, "running", "provider progress", 4)
    expect(resumed.stageProgress?.stalledAt).toBeUndefined()
    expect(toJobView(resumed).progress?.stalledAt).toBeNull()

    const normalized = JobSchema.parse({
      ...stalled,
      blocker: { code: "publication_disabled", message: "Publication is disabled", at: 4 },
    })
    expect(normalized.stageProgress?.stalledAt).toBeUndefined()
  })

  it("parses an alpha.1 job without the new recovery fields", () => {
    const job = newJob()
    const { executionHistory: _history, extraAttemptsUsed: _extra, priority: _priority, ...legacy } = job
    const parsed = JobSchema.parse(legacy)
    expect(parsed.executionHistory).toEqual([])
    expect(parsed.extraAttemptsUsed).toBe(0)
    expect(parsed.priority).toBe("normal")
  })

  it("stores the effective priority from admission labels", () => {
    const high = createJob({
      projectKey: "p",
      issue: { ...issue, labels: ["agent-ready", "priority-low", "priority-high"] },
      execution: { type: "agent", name: "build" },
      idempotencyKey: "key",
      statusLabels: labels,
      now: 1,
      jobID: "job",
    })
    expect(high.priority).toBe("high")
    expect(toJobView(high).priority).toBe("high")
    const unlabeled = createJob({
      projectKey: "p",
      issue,
      execution: { type: "agent", name: "build" },
      idempotencyKey: "key",
      statusLabels: labels,
      now: 1,
      jobID: "job",
    })
    expect(unlabeled.priority).toBe("normal")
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
