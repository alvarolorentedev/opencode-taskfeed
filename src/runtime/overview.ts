import { JobStatusSchema, type TaskfeedSnapshot } from "../ui/contracts.js"
import {
  GlobalCapacitySchema,
  ProjectJobSchema,
  ProjectOverviewSchema,
  ProjectRefSchema,
  type GlobalCapacity,
  type ProjectJob,
  type ProjectOverview,
} from "../project-contract.js"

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
        revision: job.revision,
        canRecoverOrphan: job.canRecoverOrphan,
        canDelete: job.canDelete,
        status: job.status,
        priority: job.priority,
        execution: job.execution,
        attempts: job.attempts,
        remainingAttempts: job.remainingAttempts,
        sessionID: job.sessionID,
        runID: job.runID,
        workspaceDirectory: job.workspaceDirectory,
        pullRequestURL: job.pullRequestURL,
        pullRequestNumber: job.pullRequestNumber,
        blocker: job.blocker?.message ?? null,
        lastError: job.lastError,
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
  // OpenCode 2.6.6 rejects undefined members in RPC JSON outputs; Zod keeps explicit undefined keys.
  return ProjectOverviewSchema.parse(JSON.parse(JSON.stringify({
    project,
    config: snapshot.config,
    scheduler: snapshot.scheduler,
    counts,
    jobs,
  })))
}

export function globalCapacity(snapshot: GlobalCapacity): GlobalCapacity {
  return GlobalCapacitySchema.parse(JSON.parse(JSON.stringify({
    limit: snapshot.limit,
    used: snapshot.used,
    ambiguous: snapshot.ambiguous,
  })))
}
