import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import {
  MaintenanceReportSchema,
  ResetReportSchema,
  TaskfeedOperationSchema,
  TaskfeedSnapshotSchema,
} from "./core/types.js"
import {
  ProjectInspectionSchema,
  ProjectOverviewSchema,
  ProjectRefSchema,
  GlobalCapacitySchema,
} from "./project-contract.js"

const Empty = z.object({}).strict()

const DeclaredError = z
  .object({
    message: z.string().optional(),
    code: z.string().optional(),
  })
  .strict()

export const TaskfeedRpc = Rpc.define({
  id: "taskfeed",
  methods: {
    inspectProject: {
      input: ProjectRefSchema,
      output: ProjectInspectionSchema,
      errors: { unavailable: DeclaredError },
    },
    getProjectOverview: {
      input: Empty,
      output: ProjectOverviewSchema,
      errors: { unavailable: DeclaredError },
    },
    getGlobalCapacity: {
      input: Empty,
      output: GlobalCapacitySchema,
      errors: { unavailable: DeclaredError },
    },
    getSnapshot: {
      input: Empty,
      output: TaskfeedSnapshotSchema,
      errors: { unavailable: DeclaredError, not_found: DeclaredError },
    },
    setAutomation: {
      input: z.object({ enabled: z.boolean() }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { unavailable: DeclaredError, invalid_input: DeclaredError },
    },
    setPaused: {
      input: z.object({ paused: z.boolean() }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { unavailable: DeclaredError },
    },
    refresh: {
      input: Empty,
      output: TaskfeedSnapshotSchema,
      errors: { unavailable: DeclaredError },
    },
    dispatch: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    cancel: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    retry: {
      input: z
        .object({
          jobID: z.string().min(1),
          authorizeExtraAttempt: z.boolean().optional(),
          refreshExecutionPolicy: z.boolean().optional(),
        })
        .strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    continueJob: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    adoptCandidate: {
      input: z.object({ jobID: z.string().min(1), expectedHeadSHA: z.string().regex(/^[0-9a-f]{40}$/u),
        candidateSHA: z.string().regex(/^[0-9a-f]{40}$/u) }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { unavailable: DeclaredError },
    },
    recover: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    recoverOrphan: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    deleteJob: {
      input: z.object({ jobID: z.string().min(1), authorizeAmbiguous: z.boolean().optional() }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    maintenance: {
      input: Empty,
      output: MaintenanceReportSchema,
      errors: { unavailable: DeclaredError },
    },
    maintenanceAction: {
      input: z
        .object({
          kind: z.enum(["capacity", "index", "control"]),
          id: z.string().min(1),
          authorizeAmbiguous: z.boolean().optional(),
        })
        .strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    reset: {
      input: z.object({ dryRun: z.boolean() }).strict(),
      output: ResetReportSchema,
      errors: { unavailable: DeclaredError },
    },
    reEnqueue: {
      input: z.object({ issueNumber: z.number().int().positive() }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    cleanupWorkspace: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    pauseWorkflow: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    resumeWorkflow: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedOperationSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
  },
  events: {
    changed: {
      schema: z.object({ at: z.number().int().nonnegative() }).strict(),
    },
  },
})

export type TaskfeedRpcDefinition = typeof TaskfeedRpc
