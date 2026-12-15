import { NodeResultJsonSchema, NodeResultSchema } from "@alvarolorentedev/opencode-flowgraph/core"
import {
  isNativeHarnessAdapter,
  type CloseableHarnessAdapter,
  type HarnessExecutionSnapshot,
  type NativeHarnessAdapter,
} from "../executors/native/harness.js"
import type { PortableFlowgraphHarness, PortableFlowgraphHarnessContext } from "../executors/flowgraph/portable.js"
import { stableHash } from "../util/ids.js"
import { loadCodexHarnessAdapter, type LoadCodexHarnessOptions } from "./harness.js"

export interface CodexWorkflowInvocation {
  readonly runID: string
  readonly stepID: string
  readonly attempt: number
  readonly allowedOutcomes?: readonly string[]
}

export type CodexWorkflowContext = Pick<PortableFlowgraphHarnessContext, "intake"> & {
  readonly invocations: { get(session: string): unknown }
}

export type CodexWorkflowHarness = Omit<CloseableHarnessAdapter, "capabilities"> & {
  readonly capabilities: PortableFlowgraphHarness["capabilities"]
  completionInstruction(input: { nodeID: string; allowedOutcomes: string[] }): string
}

function invocationFor(context: CodexWorkflowContext, session: string): CodexWorkflowInvocation | undefined {
  const raw = context.invocations.get(session) as Partial<CodexWorkflowInvocation> | undefined
  if (!raw || typeof raw.runID !== "string" || typeof raw.stepID !== "string" || typeof raw.attempt !== "number") {
    return undefined
  }
  return raw as CodexWorkflowInvocation
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const COMPLETION = (outcomes: readonly string[]) =>
  `Return only a JSON object matching this JSON Schema, with no markdown fences or prose: ${JSON.stringify(NodeResultJsonSchema)}. Use one declared outcome: ${outcomes.join(", ")}. Do not choose a next node.`

/**
 * Workflow-capable wrapper over the shared direct Codex adapter. It adds the
 * structured result transport FlowGraph expects while delegating every native
 * session, permission, cancellation, recovery and close operation.
 */
export function wrapCodexWorkflowHarness(
  base: CloseableHarnessAdapter,
  context: CodexWorkflowContext,
): CodexWorkflowHarness {
  const submitted = new Set<string>()
  const inFlight = new Map<string, Promise<void>>()
  const baseCapabilities = base.capabilities
  const patchable = base as unknown as {
    turnStartOptions?: (input: { correction: boolean }) => Record<string, unknown>
  }
  if (typeof patchable.turnStartOptions === "function") {
    const original = patchable.turnStartOptions.bind(base)
    patchable.turnStartOptions = (input) => ({
      ...original(input),
      outputSchema: NodeResultJsonSchema,
      approvalPolicy: input.correction ? "never" : "on-request",
      permissions: input.correction ? "flowgraph_correction" : "flowgraph_worker",
    })
  }

  const reportRef = (invocation: CodexWorkflowInvocation, session: string) =>
    `taskfeed:codex:${stableHash(`${invocation.runID}\u0000${invocation.stepID}\u0000${session}\u0000${invocation.attempt}`, 64)}`

  const accept = async (session: string, snapshot: HarnessExecutionSnapshot): Promise<HarnessExecutionSnapshot> => {
    if (snapshot.state !== "succeeded") return snapshot
    let candidate: unknown
    try {
      candidate = JSON.parse((snapshot.summary ?? "").trim())
    } catch {
      // The runner sees a terminal turn without a canonical report and asks
      // the same native session for a corrected result.
      return snapshot
    }
    const parsed = NodeResultSchema.safeParse(candidate)
    if (!parsed.success) return snapshot
    const invocation = invocationFor(context, session)
    if (!invocation) {
      return {
        ...snapshot,
        state: "unknown",
        error: { message: "completed native work is waiting for FlowGraph recovery", type: "codex_app_server" },
      }
    }
    if (invocation.allowedOutcomes && invocation.allowedOutcomes.length > 0 &&
        !invocation.allowedOutcomes.includes(parsed.data.outcome)) {
      return snapshot
    }
    const key = `${invocation.runID}\u0000${invocation.stepID}\u0000${session}\u0000${invocation.attempt}`
    if (submitted.has(key)) return snapshot
    let pending = inFlight.get(key)
    if (!pending) {
      pending = (async () => {
        await context.intake.submit({
          session,
          messageRef: `taskfeed:codex:message:${stableHash(key, 64)}`,
          toolCallRef: reportRef(invocation, session),
          result: parsed.data,
        })
        submitted.add(key)
      })()
      inFlight.set(key, pending)
    }
    try {
      await pending
      return snapshot
    } catch (error) {
      inFlight.delete(key)
      return {
        ...snapshot,
        state: "unknown",
        error: { message: `Codex structured result could not be recorded: ${errorText(error)}`, type: "codex_app_server" },
      }
    } finally {
      inFlight.delete(key)
    }
  }

  const wrapper = {
    capabilities: {
      ...baseCapabilities,
      results: { mechanism: "structured_output", corrections: true },
    },
    ...(base.reserveSessionRef ? { reserveSessionRef: () => base.reserveSessionRef!() } : {}),
    recoverSession: (input: Parameters<NativeHarnessAdapter["recoverSession"]>[0]) => base.recoverSession(input),
    listAgents: () => base.listAgents(),
    resolveAgent: (agentRef: string) => base.resolveAgent(agentRef),
    createSession: (input: Parameters<NativeHarnessAdapter["createSession"]>[0]) => base.createSession(input),
    submit: (input: Parameters<NativeHarnessAdapter["submit"]>[0]) => base.submit(input),
    inspect: async (session: string) => await accept(session, await base.inspect(session)),
    pendingPermissions: (session: string) => base.pendingPermissions(session),
    cancel: (session: string) => base.cancel(session),
    submissionState: (session: string, submission: string) => base.submissionState(session, submission),
    completionInstruction: (input: { nodeID: string; allowedOutcomes: string[] }) => COMPLETION(input.allowedOutcomes),
    ...(base.observeSessionChanges
      ? { observeSessionChanges: (listener: (session: string) => void) => base.observeSessionChanges!(listener) }
      : {}),
    ...(base.close ? { close: () => base.close!() } : {}),
  } as unknown as CodexWorkflowHarness
  if (!isNativeHarnessAdapter(wrapper)) throw new Error("Codex workflow harness is incompatible")
  return wrapper
}

export interface CreateCodexWorkflowHarnessOptions extends LoadCodexHarnessOptions {
  readonly context: CodexWorkflowContext
}

export async function createCodexWorkflowHarness(
  options: CreateCodexWorkflowHarnessOptions,
): Promise<CodexWorkflowHarness> {
  const base = await loadCodexHarnessAdapter(options)
  return wrapCodexWorkflowHarness(base, options.context)
}
