import { describe, expect, it } from "vitest"
import { evaluateStall } from "../../src/runtime/stall.js"
import type { StageProgress } from "../../src/core/types.js"

const base = {
  status: "running" as const,
  blockerCode: undefined,
  attempts: 1,
  startedAt: 10_000,
  thresholdSeconds: 60,
  now: 80_000,
  inactive: false,
}

function progress(patch: Partial<StageProgress> = {}): StageProgress {
  return { stage: "implementation", attempt: 1, startedAt: 10_000, at: 20_000, fingerprint: "1:1:1", thresholdSeconds: 60, ...patch }
}

describe("stalled stage evaluation", () => {
  it("baselines the first provider fingerprint", () => {
    expect(evaluateStall({ ...base, status: "starting", progress: "1:1:1" })).toEqual({
      kind: "baseline",
      stageProgress: { stage: "implementation", attempt: 1, startedAt: 10_000, at: 80_000, fingerprint: "1:1:1", thresholdSeconds: 60 },
    })
  })

  it("ignores unchanged progress below the threshold", () => {
    expect(evaluateStall({ ...base, stageProgress: progress({ at: 79_000 }), progress: "1:1:1" })).toEqual({ kind: "ignore" })
  })

  it("stalls exactly at the threshold and keeps the original stall time", () => {
    const decision = evaluateStall({ ...base, stageProgress: progress({ at: 20_000 }), progress: "1:1:1" })
    expect(decision.kind).toBe("stalled")
    expect(decision.kind === "stalled" && decision.stageProgress).toMatchObject({ stalledAt: 80_000, at: 20_000 })
  })

  it("treats a changed fingerprint as progress and clears a previous stall", () => {
    const decision = evaluateStall({
      ...base,
      status: "blocked",
      blockerCode: "stage_stalled",
      stageProgress: progress({ at: 20_000, stalledAt: 40_000 }),
      progress: "2:1:1",
    })
    expect(decision.kind).toBe("advanced")
    expect(decision.kind === "advanced" && decision.stageProgress).toEqual({
      stage: "implementation", attempt: 1, startedAt: 10_000, at: 80_000, fingerprint: "2:1:1", thresholdSeconds: 60,
    })
  })

  it("stamps a fresh stall time for a new episode", () => {
    const decision = evaluateStall({
      ...base,
      stageProgress: progress({ at: 20_000, stalledAt: 5_000 }),
      progress: "1:1:1",
    })
    expect(decision.kind).toBe("stalled")
    expect(decision.kind === "stalled" && decision.stageProgress.stalledAt).toBe(80_000)
  })

  it("keeps an existing stall while the fingerprint is unchanged", () => {
    const decision = evaluateStall({
      ...base,
      status: "blocked",
      blockerCode: "stage_stalled",
      stageProgress: progress({ at: 20_000, stalledAt: 70_000 }),
      progress: "1:1:1",
    })
    expect(decision).toEqual({ kind: "stalled", stageProgress: progress({ at: 20_000, stalledAt: 70_000 }) })
  })

  it("never adopts an unknown stall episode without its original progress", () => {
    expect(evaluateStall({
      ...base,
      status: "blocked",
      blockerCode: "stage_stalled",
      progress: "1:1:1",
    })).toEqual({ kind: "ignore" })
  })

  it("rebaselines when the attempt identity changes", () => {
    const decision = evaluateStall({ ...base, attempts: 2, stageProgress: progress(), progress: "9:9:9" })
    expect(decision).toMatchObject({ kind: "baseline", stageProgress: { attempt: 2, at: 80_000 } })
  })

  it("ignores waiting, inactive and unobservable states", () => {
    for (const status of ["queued", "paused", "awaiting_approval", "failed", "completed"] as const) {
      expect(evaluateStall({ ...base, status, stageProgress: progress(), progress: "1:1:1" })).toEqual({ kind: "ignore" })
    }
    expect(evaluateStall({ ...base, stageProgress: progress(), progress: "1:1:1", inactive: true })).toEqual({ kind: "ignore" })
    expect(evaluateStall({ ...base, stageProgress: progress() })).toEqual({ kind: "ignore" })
    expect(evaluateStall({ ...base, startedAt: undefined, stageProgress: progress(), progress: "1:1:1" })).toEqual({ kind: "ignore" })
  })
})
