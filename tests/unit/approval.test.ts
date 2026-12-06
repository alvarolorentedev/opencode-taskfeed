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
      : {}),
    remoteHeadSHA: "abc123",
    pullRequestNumber: 1,
    pullRequestURL: "https://github.com/owner/repo/pull/1",
    commitSHA: "abc123",
    status: "open",
  }
  const waiting = transition(created, "starting", "start", Date.now() - 40)
  return {
    job: transition(waiting, "awaiting_approval", "review", Date.now() - 30, { gate }),
    gate,
  }
}

const pull = {
  number: 1,
  url: "https://github.com/owner/repo/pull/1",
  state: "open" as const,
  headSHA: "abc123",
  draft: true,
}

const comment = (body: string, author = "alice") => {
  const at = new Date().toISOString()
  return { id: 99, author, body, createdAt: at, updatedAt: at }
}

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
      currentPullRequest: pull,
    })
    expect(result.decision.kind).toBe("approved")
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: comment(approvalCommand(gate.id, gate.revision)),
        authorizedUsers: ["alice"],
        currentHeadSHA: "different",
        currentPullRequest: pull,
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
          currentPullRequest: pull,
        }),
      () =>
        validateDecision({
          job: current,
          gate,
          comment: comment(approvalCommand(gate.id, gate.revision), "mallory"),
          authorizedUsers: ["alice"],
          currentHeadSHA: "abc123",
          currentPullRequest: pull,
        }),
      () =>
        validateDecision({
          job: current,
          gate,
          comment: { ...comment("not a command"), body: "not a command" },
          authorizedUsers: ["alice"],
          currentHeadSHA: "abc123",
          currentPullRequest: pull,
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
          currentPullRequest: pull,
        }),
    ]
    for (const fn of cases) expect(fn).toThrow()
  })

  it("rejects comments edited into an approval command", () => {
    const { job: current, gate } = awaiting()
    const original = comment(approvalCommand(gate.id, gate.revision))
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: {
          ...original,
          createdAt: new Date(gate.createdAt + 1_000).toISOString(),
          updatedAt: new Date(gate.createdAt + 5_000).toISOString(),
        },
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc123",
        currentPullRequest: pull,
      }),
    ).toThrow(/edited/)
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: {
          ...original,
          createdAt: new Date(gate.createdAt - 60_000).toISOString(),
          updatedAt: new Date().toISOString(),
        },
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc123",
        currentPullRequest: pull,
      }),
    ).toThrow()
  })

  it("rejects even a one-second creation/modification difference", () => {
    const { job: current, gate } = awaiting()
    const original = comment(approvalCommand(gate.id, gate.revision))
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: { ...original, updatedAt: new Date(Date.parse(original.createdAt) + 1_000).toISOString() },
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc123",
        currentPullRequest: pull,
      }),
    ).toThrow(/edited/)
  })

  it("requires the gate, worktree and current GitHub PR to agree", () => {
    const { job: current, gate } = awaiting()
    const base = {
      job: current,
      gate,
      comment: comment(approvalCommand(gate.id, gate.revision)),
      authorizedUsers: ["alice"],
      currentHeadSHA: "abc123",
      currentPullRequest: pull,
    }
    expect(() =>
      validateDecision({ ...base, currentPullRequest: { ...pull, headSHA: "different" } }),
    ).toThrow(/pull request head/)
    expect(() =>
      validateDecision({ ...base, currentPullRequest: { ...pull, state: "closed" } }),
    ).toThrow(/no longer open/)
    expect(() =>
      validateDecision({ ...base, currentPullRequest: { ...pull, state: "merged" } }),
    ).toThrow(/no longer open/)
    expect(() =>
      validateDecision({ ...base, currentPullRequest: { ...pull, number: 2 } }),
    ).toThrow(/no longer points/)
    expect(() =>
      validateDecision({ ...base, currentPullRequest: { ...pull, url: "https://github.com/owner/repo/pull/2" } }),
    ).toThrow(/no longer points/)
    expect(() => validateDecision({ ...base, currentHeadSHA: "different" })).toThrow(/worktree HEAD/)
    expect(() => validateDecision({ ...base, currentPullRequest: undefined })).toThrow(/could not verify/)
  })

  it("accepts the same reviewed commit whether the pull request is a draft or regular", () => {
    const { job: current, gate } = awaiting()
    for (const draft of [true, false]) {
      expect(
        validateDecision({
          job: current,
          gate,
          comment: comment(approvalCommand(gate.id, gate.revision)),
          authorizedUsers: ["alice"],
          currentHeadSHA: "abc123",
          currentPullRequest: { ...pull, draft },
        }).decision.kind,
      ).toBe("approved")
    }
  })

  it("rejects duplicate decision comments", () => {
    const { job: current, gate } = awaiting()
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: comment(approvalCommand(gate.id, gate.revision)),
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc123",
        currentPullRequest: pull,
        processedCommentIDs: [99],
      }),
    ).toThrow(/already been processed/)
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
        currentPullRequest: pull,
      }).decision.outcome,
    ).toBe("approved")
    expect(() =>
      validateDecision({
        job: current,
        gate,
        comment: comment(outcomeCommand(gate.id, gate.revision, "blocked")),
        authorizedUsers: ["alice"],
        currentHeadSHA: "abc123",
        currentPullRequest: pull,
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
        currentPullRequest: undefined,
      }),
    ).toThrow(/no remotely accessible pull request/)
  })
})
