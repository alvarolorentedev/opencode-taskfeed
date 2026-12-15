import type { Job } from "../core/job.js"
import {
  PreAdmissionError,
  type ExecutionHandle,
  type ExecutionInspectionInput,
  type ExecutionRecovery,
  type Executor,
  type OrphanAssessment,
} from "../core/ports.js"
import type { ExecutionObservation } from "../core/types.js"
import type { NativeBridge } from "../executors/native/bridge.js"
import type { NativeHarnessAdapter } from "../executors/native/harness.js"
import type { ProjectDatabase } from "../storage/database.js"
import type { Logger } from "../util/logger.js"

export interface WorkflowProvider {
  readonly executor: Executor
  run<T>(job: Job, action: () => Promise<T>): Promise<T>
  start?(): void | Promise<void>
  stop?(): void | Promise<void>
}

export interface WorkflowProviderInput {
  readonly canonicalDirectory: string
  readonly directory: string
  readonly database: ProjectDatabase
  readonly sessions?: NativeBridge
  readonly adapter?: NativeHarnessAdapter
  readonly logger: Logger
}

export type WorkflowProviderFactory = (input: WorkflowProviderInput) => WorkflowProvider

export class UnavailableWorkflowExecutor implements Executor {
  readonly mode = "workflow" as const

  async start(): Promise<ExecutionHandle> {
    throw new PreAdmissionError("Workflow execution is unavailable in this host")
  }

  async preflight(): Promise<{ ok: false; message: string }> {
    return { ok: false, message: "Workflow execution is unavailable in this host" }
  }

  async inspect(input: ExecutionInspectionInput): Promise<ExecutionObservation> {
    return {
      state: "blocked",
      ...(input.runID ? { runID: input.runID } : {}),
      error: { code: "workflow_unavailable", message: "Workflow execution is unavailable in this host" },
    }
  }

  async cancel(): Promise<{ confirmed: boolean }> {
    return { confirmed: false }
  }

  async recover(): Promise<ExecutionRecovery> {
    return { kind: "unknown", message: "Workflow execution is unavailable in this host" }
  }

  async assessOrphan(): Promise<OrphanAssessment> {
    return { kind: "refused_unavailable", message: "Workflow execution is unavailable in this host" }
  }
}

export const unavailableWorkflow: WorkflowProvider = {
  executor: new UnavailableWorkflowExecutor(),
  run: async (_job, action) => await action(),
}
