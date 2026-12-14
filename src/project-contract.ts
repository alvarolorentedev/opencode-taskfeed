import { ExecutionModeSchema } from "./core/types.js"
import { z } from "zod"
import {
  JobPrioritySchema,
  JobStatusSchema,
  TaskfeedSnapshotSchema,
} from "./ui/contracts.js"

const SafeText = z.string().min(1).max(4096).regex(/^[^\u0000-\u001f\u007f]+$/u)

export const ProjectRefSchema = z
  .object({
    id: z.string().min(1).max(1024).regex(/^[^\u0000-\u001f\u007f]+$/u),
    canonical: SafeText.refine(
      (value) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(value) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(value),
      "canonical must be an absolute path without parent segments",
    ),
  })
  .strict()
export type ProjectRef = z.infer<typeof ProjectRefSchema>

export const ProjectIssueSchema = z.enum([
  "checkout_unavailable",
  "stale_project",
  "moved_project",
  "invalid_config",
  "state_unavailable",
])
export type ProjectIssue = z.infer<typeof ProjectIssueSchema>

export const ProjectInspectionSchema = z
  .object({
    project: ProjectRefSchema,
    config: z.enum(["valid", "missing", "invalid", "unknown"]),
    repository: z.string().nullable(),
    automation: z.object({ enabled: z.boolean(), paused: z.boolean() }).strict().nullable(),
    shouldActivate: z.boolean(),
    issue: ProjectIssueSchema.nullable(),
  })
  .strict()
export type ProjectInspection = z.infer<typeof ProjectInspectionSchema>

export const ProjectJobSchema = z
  .object({
    project: ProjectRefSchema,
    jobID: z.string().min(1),
    revision: z.number().int().nonnegative().optional(),
    canRecoverOrphan: z.boolean().optional(),
    canDelete: z.boolean().optional(),
    status: JobStatusSchema,
    priority: JobPrioritySchema,
    execution: ExecutionModeSchema,
    attempts: z.number().int().nonnegative(),
    remainingAttempts: z.number().int().nonnegative().optional(),
    sessionID: z.string().nullable(),
    runID: z.string().nullable(),
    workspaceDirectory: z.string().nullable(),
    pullRequestURL: z.string().url().nullable(),
    pullRequestNumber: z.number().int().positive().nullable(),
    blocker: z.string().nullable(),
    lastError: z.string().nullable(),
    queueReason: z.string().nullable(),
    updatedAt: z.number().int().nonnegative(),
    task: z
      .object({
        repository: z.string().min(1),
        issueNumber: z.number().int().positive(),
        issueURL: z.string().url(),
        title: z.string(),
      })
      .strict(),
  })
  .strict()
export type ProjectJob = z.infer<typeof ProjectJobSchema>

export const ProjectOverviewSchema = z
  .object({
    project: ProjectRefSchema,
    config: TaskfeedSnapshotSchema.shape.config,
    scheduler: TaskfeedSnapshotSchema.shape.scheduler,
    counts: z.record(JobStatusSchema, z.number().int().nonnegative()),
    jobs: z.array(ProjectJobSchema),
  })
  .strict()
export type ProjectOverview = z.infer<typeof ProjectOverviewSchema>

export const GlobalCapacitySchema = z
  .object({
    limit: z.number().int().positive(),
    used: z.number().int().nonnegative(),
    ambiguous: z.number().int().nonnegative(),
  })
  .strict()
export type GlobalCapacity = z.infer<typeof GlobalCapacitySchema>

export const ProjectCatalogEntrySchema = z
  .object({
    project: ProjectRefSchema,
    name: z.string().min(1),
    archived: z.boolean(),
    availability: z.enum(["available", "unavailable"]),
    issue: ProjectIssueSchema.nullable(),
    inspection: ProjectInspectionSchema.nullable(),
    active: z.boolean(),
  })
  .strict()
export type ProjectCatalogEntry = z.infer<typeof ProjectCatalogEntrySchema>

export const ProjectCatalogSchema = z.array(ProjectCatalogEntrySchema)
