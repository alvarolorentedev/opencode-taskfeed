import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import {
  SANDBOX_LAUNCHER, SANDBOX_STATE, SANDBOX_STATE_META,
  codexProjectContextFromToolParams, resolveCodexContext,
} from "../../src/codex/context.js"
import { codexHost } from "../../src/codex/host.js"
import { codexHarnessPaths, loadCodexHarnessAdapter } from "../../src/codex/harness.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-codex-context-"))
  roots.push(root)
  const project = path.join(root, "project")
  const codexHome = path.join(root, "codex-home")
  const codex = path.join(root, "codex")
  await mkdir(project, { recursive: true })
  await mkdir(codexHome, { recursive: true })
  await writeFile(codex, "#!/bin/sh\nexit 0\n")
  await chmod(codex, 0o755)
  return { root, project, codexHome, codex }
}

function meta(projectPath: string, codexExecutable: string, key = SANDBOX_STATE) {
  return {
    _meta: {
      [key]: { sandboxCwd: projectPath },
      [SANDBOX_LAUNCHER]: { codexExecutable },
    },
  }
}

describe("Codex MCP project context", () => {
  it("reads the project and executable only from Codex sandbox metadata", async () => {
    const f = await fixture()
    expect(codexProjectContextFromToolParams(meta(f.project, f.codex))).toEqual({
      projectPath: f.project, codexExecutable: f.codex,
    })
    expect(codexProjectContextFromToolParams(meta(f.project, f.codex, SANDBOX_STATE_META))).toEqual({
      projectPath: f.project, codexExecutable: f.codex,
    })
    expect(codexProjectContextFromToolParams(meta(pathToFileURL(f.project).href, f.codex))).toEqual({
      projectPath: f.project, codexExecutable: f.codex,
    })
  })

  it("rejects missing, relative, argument, cwd and environment fallbacks", () => {
    expect(() => codexProjectContextFromToolParams({ cwd: "/tmp", projectPath: "/tmp" })).toThrow(/could not verify the open project/u)
    expect(() => codexProjectContextFromToolParams({ _meta: { [SANDBOX_STATE]: {} }, [SANDBOX_LAUNCHER]: { codexExecutable: "/bin/codex" } }))
      .toThrow(/open project path/u)
    expect(() => codexProjectContextFromToolParams({ _meta: { [SANDBOX_STATE]: { sandboxCwd: "relative/project" }, [SANDBOX_LAUNCHER]: { codexExecutable: "/bin/codex" } } }))
      .toThrow(/non-absolute open project path/u)
    expect(() => codexProjectContextFromToolParams({ _meta: { [SANDBOX_STATE]: { sandboxCwd: "/tmp/project" }, [SANDBOX_LAUNCHER]: { codexExecutable: "codex" } } }))
      .toThrow(/non-absolute Codex executable/u)
    expect(() => codexProjectContextFromToolParams({ _meta: { [SANDBOX_STATE]: { sandboxCwd: "/tmp/project" } } }))
      .toThrow(/Codex executable/u)
  })

  it("resolves real project, executable and signed-in Codex home and rejects unusable paths", async () => {
    const f = await fixture()
    const resolved = await resolveCodexContext(meta(f.project, f.codex), { CODEX_HOME: f.codexHome })
    expect(resolved).toEqual({
      project: await realpath(f.project),
      codex: await realpath(f.codex),
      codexHome: await realpath(f.codexHome),
    })

    const plain = await fixture()
    await writeFile(plain.codex, "#!/bin/sh\nexit 0\n")
    await chmod(plain.codex, 0o644)
    await expect(resolveCodexContext(meta(plain.project, plain.codex), { CODEX_HOME: plain.codexHome }))
      .rejects.toThrow(/not executable/u)

    await expect(resolveCodexContext(meta(path.join(f.root, "missing"), f.codex), { CODEX_HOME: f.codexHome }))
      .rejects.toThrow(/cannot find the open Codex project/u)
    await expect(resolveCodexContext(meta(f.project, path.join(f.root, "missing-codex")), { CODEX_HOME: f.codexHome }))
      .rejects.toThrow(/cannot find the Codex executable/u)
    await expect(resolveCodexContext(meta(f.project, f.codex), { CODEX_HOME: path.join(f.root, "missing-home") }))
      .rejects.toThrow(/cannot locate Codex's signed-in data folder/u)
  })
})

describe("Codex host identity and adapter boundary", () => {
  it("derives the codex harness from host registration without a configuration setting", () => {
    const host = codexHost({ directory: "/tmp/project", canonical: "/tmp/project" })
    expect(host.harness).toBe("codex")
    expect(host.location.project.canonical).toBe("/tmp/project")
  })

  it("keeps deterministic private Codex state outside the worktree", async () => {
    const f = await fixture()
    const codexHome = await realpath(f.codexHome)
    const workspace = path.join(f.root, "worktrees", "issue-1")
    const canonical = await realpath(f.project)
    const first = codexHarnessPaths({ codexHome, canonicalDirectory: canonical, workspace })
    const second = codexHarnessPaths({ codexHome, canonicalDirectory: canonical, workspace: path.join(f.root, "worktrees", "issue-2") })
    expect(first).toEqual(codexHarnessPaths({ codexHome, canonicalDirectory: canonical, workspace }))
    expect(first.sessionDirectory).not.toBe(second.sessionDirectory)
    expect(first.protectedStateDirectory).toBe(path.join(codexHome, "taskfeed"))
    expect(first.sessionDirectory.startsWith(first.protectedStateDirectory)).toBe(true)
    expect(first.protectedStateDirectory.startsWith(workspace)).toBe(false)
  })

  it("fails closed with explicit errors for a missing or incompatible shared adapter", async () => {
    const f = await fixture()
    const base = {
      workspace: f.project,
      canonicalDirectory: f.project,
      codex: f.codex,
      codexHome: f.codexHome,
      pluginID: "taskfeed@test",
    }
    await expect(loadCodexHarnessAdapter({
      ...base,
      importer: async () => { throw new Error("Cannot find package") },
    })).rejects.toThrow(/requires @alvarolorentedev\/opencode-flowgraph/u)

    await expect(loadCodexHarnessAdapter({
      ...base,
      importer: async () => ({ NATIVE_HARNESS_CONTRACT_VERSION: 2 }),
    })).rejects.toThrow(/contract version 1, received 2/u)

    await expect(loadCodexHarnessAdapter({
      ...base,
      importer: async (specifier) => specifier.endsWith("/harness")
        ? { NATIVE_HARNESS_CONTRACT_VERSION: 1 }
        : {},
    })).rejects.toThrow(/does not export the Codex native harness adapter/u)

    await expect(loadCodexHarnessAdapter({
      ...base,
      importer: async (specifier) => specifier.endsWith("/harness")
        ? { NATIVE_HARNESS_CONTRACT_VERSION: 1 }
        : { createCodexHarnessAdapter: async () => ({}) },
    })).rejects.toThrow(/incompatible Codex native harness adapter/u)
  })
})
