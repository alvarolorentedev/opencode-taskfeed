import { describe, expect, it } from "vitest"
import { approvalCommand, changesCommand, outcomeCommand, parseApprovalComment, validateDecision } from "../../src/core/approval.js"
import { createJob, transition } from "../../src/core/state.js"
import type { Gate, Job } from "../../src/core/types.js"

const labels = { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" }
const issue = {
  repository: "owner/repo",
  number: 12,
  title: "Fix timeout",
  url: "https://github.com/owner/repo/issues/12",
  body: "body",
  bodyHash: "hash",
  labels: ["agent-ready"],
  updatedAt: new Date().toISOString(),
  enqueuedBy: "alice",
  enqueuedAt: Date.now() - 1_000,
  comments: [],
  linkedPullRequests: [],
}

function job(): Job {
  return createJob({
    projectKey: "p",
    issue,
    execution: { type: "agent", name: "build" },
    idempotencyKey: "idem",
    statusLabels: labels,
    now: Date.now() - 100,
    jobID: "job1",
  })
}

function awaiting(input: { kind?: Gate["kind"]; outcomes?: string[]; remote?: boolean } = {}): { job: Job; gate: Gate } {
  const created = job()
  const gate: Gate = {
    id: "gate_1",
    kind: input.kind ?? "native_review",
    createdAt: Date.now() - 50,
    revision: 4,
    ...(input.kind === "workflow_human"
      ? { providerRevision: 7, nodeID: "review", outcomes: input.outcomes ?? ["approved", "changes_requested"] }
      : { remoteHeadSHA: "abc123", pullRequestURL: "https://github.com/owner/repo/pull/1", commitSHA: "abc123" }),
    status: "open",
  }
  const waiting = transition(created, "starting", "start", Date.now() - 40)
  return {
    job: transition(waiting, "awaiting_approval", "review", Date.now() - 30, { gate }),
    gate,
  }
}

const comment = (body: string, author = "alice") => ({
  id: 99,
  author,
  body,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
})

describe("approval commands", () => {
  it("parses the documented commands strictly", () => {
    expect(parseApprovalComment(comment(approvalCommand("gate_1", 4)))).toEqual({
      kind: "approve",
      gateID: "gate_1",
      revision: 4,
      feedback: "",
    })
    expect(parseApprovalComment(comment(changesCommand("gate_1", 4)))).toMatchObject({
      kind: "request_changes",
      feedback: "Feedback explaining the required changes.",
    })
    expect(parseApprovalComment(comment(outcomeCommand("gate_1", 4, "blocked")))).toMatchObject({
      kind: "outcome",
      outcome: "blocked",
    })
    expect(parseApprovalComment(comment("please approve this"))).toBeUndefined()
    expect(parseApprovalComment(comment("/taskfeed approve gate_1 nope"))).toBeUndefined()
    expect(parseApprovalComment(comment("/taskfeed request-changes gate_1 4"))).toBeUndefined()
  })

  it("accepts authorized native approval only for the exact remote commit", () => {
    const { job: current, gate } = awaiting()
    const result = validateDecision({
      job: current,
      gate,
      comment: comment(approvalCommand(gate.id, gate.revision)),
      authorizedUsers: ["alice"],
      currentHeadSHA: "abc123",
    })
    expect(result.decision.kind).toBe("approved")
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: comment(approvalCommand(gate.id, gate.revision)),
        authorizedUsers: ["alice"],
        currentHeadSHA: "different",
      }),
    ).toThrow(/no longer matches/)
  })

  it("rejects unauthorized, stale, malformed and pre-gate decisions", () => {
    const { job: current, gate } = awaiting()
    const cases = [
      () =>
        validateDecision({
          job: current,
          gate,
          comment: comment(approvalCommand(gate.id, 3)),
          authorizedUsers: ["alice"],
          currentHeadSHA: "abc123",
        }),
      () =>
        validateDecision({
          job: current,
          gate,
          comment: comment(approvalCommand(gate.id, gate.revision), "mallory"),
          authorizedUsers: ["alice"],
          currentHeadSHA: "abc123",
        }),
      () =>
        validateDecision({
          job: current,
          gate,
          comment: { ...comment("not a command"), body: "not a command" },
          authorizedUsers: ["alice"],
          currentHeadSHA: "abc123",
        }),
      () =>
        validateDecision({
          job: current,
          gate,
          comment: {
            ...comment(approvalCommand(gate.id, gate.revision)),
            createdAt: new Date(gate.createdAt - 60_000).toISOString(),
          },
          authorizedUsers: ["alice"],
          currentHeadSHA: "abc123",
        }),
    ]
    for (const fn of cases) expect(fn).toThrow()
  })

  it("maps workflow decisions only to declared outcomes", () => {
    const { job: current, gate } = awaiting({ kind: "workflow_human", outcomes: ["approved", "changes_requested"] })
    expect(
      validateDecision({
        job: current,
        gate,
        comment: comment(approvalCommand(gate.id, gate.revision)),
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc123",
      }).decision.outcome,
    ).toBe("approved")
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: comment(outcomeCommand(gate.id, gate.revision, "blocked")),
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc123",
      }),
    ).toThrow(/not available/)
  })

  it("rejects approval commands when no remote PR exists", () => {
    const { job: current } = awaiting()
    const gate: Gate = {
      id: "gate_local",
      kind: "native_review",
      createdAt: Date.now() - 50,
      revision: 2,
      status: "open",
    }
    const local = { ...current, gate }
    expect(() =>
      validateDecision({
        job: local,
        gate,
        comment: comment(approvalCommand(gate.id, gate.revision)),
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc",
      }),
    ).toThrow(/no remotely accessible pull request/)
  })
})
