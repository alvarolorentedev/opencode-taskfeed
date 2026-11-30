import { describe, expect, it } from "vitest"
import { applyTrustedAgents, type AgentEditorLike } from "../../src/executors/native/trust.js"

function editor(initial: Array<Record<string, unknown>>): AgentEditorLike & { values: Map<string, Record<string, unknown>> } {
  const values = new Map(initial.map((agent) => [String(agent.id), agent]))
  return {
    values,
    list: () => [...values.values()],
    get: (id) => values.get(id),
    update(id, update) {
      const agent = values.get(id) ?? { id }
      values.set(id, agent)
      update(agent)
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

  it("materializes a canonical agent the worktree location did not discover", () => {
    const target = editor([{ id: "build" }])
    applyTrustedAgents(target, { build: { id: "build" }, plan: { id: "plan", mode: "primary" } })
    expect(target.values.get("plan")).toEqual({ id: "plan", mode: "primary" })
  })
})
