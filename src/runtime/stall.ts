import type { Job, JobStatus, StallStage, StageProgress } from "../core/types.js"
import { stableHash } from "../util/ids.js"

export interface StallThresholds {
  readonly stall_seconds: number
  readonly stall_seconds_by_stage?: Partial<Record<StallStage, number>>
}

export function stallThreshold(limits: StallThresholds, stage: StallStage): number {
  return limits.stall_seconds_by_stage?.[stage] ?? limits.stall_seconds
}

/**
 * Active implementation work is the default. A changes-requested review rework
 * runs in the review/publication stage; saved completion delivery is handled
 * separately from durable delivery checkpoints.
 */
export function activeExecutionStage(job: Pick<Job, "completion" | "gate">): StallStage {
  return job.gate?.status === "changes_requested" && job.completion === undefined
    ? "review_publication"
    : "implementation"
}

/**
 * Only checkpoints that can change through meaningful delivery work. Retry
 * timestamps, failure counters and observation times are deliberately absent:
 * a timer or retry write must never prove progress.
 */
export function deliveryFingerprint(
  job: Pick<Job, "completion" | "publication" | "candidateHistory" | "gate" | "integrationReview">,
  executionProgress?: string,
): string | undefined {
  if (job.completion === undefined) return undefined
  const gate = job.gate
  const review = job.integrationReview
  const value = JSON.stringify({
    completion: job.completion.headSHA ?? null,
    publication: job.publication
      ? {
          status: job.publication.status,
          headSHA: job.publication.headSHA ?? null,
          pullRequestNumber: job.publication.pullRequestNumber ?? null,
          pullRequestURL: job.publication.pullRequestURL ?? null,
          baseAdvanced: job.publication.baseAdvanced === true,
        }
      : null,
    candidates: job.candidateHistory?.length ?? 0,
    gate: gate
      ? {
          id: gate.id,
          status: gate.status,
          commentID: gate.commentID ?? null,
          artifactCommentID: gate.artifact?.type === "content" ? gate.artifact.commentID ?? null : null,
        }
      : null,
    review: review
      ? {
          requestID: review.requestID,
          headSHA: review.headSHA,
          status: review.status,
          baseUpdate: review.baseUpdate?.sha ?? null,
        }
      : null,
    ...(executionProgress === undefined ? {} : { executionProgress }),
  })
  return `delivery:${stableHash(value, 32)}`
}

export interface StallEvaluation {
  readonly stage: StallStage
  readonly status: JobStatus
  readonly blockerCode?: string
  readonly attempts: number
  readonly startedAt?: number
  readonly stageProgress?: StageProgress
  /** Stage-scoped fingerprint; absent means progress cannot be observed. */
  readonly progress?: string
  readonly thresholdSeconds: number
  readonly now: number
  /** A completion, open gate, decision or cancellation owns this state. */
  readonly inactive: boolean
}

export type StallDecision =
  | { readonly kind: "ignore" }
  | { readonly kind: "observed"; readonly stageProgress: StageProgress }
  | { readonly kind: "baseline"; readonly stageProgress: StageProgress }
  | { readonly kind: "advanced"; readonly stageProgress: StageProgress }
  | { readonly kind: "stalled"; readonly stageProgress: StageProgress }

/**
 * A fingerprint change is the only proof of meaningful progress. An unchanged
 * fingerprint past the threshold is a suspected stall, not proof of inactivity:
 * the provider may still be working, so callers retain capacity and never
 * replay the run. Observations update `observedAt` without advancing `at`.
 */
export function evaluateStall(input: StallEvaluation): StallDecision {
  const running = input.status === "starting" || input.status === "running"
  const stalled = input.status === "blocked" && input.blockerCode === "stage_stalled"
  if ((!running && !stalled) || input.inactive || input.progress === undefined || input.startedAt === undefined) {
    return { kind: "ignore" }
  }
  const previous = input.stageProgress
  const sameEpisode = previous !== undefined &&
    previous.stage === input.stage &&
    previous.attempt === input.attempts &&
    previous.startedAt === input.startedAt
  if (!sameEpisode) {
    // Never guess about an existing stall episode: its original progress record
    // is the only evidence that a progress-source change means recovery.
    if (stalled) return { kind: "ignore" }
    return {
      kind: "baseline",
      stageProgress: {
        stage: input.stage,
        attempt: input.attempts,
        startedAt: input.startedAt,
        at: input.now,
        observedAt: input.now,
        fingerprint: input.progress,
        thresholdSeconds: input.thresholdSeconds,
      },
    }
  }
  if (previous.fingerprint !== input.progress) {
    return {
      kind: "advanced",
      stageProgress: {
        stage: input.stage,
        attempt: input.attempts,
        startedAt: input.startedAt,
        at: input.now,
        observedAt: input.now,
        fingerprint: input.progress,
        thresholdSeconds: input.thresholdSeconds,
      },
    }
  }
  if (stalled) {
    return {
      kind: "stalled",
      stageProgress: { ...previous, observedAt: input.now, thresholdSeconds: input.thresholdSeconds },
    }
  }
  if (input.now - previous.at >= input.thresholdSeconds * 1_000) {
    return {
      kind: "stalled",
      stageProgress: {
        ...previous,
        fingerprint: input.progress,
        // A new episode always gets a fresh stamp so diagnostics and the
        // validator budget never inherit an earlier episode's state.
        stalledAt: input.now,
        observedAt: input.now,
        thresholdSeconds: input.thresholdSeconds,
      },
    }
  }
  if (previous.observedAt === input.now) return { kind: "ignore" }
  return {
    kind: "observed",
    stageProgress: { ...previous, observedAt: input.now, thresholdSeconds: input.thresholdSeconds },
  }
}
