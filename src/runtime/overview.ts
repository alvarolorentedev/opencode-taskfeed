import { JobStatusSchema, type TaskfeedSnapshot } from "../core/types.js"
import { executionOutcomeText } from "../core/comments.js"
import {
  GlobalCapacitySchema,
  ProjectJobSchema,
  ProjectOverviewSchema,
  ProjectRefSchema,
  type GlobalCapacity,
  type ProjectJob,
  type ProjectOverview,
} from "../project-contract.js"
import type { CapacitySnapshot } from "../storage/capacity.js"

const TERMINAL = new Set(["completed", "cancelled"])

export function projectOverview(snapshot: TaskfeedSnapshot): ProjectOverview {
  const project = ProjectRefSchema.parse({
    id: snapshot.project.id,
    canonical: snapshot.project.canonical,
  })
  const counts = Object.fromEntries(JobStatusSchema.options.map((status) => [status, 0])) as Record<
    (typeof JobStatusSchema.options)[number],
    number
  >
  const jobs: ProjectJob[] = []
  for (const job of snapshot.jobs) {
    counts[job.status]++
    if (TERMINAL.has(job.status)) continue
    jobs.push(
      ProjectJobSchema.parse({
        project,
        jobID: job.jobID,
        status: job.status,
        priority: job.priority,
        execution: job.execution,
        attempts: job.attempts,
        sessionID: job.sessionID,
        runID: job.runID,
        workspaceDirectory: job.workspaceDirectory,
        pullRequestURL: job.pullRequestURL,
        pullRequestNumber: job.pullRequestNumber,
        integrationStatus: job.integrationStatus ?? null,
        blocker: job.blocker?.message ?? null,
        lastError: job.lastError,
        executionOutcome: executionOutcomeText(job.executionOutcome) ?? null,
        queueReason: job.queueReason,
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
    jobs,
  })
}

export function globalCapacity(snapshot: CapacitySnapshot): GlobalCapacity {
  return GlobalCapacitySchema.parse({
    limit: snapshot.limit,
    used: snapshot.used,
    ambiguous: snapshot.ambiguous,
  })
}
