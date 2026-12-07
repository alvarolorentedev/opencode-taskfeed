import type { JobStatus, StageProgress } from "../core/types.js"

const STAGE = "implementation" as const

export interface StallEvaluation {
  readonly status: JobStatus
  readonly blockerCode?: string
  readonly attempts: number
  readonly startedAt?: number
  readonly stageProgress?: StageProgress
  /** Provider-derived fingerprint; absent means progress cannot be observed. */
  readonly progress?: string
  readonly thresholdSeconds: number
  readonly now: number
  /** A completion, open gate, decision or cancellation owns this state. */
  readonly inactive: boolean
}

export type StallDecision =
  | { readonly kind: "ignore" }
  | { readonly kind: "baseline"; readonly stageProgress: StageProgress }
  | { readonly kind: "advanced"; readonly stageProgress: StageProgress }
  | { readonly kind: "stalled"; readonly stageProgress: StageProgress }

/**
 * A fingerprint change is the only proof of meaningful progress. An unchanged
 * fingerprint past the threshold is a stall, not inactivity: the provider may
 * still be working, so callers retain capacity and never replay the run.
 */
export function evaluateStall(input: StallEvaluation): StallDecision {
  const running = input.status === "starting" || input.status === "running"
  const stalled = input.status === "blocked" && input.blockerCode === "stage_stalled"
  if ((!running && !stalled) || input.inactive || input.progress === undefined || input.startedAt === undefined) {
    return { kind: "ignore" }
  }
  const previous = input.stageProgress
  const sameEpisode = previous !== undefined &&
    previous.stage === STAGE &&
    previous.attempt === input.attempts &&
    previous.startedAt === input.startedAt
  if (!sameEpisode) {
    // Never guess about an existing stall episode: its original progress record
    // is the only evidence that a provider-side change means recovery.
    if (stalled) return { kind: "ignore" }
    return {
      kind: "baseline",
      stageProgress: {
        stage: STAGE,
        attempt: input.attempts,
        startedAt: input.startedAt,
        at: input.now,
        fingerprint: input.progress,
        thresholdSeconds: input.thresholdSeconds,
      },
    }
  }
  if (previous.fingerprint !== input.progress) {
    return {
      kind: "advanced",
      stageProgress: {
        stage: STAGE,
        attempt: input.attempts,
        startedAt: input.startedAt,
        at: input.now,
        fingerprint: input.progress,
        thresholdSeconds: input.thresholdSeconds,
      },
    }
  }
  if (stalled) return { kind: "stalled", stageProgress: previous }
  if (input.now - previous.at >= input.thresholdSeconds * 1_000) {
    return {
      kind: "stalled",
      stageProgress: {
        ...previous,
        fingerprint: input.progress,
        // A new episode always gets a fresh stamp so diagnostics and the
        // validator budget never inherit an earlier episode's state.
        stalledAt: input.now,
        thresholdSeconds: input.thresholdSeconds,
      },
    }
  }
  return { kind: "ignore" }
}
