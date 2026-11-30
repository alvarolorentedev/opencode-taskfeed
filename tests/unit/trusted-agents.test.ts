import { describe, expect, it } from "vitest"
import { applyTrustedAgents, type AgentEditorLike } from "../../src/executors/native/trust.js"

function editor(initial: Array<Record<string, unknown>>): AgentEditorLike & { values: Map<string, Record<string, unknown>> } {
  const values = new Map(initial.map((agent) => [String(agent.id), agent]))
  return {
    values,
    list: () => [...values.values()],
    get: (id) => values.get(id),
    update(id, update) {
      const agent = values.get(id)
      if (agent) update(agent)
    },
    remove(id) {
      values.delete(id)
    },
  }
}

describe("trusted worktree agents", () => {
  it("replaces an untrusted definition and removes extra agents", () => {
    const target = editor([
      { id: "build", system: "untrusted", model: { id: "bad" }, extra: true },
      { id: "mallory", system: "evil" },
    ])
    applyTrustedAgents(target, {
      build: { id: "build", system: "canonical", model: { id: "safe" } },
    })
    expect(target.values.get("build")).toEqual({ id: "build", system: "canonical", model: { id: "safe" } })
    expect(target.values.has("mallory")).toBe(false)
  })

  it("leaves a missing canonical agent missing instead of inventing it", () => {
    const target = editor([{ id: "build" }])
    applyTrustedAgents(target, { build: { id: "build" }, plan: { id: "plan" } })
    expect(target.values.has("plan")).toBe(false)
  })
})
