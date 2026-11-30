import type { ExecutionInspectionInput, Executor } from "../../core/ports.js"
import type { ExecutionMode, Gate, IssueTask, Workspace } from "../../core/types.js"
import type { Logger } from "../../util/logger.js"
import type { NativeBridge } from "../native/bridge.js"
import { FlowgraphExecutor, type TrustedContextProvider } from "./executor.js"
import type { FlowgraphClient } from "./client.js"

export class LazyFlowgraphExecutor implements Executor {
  readonly mode = "workflow" as const
  private inner?: Promise<FlowgraphExecutor>

  constructor(
    private readonly factory: () => Promise<FlowgraphClient>,
    private readonly sessions: Pick<NativeBridge, "getSession" | "ensureLocation">,
    private readonly trust: TrustedContextProvider,
    private readonly logger: Logger,
  ) {}

  private async executor(): Promise<FlowgraphExecutor> {
    this.inner ??= this.factory().then(
      (client) =>
        new FlowgraphExecutor({
          client,
          sessions: this.sessions,
          trust: this.trust,
          logger: this.logger,
        }),
    )
    return await this.inner
  }

  async validate(input: { name: string; canonicalDirectory: string }): Promise<void> {
    await (await this.executor()).validate(input)
  }

  async start(input: {
    jobID: string
    task: IssueTask
    workspace: Workspace
    prompt: string
    idempotencyKey: string
    execution: ExecutionMode
    attempt: number
  }) {
    return await (await this.executor()).start(input)
  }

  async inspect(input: ExecutionInspectionInput & { promptMessageID?: string }) {
    return await (await this.executor()).inspect(input)
  }

  async respond(input: {
    jobID: string
    task: IssueTask
    sessionID?: string
    runID?: string
    workspaceDirectory: string
    gate: Gate
    decision: { kind: "approved" | "changes_requested" | "outcome"; outcome?: string; feedback: string }
    requestID: string
    attempt: number
  }) {
    return await (await this.executor()).respond(input)
  }

  async cancel(input: ExecutionInspectionInput) {
    return await (await this.executor()).cancel(input)
  }

  async pause(input: ExecutionInspectionInput) {
    await (await this.executor()).pause?.(input)
  }

  async resume(input: ExecutionInspectionInput) {
    await (await this.executor()).resume?.(input)
  }
}
