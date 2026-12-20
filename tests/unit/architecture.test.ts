import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const core = path.join(root, "src/core")

function specifiers(source: string): string[] {
  const found = new Set<string>()
  for (const pattern of [/\b(?:from|import)\s*["']([^"']+)["']/gu, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu]) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) found.add(match[1])
    }
  }
  return [...found]
}

function resolveRelative(from: string, specifier: string): string {
  const target = path.resolve(path.dirname(from), specifier)
  const candidates = [
    target.replace(/\.js$/u, ".ts"),
    target.replace(/\.js$/u, ".tsx"),
    target,
  ]
  const resolved = candidates.find((candidate) => existsSync(candidate))
  if (!resolved) throw new Error(`Could not resolve ${specifier} from ${path.relative(root, from)}`)
  return resolved
}

async function moduleClosure(entries: readonly string[]): Promise<{ files: string[]; external: string[] }> {
  const pending = entries.map((entry) => path.resolve(root, entry))
  const seen = new Set<string>()
  const external = new Set<string>()
  while (pending.length > 0) {
    const file = pending.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    const source = await readFile(file, "utf8")
    for (const specifier of specifiers(source)) {
      if (specifier.startsWith(".")) pending.push(resolveRelative(file, specifier))
      else external.add(specifier)
    }
  }
  return {
    files: [...seen].map((file) => path.relative(root, file)).sort(),
    external: [...external].sort(),
  }
}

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
    expect(scheduler.split("\n").length).toBeLessThanOrEqual(675)
  })

  it("keeps the FlowGraph shared adapter optional and pinned for verification", async () => {
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    expect(pkg.dependencies?.["@alvarolorentedev/opencode-flowgraph"]).toBeUndefined()
    expect(pkg.devDependencies?.["@alvarolorentedev/opencode-flowgraph"]).toBe("3.6.0")
    expect(pkg.peerDependencies?.["@alvarolorentedev/opencode-flowgraph"]).toBe(">=3.6.0 <4")
    expect(pkg.peerDependenciesMeta?.["@alvarolorentedev/opencode-flowgraph"]?.optional).toBe(true)
  })

  it("keeps the portable runtime and workspace exports independent of OpenCode-only UI and SDK modules", async () => {
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
      exports: Record<string, string>
    }
    expect(pkg.exports["./runtime"]).toBe("./src/runtime/index.ts")
    expect(pkg.exports["./workspaces"]).toBe("./src/workspaces/index.ts")

    const entries = [pkg.exports["./runtime"]!, pkg.exports["./workspaces"]!]
    const closure = await moduleClosure(entries)
    expect(closure.files.length).toBeGreaterThan(2)
    expect(closure.external.filter((specifier) => specifier.startsWith("@opencode/"))).toEqual([])
    for (const file of closure.files) {
      expect(file, `${file} is in the portable closure`).not.toMatch(
        /^(?:src\/(?:tui(?:\.|\/)|gui(?:\.|\/)|client\/|opencode\/|codex\/|rpc\.ts$|index\.ts$)|gui\/)/u,
      )
    }

    const runtime = await import("../../src/runtime/index.js")
    const workspaces = await import("../../src/workspaces/index.js")
    expect(typeof runtime.TaskfeedService).toBe("function")
    expect(runtime.unavailableWorkflow.executor.mode).toBe("workflow")
    expect(typeof workspaces.GitWorktreeApi).toBe("function")
    expect(typeof workspaces.createWorkspaceLifecycle).toBe("function")
  })

})
