import { describe, expect, it } from "vitest"
import type { CloseableHarnessAdapter, HarnessExecutionSnapshot } from "../../src/executors/native/harness.js"
import { wrapCodexWorkflowHarness, type CodexWorkflowInvocation } from "../../src/codex/workflow-harness.js"

class FakeBase implements CloseableHarnessAdapter {
  readonly calls: string[] = []
  closed = false
  snapshot: HarnessExecutionSnapshot = { sessionRef: "thr_1", state: "succeeded", summary: "done" }
  readonly capabilities = {
    id: "codex-app-server",
    displayName: "Codex App Server",
    version: "3.1.0",
    agents: { discovery: "configured" as const },
    sessions: { runScope: false, adoptLegacyRuns: false },
    results: { mechanism: "none" as const, corrections: false },
    permissions: { survivesRestart: false, approval: "none" as const },
    security: { nativePermissions: true, protectedPaths: "best_effort" as const, backgroundWork: "unobservable" as const },
    usage: { tokens: false, cost: false },
    audit: true,
  }

  async recoverSession(input: { ref: string }) { this.calls.push(`recover:${input.ref}`); return "created" as const }
  async listAgents() { this.calls.push("listAgents"); return [{ id: "worker" }] }
  async resolveAgent(agentRef: string) { this.calls.push(`resolve:${agentRef}`); return { id: agentRef } }
  async createSession(input: { agentRef: string }) { this.calls.push(`create:${input.agentRef}`); return { ref: "thr_1" } }
  async submit(input: { submission: string }) { this.calls.push(`submit:${input.submission}`) }
  async inspect(session: string) { this.calls.push(`inspect:${session}`); return { ...this.snapshot, sessionRef: session } }
  async pendingPermissions() { this.calls.push("permissions"); return { state: "none" as const } }
  async cancel() { this.calls.push("cancel"); return true }
  async submissionState(_session: string, submission: string) { this.calls.push(`state:${submission}`); return "admitted" as const }
  observeSessionChanges(listener: (session: string) => void) {
    this.calls.push("observe")
    listener("thr_1")
    return () => { this.calls.push("unobserve") }
  }
  async close() { this.closed = true; this.calls.push("close") }
}

function fixture(invocation?: CodexWorkflowInvocation) {
  const base = new FakeBase()
  const intakeCalls: any[] = []
  let failIntake = false
  const context = {
    intake: {
      async submit(input: unknown) {
        if (failIntake) throw new Error("report rejected")
        intakeCalls.push(input)
        return { ok: true }
      },
    },
    invocations: {
      get: (_session: string) => invocation,
    },
  }
  const wrapper = wrapCodexWorkflowHarness(base, context)
  return { base, wrapper, intakeCalls, setFailIntake: (value: boolean) => { failIntake = value } }
}

const invocation: CodexWorkflowInvocation = {
  runID: "run_1", stepID: "step_1", attempt: 1, allowedOutcomes: ["complete", "blocked"],
}

const result = { outcome: "complete", summary: "Implemented the task." }

