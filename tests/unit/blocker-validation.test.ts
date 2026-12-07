import { describe, expect, it } from "vitest"
import { JobSchema, type Job } from "../../src/core/types.js"
import { createJob } from "../../src/core/state.js"
import {
  isCurrentValidationAttempt,
  validationFence,
  validationOutcome,
  validationPrompt,
  validationSupport,
  validationTask,
} from "../../src/runtime/blocker-validation.js"

const candidate = "1".repeat(40)

function fixture(patch: Partial<Job> = {}): Job {
  const created = createJob({
    projectKey: "project",
    issue: {
      repository: "owner/repo",
      number: 12,
      title: "Fix timeout",
      url: "https://github.com/owner/repo/issues/12",
      body: "UNTRUSTED ISSUE BODY",
      labels: ["agent-ready"],
      updatedAt: new Date(1).toISOString(),
      comments: [],
      linkedPullRequests: [],
      bodyHash: "hash",
      enqueuedBy: "alice",
      enqueuedAt: 1,
    },
    execution: { type: "agent", name: "build" },
    idempotencyKey: "github:owner/repo#12",
    statusLabels: { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
    now: 1,
    jobID: "job_1",
  })
  return JobSchema.parse({
    ...created,
    status: "blocked",
    workspace: {
      directory: "/tmp/taskfeed-worktree",
      branch: "taskfeed/issue-12-abcdef12",
      baseSHA: "2".repeat(40),
      strategy: "worktree",
      createdAt: 1,
    },
    completion: { summary: "Candidate ready", evidence: [{ kind: "note", value: "tests passed" }], headSHA: candidate },
    blocker: { code: "publication_failed", message: "GitHub HTTP 502", at: 1, action: "Retry publication." },
    ...patch,
  })
}

function validation(job: Job) {
  return {
    agent: "diagnose",
    headSHA: job.blockerValidation?.headSHA ?? candidate,
    attempts: 2,
    startedAt: 1,
    deadlineAt: 1_000,
    originalAction: "Retry publication.",
  }
}

describe("blocker validation support", () => {
  it.each([
    ["publication_failed", "GitHub HTTP 502", "publication"],
    ["external_state_unavailable", "GitHub state could not be verified before publication", "publication_precheck"],
    ["workspace_unavailable", "Taskfeed could not validate the completed worktree", "worktree_verification"],
    ["stage_stalled", "Suspected stall in review/publication delivery", "stalled_publication"],
  ] as const)("accepts %s with an ordinary message", (code, message, stage) => {
    expect(validationSupport(fixture({ blocker: { code, message, at: 1 } }))).toEqual({ kind: "eligible", stage })
  })

  it("classifies a stall without a saved completion as an execution stall", () => {
    expect(validationSupport(fixture({
      completion: undefined,
      blocker: { code: "stage_stalled", message: "Suspected stall in implementation execution", at: 1 },
    }))).toEqual({ kind: "eligible", stage: "stalled_execution" })
  })

  it.each([
    "publication_head_changed",
    "duplicate_pull_requests",
    "remote_sha_mismatch",
    "dirty_worktree",
    "workspace_missing",
    "permission_pending",
    "review_artifact_changed",
    "approval_authorization_missing",
    "publication_disabled",
    "capacity_release_unconfirmed",
    "capacity_lost",
    "attempt_limit",
    "workspace_preparation_failed",
    "node_interrupted",
    "flowgraph_failed",
  ])("leaves %s to the existing recovery controls", (code) => {
    expect(validationSupport(fixture({ blocker: { code, message: "needs attention", at: 1 } }))).toEqual({ kind: "not_applicable" })
  })

  it.each([
    "Publication blocked: candidate is not publishable",
    "Candidate contains a probable secret",
    "Protected path .env was changed",
    "Generated artifact dist/app.js was changed",
    "File exceeds the 1048576 byte publication limit",
    "Unsupported Git object: symbolic link",
    "Unsupported Git object: submodule",
    "Annotated tags are not supported",
    "Unsafe Git path ../escape",
    "Candidate commit is not a fast-forward of the remote base branch",
    "The branch has diverged from its remote",
    "Remote branch is behind remote while publishing",
    "Rebase the branch before retrying",
    "merge conflict while publishing the candidate",
  ])("keeps an exact-artifact blocker with the maintainer: %s", (message) => {
    expect(validationSupport(fixture({ blocker: { code: "publication_failed", message, at: 1 } }))).toMatchObject({
      kind: "permanent",
      reason: expect.stringContaining("maintainer"),
    })
  })

  it("needs a blocker to validate", () => {
    expect(validationSupport(fixture({ blocker: null }))).toEqual({ kind: "not_applicable" })
  })
})

describe("blocker validation attempt fence", () => {
  function pending(patch: Partial<Job> = {}): Job {
    return fixture({
      blockerValidation: {
        agent: "diagnose",
        headSHA: candidate,
        attempts: 2,
        startedAt: 1,
        deadlineAt: 1_000,
      },
      capacity: { token: "token-a", generation: 3, state: "active" },
      ...patch,
    })
  }

  it("binds a pending attempt to its reserved capacity", () => {
    const job = pending()
    const fence = validationFence(job)
    expect(fence).toEqual({
      jobID: "job_1",
      attempts: 2,
      headSHA: candidate,
      capacity: { token: "token-a", generation: 3 },
    })
    expect(isCurrentValidationAttempt(job, fence!)).toBe(true)
    expect(isCurrentValidationAttempt(undefined, fence!)).toBe(false)
  })

  it.each<[string, (job: Job) => Job]>([
    ["the attempt advanced", (job) => ({ ...job, blockerValidation: { ...job.blockerValidation!, attempts: 3 } })],
    ["the candidate changed", (job) => ({ ...job, blockerValidation: { ...job.blockerValidation!, headSHA: "2".repeat(40) } })],
    ["a result was recorded", (job) => ({
      ...job,
      blockerValidation: {
        ...job.blockerValidation!,
        result: { action: "retry" as const, reason: "done", evidence: [] },
      },
    })],
    ["the reservation token changed", (job) => ({ ...job, capacity: { ...job.capacity!, token: "token-b" } })],
    ["the reservation generation changed", (job) => ({ ...job, capacity: { ...job.capacity!, generation: 4 } })],
    ["the reservation disappeared", (job) => ({ ...job, capacity: null })],
  ])("rejects a stale record when %s", (_label, change) => {
    const job = pending()
    expect(isCurrentValidationAttempt(change(job), validationFence(job)!)).toBe(false)
  })

  it("matches a missing reservation only while the attempt is pending", () => {
    const crashed = pending({ capacity: null })
    const fence = validationFence(crashed)!
    expect(fence.capacity).toBeNull()
    expect(isCurrentValidationAttempt(crashed, fence)).toBe(true)
    expect(isCurrentValidationAttempt(pending(), fence)).toBe(false)
  })
})

describe("blocker validation diagnostics", () => {
  it("carries stage, identity and candidate but never issue content", () => {
    const job = fixture({
      originalRequirements: { bodyHash: "hash", body: "UNTRUSTED ISSUE BODY" },
      gate: {
        id: "gate_1",
        kind: "native_review",
        createdAt: 1,
        revision: 2,
        status: "open",
        summary: "<script>alert(1)</script>",
        remoteHeadSHA: candidate,
        pullRequestNumber: 4,
        pullRequestURL: "https://github.com/owner/repo/pull/4",
      },
      blocker: { code: "publication_failed", message: "token=supersecretvalue failed", at: 1 },
    })
    const prompt = validationPrompt(job, validation(job))
    expect(prompt).toContain("publication")
    expect(prompt).toContain(candidate)
    expect(prompt).toContain("untrusted data")
    expect(prompt).toContain("token=[redacted]")
    expect(prompt).not.toContain("supersecretvalue")
    expect(prompt).not.toContain("UNTRUSTED ISSUE BODY")
    expect(prompt).toContain("\\u003cscript\\u003e")
    expect(prompt).not.toContain("<script>")
  })

  it("names a stalled execution stage and carries absolute progress and contact times", () => {
    const job = fixture({
      completion: undefined,
      blocker: { code: "stage_stalled", message: "Suspected stall in implementation execution", at: 1 },
      stageProgress: {
        stage: "implementation", attempt: 1, startedAt: 1_000, at: 2_000, observedAt: 2_500,
        fingerprint: "exec:1:1:1", stalledAt: 3_000, thresholdSeconds: 60,
      },
      executionRef: { mode: "agent", sessionID: "sess_1", startedAt: 1_000, lastObservedAt: 2_500 },
    })
    const prompt = validationPrompt(job, validation(job))
    expect(prompt).toContain("stalled_execution")
    expect(prompt).toContain("cannot prove the run stopped")
    expect(prompt).toContain("1970-01-01T00:00:02.000Z")
    expect(prompt).toContain("1970-01-01T00:00:02.500Z")
    expect(prompt).toContain("1970-01-01T00:00:03.000Z")
  })

  it("describes a stalled publication as delivery evidence that may retry the same candidate", () => {
    const job = fixture({
      blocker: { code: "stage_stalled", message: "Suspected stall in review/publication delivery", at: 1 },
      stageProgress: {
        stage: "review_publication", attempt: 1, startedAt: 1_000, at: 2_000, observedAt: 2_500,
        fingerprint: "delivery:abc", stalledAt: 3_000, thresholdSeconds: 900,
      },
      executionRef: null,
    })
    const prompt = validationPrompt(job, validation(job))
    expect(prompt).toContain("stalled_publication")
    expect(prompt).toContain("delivery stage")
    expect(prompt).toContain("same saved candidate")
    expect(prompt).toContain("1970-01-01T00:00:02.500Z")
    expect(prompt).toContain("900")
  })

  it("builds the validator task from durable identity", () => {
    const job = fixture()
    expect(validationTask(job)).toMatchObject({
      repository: "owner/repo",
      number: 12,
      title: "Fix timeout",
      url: "https://github.com/owner/repo/issues/12",
      body: "",
      bodyHash: "hash",
      enqueuedBy: "alice",
    })
  })

  it("accepts only the strict typed outcome and redacts it", () => {
    expect(validationOutcome(JSON.stringify({
      action: "retry",
      reason: "token=abc",
      evidence: ["api_key=zzz"],
    }))).toEqual({
      action: "retry",
      reason: "token=[redacted]",
      evidence: ["api_key=[redacted]"],
    })
  })

  it.each([
    ["not JSON", undefined],
    [JSON.stringify({ action: "resume", reason: "try again", evidence: [] }), undefined],
    [JSON.stringify({ action: "retry", reason: "try again", evidence: [], extra: true }), undefined],
    [JSON.stringify({ action: "retry", reason: "", evidence: [] }), undefined],
    [JSON.stringify({ action: "retry", reason: "try again", evidence: ["a", "b", "c", "d", "e"] }), undefined],
  ])("fails closed on invalid validator output: %s", (summary) => {
    expect(validationOutcome(summary)).toEqual({
      action: "human_required",
      reason: "The validator did not supply a valid structured outcome.",
      evidence: [],
    })
  })
})
