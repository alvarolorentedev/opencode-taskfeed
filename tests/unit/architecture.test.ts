import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const core = path.join(root, "src/core")

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const result: string[] = []
  for (const entry of entries) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) result.push(...(await files(target)))
    else if (entry.name.endsWith(".ts")) result.push(target)
  }
  return result
}

describe("architecture boundaries", () => {
  it("keeps core independent of harness, source, workspace and TUI adapters", async () => {
    const forbidden = [
      /from\s+["']node:/u,
      /from\s+["']@opencode\//u,
      /from\s+["']\.\.\/sources\//u,
      /from\s+["']\.\.\/executors\//u,
      /from\s+["']\.\.\/workspaces\//u,
      /from\s+["']\.\.\/runtime\//u,
      /from\s+["']\.\.\/(?:tui|gui|ui|client|storage)/u,
      /from\s+["']\.\.\/index/u,
      /from\s+["']child_process["']/u,
      /from\s+["']node:child_process["']/u,
    ]
    for (const file of await files(core)) {
      const source = await readFile(file, "utf8")
      for (const pattern of forbidden) {
        expect(pattern.test(source), `${path.relative(root, file)} violates core boundary with ${pattern}`).toBe(false)
      }
    }
  })

  it("keeps the production scheduler free of provider and presentation names", async () => {
    const scheduler = await readFile(path.join(core, "scheduler.ts"), "utf8")
    expect(scheduler).not.toMatch(/github|flowgraph|opencode|kanban|dashboard/iu)
    expect(scheduler.split("\n").length).toBeLessThanOrEqual(560)
  })

})