describe("Codex workflow harness wrapper", () => {
  it("advertises structured output, supplies a JSON completion instruction, and delegates native operations", async () => {
    const { base, wrapper } = fixture(invocation)
    expect(wrapper.capabilities.id).toBe("codex-app-server")
    expect(wrapper.capabilities.results).toEqual({ mechanism: "structured_output", corrections: true })
    const instruction = wrapper.completionInstruction({ nodeID: "implement", allowedOutcomes: ["complete", "blocked"] })
    expect(instruction).toContain("Return only a JSON object")
    expect(instruction).toContain("complete, blocked")
    expect(instruction).toContain('"outcome"')
    expect(instruction).toContain("Do not choose a next node")

    expect(await wrapper.recoverSession({ ref: "thr_1", metadata: {} })).toBe("created")
    expect(await wrapper.listAgents()).toEqual([{ id: "worker" }])
    expect(await wrapper.resolveAgent("worker")).toEqual({ id: "worker" })
    expect(await wrapper.createSession({ agentRef: "worker", metadata: {} })).toEqual({ ref: "thr_1" })
    await wrapper.submit({ session: "thr_1", submission: "sub_1", text: "prompt" })
    expect(await wrapper.pendingPermissions("thr_1")).toEqual({ state: "none" })
    expect(await wrapper.cancel("thr_1")).toBe(true)
    expect(await wrapper.submissionState("thr_1", "sub_1")).toBe("admitted")
    const listener = () => undefined
    const stop = wrapper.observeSessionChanges!(listener)
    stop()
    await wrapper.close!()
    expect(base.closed).toBe(true)
    expect(base.calls).toEqual([
      "recover:thr_1", "listAgents", "resolve:worker", "create:worker", "submit:sub_1",
      "permissions", "cancel", "state:sub_1", "observe", "unobserve", "close",
    ])
  })

  it("submits a valid structured result once with a deterministic bounded report reference", async () => {
    const { base, wrapper, intakeCalls } = fixture(invocation)
    base.snapshot = { sessionRef: "thr_1", state: "succeeded", summary: JSON.stringify(result) }
    const first = await wrapper.inspect("thr_1")
    expect(first.state).toBe("succeeded")
    await wrapper.inspect("thr_1")
    expect(intakeCalls).toHaveLength(1)
    expect(intakeCalls[0]).toMatchObject({
      session: "thr_1",
      result: { outcome: "complete", summary: "Implemented the task.", feedback: "", evidence: [] },
    })
    expect(intakeCalls[0].toolCallRef.length).toBeLessThanOrEqual(128)
    expect(intakeCalls[0].toolCallRef).toMatch(/^taskfeed:codex:/u)

    const second = fixture(invocation)
    second.base.snapshot = { ...base.snapshot }
    await second.wrapper.inspect("thr_1")
    expect(second.intakeCalls[0].toolCallRef).toBe(intakeCalls[0].toolCallRef)
  })

  it("leaves invalid JSON, schema and outcomes without a report so FlowGraph can request a correction", async () => {
    for (const summary of ["not-json", JSON.stringify({ outcome: "complete" }), JSON.stringify({ outcome: "undeclared", summary: "x" })]) {
      const { base, wrapper, intakeCalls } = fixture(invocation)
      base.snapshot = { sessionRef: "thr_1", state: "succeeded", summary }
      const snapshot = await wrapper.inspect("thr_1")
      expect(snapshot.state).toBe("succeeded")
      expect(intakeCalls).toHaveLength(0)
    }
  })

  it("waits for FlowGraph recovery when a completed result has no registered invocation, and retries after intake failure", async () => {
    const missing = fixture(undefined)
    missing.base.snapshot = { sessionRef: "thr_1", state: "succeeded", summary: JSON.stringify(result) }
    const waiting = await missing.wrapper.inspect("thr_1")
    expect(waiting).toMatchObject({ state: "unknown", error: { message: expect.stringContaining("FlowGraph recovery") } })
    expect(missing.intakeCalls).toHaveLength(0)

    const failing = fixture(invocation)
    failing.base.snapshot = { sessionRef: "thr_1", state: "succeeded", summary: JSON.stringify(result) }
    failing.setFailIntake(true)
    const failed = await failing.wrapper.inspect("thr_1")
    expect(failed).toMatchObject({ state: "unknown", error: { message: expect.stringContaining("could not be recorded") } })
    failing.setFailIntake(false)
    expect((await failing.wrapper.inspect("thr_1")).state).toBe("succeeded")
    expect(failing.intakeCalls).toHaveLength(1)
  })

  it("passes through running, failed and interrupted snapshots without parsing them", async () => {
    for (const state of ["running", "failed", "interrupted", "cancelled"] as const) {
      const { base, wrapper, intakeCalls } = fixture(invocation)
      base.snapshot = { sessionRef: "thr_1", state, summary: JSON.stringify(result) }
      expect((await wrapper.inspect("thr_1")).state).toBe(state)
      expect(intakeCalls).toHaveLength(0)
    }
  })
})
