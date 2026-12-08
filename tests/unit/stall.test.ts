import { describe, expect, it } from "vitest"
import {
  activeExecutionStage,
  deliveryFingerprint,
  evaluateStall,
  stallThreshold,
} from "../../src/runtime/stall.js"
import type { Job, StageProgress } from "../../src/core/types.js"
import { stallActivity } from "../../src/core/types.js"

const base = {
  stage: "implementation" as const,
  status: "running" as const,
  blockerCode: undefined,
  attempts: 1,
  startedAt: 10_000,
  thresholdSeconds: 60,
  now: 80_000,
  inactive: false,
}

function progress(patch: Partial<StageProgress> = {}): StageProgress {
  return {
    stage: "implementation", attempt: 1, startedAt: 10_000, at: 20_000, observedAt: 20_000,
    fingerprint: "exec:1:1:1", thresholdSeconds: 60, ...patch,
  }
}

describe("stalled stage evaluation", () => {
  it("baselines the first provider fingerprint of the selected stage", () => {
    expect(evaluateStall({ ...base, status: "starting", progress: "exec:1:1:1" })).toEqual({
      kind: "baseline",
      stageProgress: {
        stage: "implementation", attempt: 1, startedAt: 10_000, at: 80_000, observedAt: 80_000,
        fingerprint: "exec:1:1:1", thresholdSeconds: 60,
      },
    })
  })

  it("records a successful observation without advancing meaningful progress", () => {
    expect(evaluateStall({ ...base, stageProgress: progress({ at: 79_000, observedAt: 79_000 }), progress: "exec:1:1:1" }))
      .toEqual({
        kind: "observed",
        stageProgress: progress({ at: 79_000, observedAt: 80_000 }),
      })
  })

  it("ignores an unchanged observation below the threshold when it was already recorded", () => {
    expect(evaluateStall({ ...base, stageProgress: progress({ at: 79_000, observedAt: 80_000 }), progress: "exec:1:1:1" }))
      .toEqual({ kind: "ignore" })
  })

  it("stalls exactly at the threshold and keeps the original progress time", () => {
    const decision = evaluateStall({ ...base, stageProgress: progress({ at: 20_000 }), progress: "exec:1:1:1" })
    expect(decision.kind).toBe("stalled")
    expect(decision.kind === "stalled" && decision.stageProgress)
      .toMatchObject({ stalledAt: 80_000, at: 20_000, observedAt: 80_000 })
  })

  it("treats a changed fingerprint as progress and clears a previous stall", () => {
    const decision = evaluateStall({
      ...base,
      status: "blocked",
      blockerCode: "stage_stalled",
      stageProgress: progress({ at: 20_000, stalledAt: 40_000 }),
      progress: "exec:2:1:1",
    })
    expect(decision.kind).toBe("advanced")
    expect(decision.kind === "advanced" && decision.stageProgress).toEqual({
      stage: "implementation", attempt: 1, startedAt: 10_000, at: 80_000, observedAt: 80_000,
      fingerprint: "exec:2:1:1", thresholdSeconds: 60,
    })
  })

  it("stamps a fresh stall time for a new episode", () => {
    const decision = evaluateStall({
      ...base,
      stageProgress: progress({ at: 20_000, stalledAt: 5_000 }),
      progress: "exec:1:1:1",
    })
    expect(decision.kind).toBe("stalled")
    expect(decision.kind === "stalled" && decision.stageProgress.stalledAt).toBe(80_000)
  })

  it("keeps an existing stall while the fingerprint is unchanged and refreshes observation", () => {
    const decision = evaluateStall({
      ...base,
      status: "blocked",
      blockerCode: "stage_stalled",
      stageProgress: progress({ at: 20_000, stalledAt: 70_000, observedAt: 70_000 }),
      progress: "exec:1:1:1",
    })
    expect(decision).toEqual({
      kind: "stalled",
      stageProgress: progress({ at: 20_000, stalledAt: 70_000, observedAt: 80_000 }),
    })
  })

  it("never adopts another stage's stall episode", () => {
    const decision = evaluateStall({
      ...base,
      stage: "review_publication",
      status: "blocked",
      blockerCode: "stage_stalled",
      stageProgress: progress({ stalledAt: 70_000 }),
      progress: "exec:2:2:2",
    })
    expect(decision).toEqual({ kind: "ignore" })
  })

  it("baselines a new stage even when the old stage was stalled", () => {
    const decision = evaluateStall({
      ...base,
      stage: "review_publication",
      stageProgress: progress({ stalledAt: 70_000 }),
      progress: "exec:2:2:2",
    })
    expect(decision).toMatchObject({
      kind: "baseline",
      stageProgress: { stage: "review_publication", fingerprint: "exec:2:2:2" },
    })
    expect(decision.kind === "baseline" && decision.stageProgress.stalledAt).toBeUndefined()
  })

  it("never adopts an unknown stall episode without its original progress", () => {
    expect(evaluateStall({
      ...base,
      status: "blocked",
      blockerCode: "stage_stalled",
      progress: "exec:1:1:1",
    })).toEqual({ kind: "ignore" })
  })

  it("rebaselines when the attempt identity changes", () => {
    const decision = evaluateStall({ ...base, attempts: 2, stageProgress: progress(), progress: "exec:9:9:9" })
    expect(decision).toMatchObject({ kind: "baseline", stageProgress: { attempt: 2, at: 80_000 } })
  })

  it("uses the supplied stage-appropriate threshold", () => {
    const decision = evaluateStall({
      ...base,
      stage: "review_publication",
      thresholdSeconds: 600,
      stageProgress: progress({ stage: "review_publication", at: 20_000 }),
      progress: "exec:1:1:1",
    })
    expect(decision).toEqual({ kind: "observed", stageProgress: expect.objectContaining({ thresholdSeconds: 600 }) })
  })

  it("ignores waiting, inactive and unobservable states", () => {
    for (const status of ["queued", "paused", "awaiting_approval", "failed", "completed"] as const) {
      expect(evaluateStall({ ...base, status, stageProgress: progress(), progress: "exec:1:1:1" })).toEqual({ kind: "ignore" })
    }
    expect(evaluateStall({ ...base, stageProgress: progress(), progress: "exec:1:1:1", inactive: true })).toEqual({ kind: "ignore" })
    expect(evaluateStall({ ...base, stageProgress: progress() })).toEqual({ kind: "ignore" })
    expect(evaluateStall({ ...base, startedAt: undefined, stageProgress: progress(), progress: "exec:1:1:1" })).toEqual({ kind: "ignore" })
  })
})

