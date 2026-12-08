import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { OpenCodeNativeBridge } from "../../src/executors/native/bridge.js"
import { MemoryLogger } from "../helpers/memory.js"
import { stableHash } from "../../src/util/ids.js"
import { applyTrustedAgents, executionConfigDigests, hashExecutionConfig, policyDifferences, type AgentEditorLike } from "../../src/executors/native/trust.js"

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

describe("worktree activation policy", () => {
  it("normalizes JSONC formatting and defers Markdown agents to the pinned registry", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "taskfeed-policy-"))
    try {
      const file = path.join(directory, "opencode.jsonc")
      await writeFile(file, '{"permissions":[{"action":"edit","effect":"deny"}],"instructions":["https://example.test/guide"]}')
      const first = await executionConfigDigests(directory)
      expect(await hashExecutionConfig(directory, first.legacyConfigHash)).toBe(first.legacyConfigHash)
      await writeFile(file, '{"instructions": ["https://example.test/guide"], /* comment */ "permissions": [{"action":"edit","effect":"deny"},],}')
      await chmod(file, 0o600)
      const agents = path.join(directory, ".opencode", "agents")
      await mkdir(agents, { recursive: true })
      await writeFile(path.join(agents, "unrelated.md"), "---\ndescription: helper\n---\nhelper")
      expect(await hashExecutionConfig(directory)).toBe(first.configHash)
      await writeFile(file, '{"permissions":[{"action":"edit","effect":"allow"}],"instructions":["https://example.test/guide"]}')
      expect(await hashExecutionConfig(directory)).not.toBe(first.configHash)
      await symlink(file, path.join(agents, "linked.md"))
      await expect(hashExecutionConfig(directory)).rejects.toThrow(/symlinks/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("recognizes compatible versions of the official Flowgraph distribution without trusting replacement sources", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "taskfeed-runtime-policy-"))
    try {
      const target = "@alvarolorentedev/opencode-flowgraph"
      let source = { type: "package", target, version: "1.3.0", outdated: true }
      const bridge = new OpenCodeNativeBridge({
        agent: { list: async () => ({ data: [] }) },
        plugin: { list: async () => ({ data: [{ id: "flowgraph", source }] }) },
      } as never, new MemoryLogger())
      const original = await bridge.trustedContext(directory)
      const historical = {
        ...original,
        configHash: original.legacyConfigHash!,
        plugins: { flowgraph: stableHash(JSON.stringify({ source: { outdated: true, target, type: "package", version: "1.3.0" } }), 64) },
      }
      source = { ...source, outdated: false, version: "1.3.1" }
      const upgraded = await bridge.trustedContext(directory)
      expect(policyDifferences(original, upgraded).plugins).toEqual([])
      expect(policyDifferences(historical, upgraded).plugins).toEqual([])
      source = { ...source, target: "@other/flowgraph" }
      expect(policyDifferences(historical, await bridge.trustedContext(directory)).plugins).toEqual(["flowgraph"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("compares normalized provider metadata while preserving pinned agents and executable plugin identity", () => {
    const pinned = { configHash: "legacy", agents: { build: "agent" }, plugins: { example: "old-metadata" } }
    const active = {
      ...pinned, configHash: "new", legacyConfigHash: "legacy",
      plugins: { example: "resolved" }, pluginAliases: { example: ["old-metadata"] },
    }
    expect(policyDifferences(pinned, active)).toEqual({ config: false, agents: [], plugins: [] })
    expect(policyDifferences(pinned, {
      ...active, agents: { build: "changed" }, pluginAliases: {}, plugins: { example: "replacement" },
    })).toEqual({ config: false, agents: ["build"], plugins: ["example"] })
  })
})
