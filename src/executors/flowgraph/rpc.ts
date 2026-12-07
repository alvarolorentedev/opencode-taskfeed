import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import { ReviewArtifactSchema } from "../../core/types.js"

const Empty = z.object({}).strict()

const Workflow = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    valid: z.boolean(),
    hash: z.string().optional(),
    errors: z.array(z.object({ path: z.string(), message: z.string() })).default([]),
    warnings: z.array(z.string()).default([]),
  })
  .passthrough()

const RunSummary = z
  .object({
    runID: z.string().min(1).max(64),
    requestID: z.string().min(1).max(128).optional(),
    project: z.object({ directory: z.string(), canonical: z.string() }).passthrough().optional(),
    workflowID: z.string(),
    status: z.string(),
    revision: z.number(),
    runSessionID: z.string().nullable().optional(),
    currentNode: z.string().nullable().optional(),
    pause: z.object({
      reason: z.enum(["user", "route", "no_progress"]),
      requestedAt: z.number().int().nonnegative(),
    }).nullable().optional(),
    blocker: z.any().nullable().optional(),
    failure: z.any().nullable().optional(),
    usage: z.any().optional(),
  })
  .passthrough()

const Step = z
  .object({
    stepID: z.string(),
    sessionID: z.string(),
    nodeID: z.string().optional(),
    status: z.string().optional(),
    outcome: z.string().optional(),
  })
  .passthrough()

const Blocker = z
  .object({
    type: z.string(),
    message: z.string(),
    nodeID: z.string().optional(),
    outcomes: z.array(z.string()).optional(),
    artifact: ReviewArtifactSchema.optional(),
    review: z.object({
      gateID: z.string().min(1).max(64),
      type: z.enum(["content", "commit"]),
      content: z.string().optional(),
    }).strict().optional(),
  })
  .passthrough()

const RunDetail = z
  .object({
    run: RunSummary.extend({
      steps: z.array(Step).default([]),
    }).passthrough(),
    currentStep: z.any().nullable().optional(),
    currentSteps: z.array(Step).optional(),
    blockers: z.array(Blocker).optional(),
    pendingPermissions: z.array(z.any()).optional(),
    resumable: z.boolean().optional(),
    executionElapsedMs: z.number().int().nonnegative().optional(),
    executionBudgetMs: z.number().int().nonnegative().optional(),
    recoveryRequiresConfirmation: z.literal(true).optional(),
    readOnly: z.literal(true).optional(),
  })
  .passthrough()

const Control = z
  .object({
    runID: z.string(),
    requestID: z.string(),
    expectedRevision: z.number(),
  })
  .strict()

export const FlowgraphRpc = Rpc.define({
  id: "flowgraph",
  methods: {
    capabilities: {
      input: Empty.optional(),
      output: z
        .object({
          plugin: z.object({ name: z.string(), version: z.string() }).passthrough(),
          rpc: z.object({ id: z.literal("flowgraph"), version: z.literal(1) }).passthrough(),
        })
        .passthrough(),
    },
    listWorkflows: {
      input: Empty.optional(),
      output: z.object({ workflows: z.array(Workflow), directory: z.string() }).passthrough(),
    },
    startRun: {
      input: z.object({ workflowID: z.string(), objective: z.string(), requestID: z.string() }).strict(),
      output: z.object({ runID: z.string(), status: z.string(), revision: z.number() }).passthrough(),
    },
    listRuns: {
      input: z.object({ limit: z.number().int().min(1).max(200) }).strict(),
      output: z.object({ runs: z.array(RunSummary.extend({ objective: z.string() })) }).strict(),
    },
    getRun: {
      input: z.object({ runID: z.string() }).strict(),
      output: RunDetail,
    },
    getRunStep: {
      input: z.object({ runID: z.string(), stepID: z.string() }).strict(),
      output: z
        .object({
          stepID: z.string(),
          nodeID: z.string().optional(),
          result: z
            .object({
              outcome: z.string().optional(),
              summary: z.string().optional(),
              feedback: z.string().optional(),
              evidence: z.array(z.object({ kind: z.string(), value: z.string() })).optional(),
            })
            .passthrough()
            .optional(),
        })
        .passthrough(),
    },
    respondRun: {
      input: Control.extend({
        gateID: z.string().min(1).max(64).optional(),
        nodeID: z.string().optional(),
        outcome: z.string(),
        summary: z.string().optional(),
        feedback: z.string().optional(),
      }).strict(),
      output: z.object({ run: RunSummary }).passthrough(),
    },
    pauseRun: {
      input: Control,
      output: z.object({ run: RunSummary }).passthrough(),
    },
    resumeRun: {
      input: Control.extend({ confirmRetry: z.boolean().optional() }).strict(),
      output: z.object({ run: RunSummary }).passthrough(),
    },
    cancelRun: {
      input: Control,
      output: z.object({ run: RunSummary }).passthrough(),
    },
  },
  events: {},
})

export type FlowgraphRpcDefinition = typeof FlowgraphRpc
export type FlowgraphRunDetail = z.infer<typeof RunDetail>
export type FlowgraphRun = z.infer<typeof RunSummary>
export type FlowgraphStep = z.infer<typeof Step>
