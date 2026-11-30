import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { TaskfeedSnapshotSchema } from "./core/types.js"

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
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    cancel: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    retry: {
      input: z
        .object({ jobID: z.string().min(1), authorizeExtraAttempt: z.boolean().optional() })
        .strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    recover: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    recoverOrphan: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    cleanupWorkspace: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    pauseWorkflow: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedSnapshotSchema,
      errors: { not_found: DeclaredError, unavailable: DeclaredError },
    },
    resumeWorkflow: {
      input: z.object({ jobID: z.string().min(1) }).strict(),
      output: TaskfeedSnapshotSchema,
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
