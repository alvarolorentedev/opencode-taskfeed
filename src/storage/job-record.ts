import { z } from "zod"
import { JobRecordSchema, JobSchema, type Job } from "../core/types.js"

const fields = JobRecordSchema.shape
const StoredJob = JobRecordSchema.omit({
  schemaVersion: true, workspacePlan: true, preparationFailures: true, launch: true, launchAttempt: true,
  completion: true, candidateHistory: true, publication: true, gate: true, pendingDecision: true, integrationReview: true,
}).extend({
  schemaVersion: z.literal(2),
  preparation: z.object({ plan: fields.workspacePlan, failures: fields.preparationFailures }).optional(),
  launch: z.object({ phase: fields.launch.unwrap(), attempt: fields.launchAttempt }).optional(),
  delivery: z.object({
    candidate: fields.completion, history: fields.candidateHistory, publication: fields.publication.optional(),
    gate: fields.gate.optional(), decision: fields.pendingDecision.optional(), integrationReview: fields.integrationReview,
  }).optional(),
})

// Active callers keep one normalized shape. A write upgrades only that job under the store mutex.
export const StoredJobReader = z.union([JobSchema, StoredJob.transform((value): Job => JobSchema.parse({
  ...value, schemaVersion: 1,
  workspacePlan: value.preparation?.plan, preparationFailures: value.preparation?.failures,
  launch: value.launch?.phase, launchAttempt: value.launch?.attempt,
  completion: value.delivery?.candidate, candidateHistory: value.delivery?.history, publication: value.delivery?.publication ?? null,
  gate: value.delivery?.gate ?? null, pendingDecision: value.delivery?.decision ?? null, integrationReview: value.delivery?.integrationReview,
}))])

export function storedJob(job: Job): z.input<typeof StoredJob> {
  const { workspacePlan, preparationFailures, launch, launchAttempt, completion, candidateHistory, publication,
    gate, pendingDecision, integrationReview, ...rest } = job
  return {
    ...rest, schemaVersion: 2,
    ...(workspacePlan || preparationFailures !== undefined ? { preparation: { plan: workspacePlan, failures: preparationFailures } } : {}),
    ...(launch ? { launch: { phase: launch, attempt: launchAttempt } } : {}),
    ...(completion || candidateHistory || publication || gate || pendingDecision || integrationReview ? {
      delivery: { candidate: completion, history: candidateHistory, publication: publication ?? undefined,
        gate: gate ?? undefined, decision: pendingDecision ?? undefined, integrationReview },
    } : {}),
  }
}