type DeliveryState = Pick<Job, "completion" | "publication" | "candidateHistory" | "gate" | "integrationReview">

function delivery(patch: Partial<DeliveryState> = {}): DeliveryState {
  return {
    completion: { summary: "done", evidence: [], headSHA: "1".repeat(40) },
    publication: null,
    candidateHistory: undefined,
    gate: null,
    integrationReview: undefined,
    ...patch,
  }
}

describe("delivery checkpoints", () => {
  it("selects the execution stage from the review gate without assuming delivery", () => {
    expect(activeExecutionStage({ completion: undefined, gate: { status: "changes_requested" } as unknown as Job["gate"] }))
      .toBe("review_publication")
    expect(activeExecutionStage({ completion: undefined, gate: null })).toBe("implementation")
    expect(activeExecutionStage({
      completion: { summary: "done", evidence: [] },
      gate: { status: "changes_requested" } as unknown as Job["gate"],
    })).toBe("implementation")
  })

  it("falls back to the shared threshold and honours a bounded per-stage override", () => {
    expect(stallThreshold({ stall_seconds: 3_600 }, "review_publication")).toBe(3_600)
    expect(stallThreshold({ stall_seconds: 3_600, stall_seconds_by_stage: { review_publication: 900 } }, "review_publication"))
      .toBe(900)
    expect(stallThreshold({ stall_seconds: 3_600, stall_seconds_by_stage: { implementation: 600 } }, "review_publication"))
      .toBe(3_600)
  })

  it("derives the activity label from the fingerprint prefix", () => {
    expect(stallActivity({ stage: "implementation", fingerprint: "exec:1" })).toBe("execution")
    expect(stallActivity({ stage: "review_publication", fingerprint: "delivery:abc" })).toBe("delivery")
    expect(stallActivity({ stage: "review_publication", fingerprint: "exec:1" })).toBe("execution")
    expect(stallActivity({ stage: "implementation" })).toBe("execution")
  })

  it("changes when a saved completion or publication checkpoint changes", () => {
    const fingerprint = deliveryFingerprint(delivery())!
    expect(fingerprint).toMatch(/^delivery:[0-9a-f]+$/u)
    expect(deliveryFingerprint(delivery({ completion: { summary: "done", evidence: [], headSHA: "2".repeat(40) } })))
      .not.toBe(fingerprint)
    expect(deliveryFingerprint(delivery({
      publication: {
        status: "failed", branch: "taskfeed/x", headSHA: "1".repeat(40), error: "HTTP 502", retryable: true,
      },
    }))).not.toBe(fingerprint)
    expect(deliveryFingerprint(delivery({
      publication: {
        status: "published", headSHA: "1".repeat(40), pullRequestNumber: 4,
        pullRequestURL: "https://github.com/owner/repo/pull/4",
      },
    }))).not.toBe(fingerprint)
    expect(deliveryFingerprint(delivery({ gate: {
      id: "gate_1", kind: "native_review", createdAt: 1, revision: 1, status: "open", commentID: 9,
    } }))).not.toBe(fingerprint)
    expect(deliveryFingerprint(delivery({ candidateHistory: [{ at: 1, completion: delivery().completion!, gate: null, publication: null }] })))
      .not.toBe(fingerprint)
  })

  it("ignores retry, failure and observation timestamps", () => {
    const fingerprint = deliveryFingerprint(delivery({
      publication: { status: "failed", headSHA: "1".repeat(40), error: "HTTP 502" },
    }))
    const retried = deliveryFingerprint(delivery({
      completion: { summary: "done", evidence: [], headSHA: "1".repeat(40), failures: 4, retryAt: 999_999 },
      publication: { status: "failed", headSHA: "1".repeat(40), error: "HTTP 502", retryable: true, retryAt: 999_999 },
    }))
    expect(retried).toBe(fingerprint)
    expect(deliveryFingerprint(delivery({ completion: undefined }))).toBeUndefined()
  })

  it("tracks the integration review identity, status and provider progress without timestamps", () => {
    const plain = deliveryFingerprint(delivery())!
    const review = {
      headSHA: "1".repeat(40), reviewer: "review", requestID: "review_1",
      startedAt: 10_000, status: "running" as const,
    }
    const running = deliveryFingerprint(delivery({ integrationReview: review }))!
    expect(running).not.toBe(plain)
    expect(deliveryFingerprint(delivery({ integrationReview: { ...review, startedAt: 999_999 } }))).toBe(running)
    expect(deliveryFingerprint(delivery({ integrationReview: { ...review, status: "approved" } }))).not.toBe(running)
    expect(deliveryFingerprint(delivery({ integrationReview: review }), "2:10:5")).not.toBe(running)
    expect(deliveryFingerprint(delivery({ integrationReview: review }), "2:10:5"))
      .toBe(deliveryFingerprint(delivery({ integrationReview: review }), "2:10:5"))
  })
})
