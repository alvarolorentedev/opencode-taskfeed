import { JobStatusSchema, type TaskfeedSnapshot } from "../core/types.js"
import { executionOutcomeText } from "../core/comments.js"
import {
  AttentionJobSchema,
  GlobalCapacitySchema,
  ProjectOverviewSchema,
  ProjectRefSchema,
  type GlobalCapacity,
  type ProjectOverview,
} from "../project-contract.js"
import type { CapacitySnapshot } from "../storage/capacity.js"

const ATTENTION = new Set(["starting", "running", "awaiting_approval", "integrating", "blocked"])

export function projectOverview(snapshot: TaskfeedSnapshot): ProjectOverview {
  const project = ProjectRefSchema.parse({
    id: snapshot.project.id,
    canonical: snapshot.project.canonical,
  })
  const counts = Object.fromEntries(JobStatusSchema.options.map((status) => [status, 0])) as Record<
    (typeof JobStatusSchema.options)[number],
    number
  >
  const attention = []
  for (const job of snapshot.jobs) {
    counts[job.status]++
    if (!ATTENTION.has(job.status)) continue
    attention.push(
      AttentionJobSchema.parse({
        project,
        jobID: job.jobID,
        status: job.status,
        sessionID: job.sessionID,
        workspaceDirectory: job.workspaceDirectory,
        pullRequestURL: job.pullRequestURL,
        pullRequestNumber: job.pullRequestNumber,
        blocker: job.blocker?.message ?? job.lastError,
        executionOutcome: executionOutcomeText(job.executionOutcome) ?? null,
        updatedAt: job.updatedAt,
        task: {
          repository: job.task.repository,
          issueNumber: job.task.issueNumber,
          issueURL: job.task.issueURL,
          title: job.task.title,
        },
      }),
    )
  }
  return ProjectOverviewSchema.parse({
    project,
    config: snapshot.config,
    scheduler: snapshot.scheduler,
    counts,
    attention,
  })
}

export function globalCapacity(snapshot: CapacitySnapshot): GlobalCapacity {
  return GlobalCapacitySchema.parse({
    limit: snapshot.limit,
    used: snapshot.used,
    ambiguous: snapshot.ambiguous,
  })
}
