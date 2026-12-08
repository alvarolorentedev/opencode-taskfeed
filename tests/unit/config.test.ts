import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { CONFIG_RELATIVE_PATH, LEGACY_CONFIG_RELATIVE_PATH, loadConfig } from "../../src/config/load.js"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { parseGitHubRemote } from "../../src/config/repository.js"
import { ServerBackendsProvider } from "../../src/runtime/server-backends.js"
import { NodeCommandRunner } from "../../src/util/process.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"

const base = {
  version: 1,
  source: { type: "github", repository: "auto", labels: ["agent-ready"] },
  execution: { type: "agent", name: "build" },
  scheduler: { enabled: false, poll_interval_seconds: 60, concurrency: 1 },
  workspace: { isolation: "worktree" },
  limits: {},
  approvals: { provider: "github", authorized_users: ["alice"], enqueue_users: ["alice"] },
}
const loadable = { ...base, source: { ...base.source, repository: "owner/repo" } }

describe("configuration", () => {
  it("loads canonical configuration from the canonical checkout when a worktree has its own file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    const canonical = path.join(root, "canonical")
    const worktree = path.join(root, "worktree")
    try {
      await mkdir(canonical)
      await mkdir(worktree)
      await writeFile(path.join(canonical, CONFIG_RELATIVE_PATH), JSON.stringify(loadable))
      await writeFile(
        path.join(worktree, CONFIG_RELATIVE_PATH),
        JSON.stringify({ ...loadable, execution: { type: "agent", name: "worktree-policy" } }),
      )

      const state = await loadConfig({ canonicalDirectory: canonical, runner: new NodeCommandRunner() })
      expect(state.status).toBe("valid")
      if (state.status !== "valid") throw new Error("expected valid config")
      expect(state.path).toBe(path.join(canonical, CONFIG_RELATIVE_PATH))
      expect(state.config.execution.name).toBe("build")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("falls back to the legacy configuration only when the canonical file is absent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    try {
      await mkdir(path.join(root, ".taskfeed"))
      await writeFile(path.join(root, LEGACY_CONFIG_RELATIVE_PATH), JSON.stringify(loadable))

      const state = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(state.status).toBe("valid")
      if (state.status !== "valid") throw new Error("expected valid config")
      expect(state.path).toBe(path.join(root, LEGACY_CONFIG_RELATIVE_PATH))
      expect(state.migrationWarning).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("prefers canonical configuration and reports when the legacy file also exists", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    try {
      await mkdir(path.join(root, ".taskfeed"))
      await writeFile(path.join(root, CONFIG_RELATIVE_PATH), JSON.stringify(loadable))
      await writeFile(
        path.join(root, LEGACY_CONFIG_RELATIVE_PATH),
        JSON.stringify({ ...loadable, execution: { type: "agent", name: "legacy-policy" } }),
      )

      const state = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(state.status).toBe("valid")
      if (state.status !== "valid") throw new Error("expected valid config")
      expect(state.path).toBe(path.join(root, CONFIG_RELATIVE_PATH))
      expect(state.config.execution.name).toBe("build")
      expect(state.migrationWarning).toMatch(/both \.taskfeed\.yaml and \.taskfeed\/config\.yaml exist/i)
      expect(state.migrationWarning).toMatch(/remove the legacy file manually/i)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("logs the migration warning once while loading both configuration files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    try {
      await mkdir(path.join(root, ".taskfeed"))
      await writeFile(path.join(root, CONFIG_RELATIVE_PATH), JSON.stringify(loadable))
      await writeFile(path.join(root, LEGACY_CONFIG_RELATIVE_PATH), JSON.stringify(loadable))
      const logger = new MemoryLogger()
      const provider = new ServerBackendsProvider({
        ctx: { rpc: () => undefined, worktree: {} } as never,
        bridge: {} as never,
        runner: new NodeCommandRunner(),
        logger,
        projectID: "test-project",
        projectKey: "test-project",
        canonicalDirectory: root,
        kv: new MemoryKV(),
        capacity: {} as never,
      })

      await provider.get()
      await provider.get()

      const warnings = logger.entries.filter((entry) => entry.level === "warn")
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.message).toContain("using .taskfeed.yaml")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports the canonical path when configuration is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    try {
      const state = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(state).toEqual({ status: "missing", path: path.join(root, CONFIG_RELATIVE_PATH), canonicalDirectory: root })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not fall back when the canonical configuration is malformed or unsafe", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    const outside = path.join(root, "outside.yaml")
    try {
      await mkdir(path.join(root, ".taskfeed"))
      await writeFile(path.join(root, LEGACY_CONFIG_RELATIVE_PATH), JSON.stringify(loadable))
      await writeFile(path.join(root, CONFIG_RELATIVE_PATH), "not: [valid")
      const malformed = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(malformed.status).toBe("invalid")
      expect(malformed.path).toBe(path.join(root, CONFIG_RELATIVE_PATH))

      await rm(path.join(root, CONFIG_RELATIVE_PATH))
      await writeFile(outside, JSON.stringify(loadable))
      await symlink(outside, path.join(root, CONFIG_RELATIVE_PATH))
      const unsafe = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(unsafe.status).toBe("invalid")
      expect(unsafe.path).toBe(path.join(root, CONFIG_RELATIVE_PATH))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("applies safe defaults", () => {
    const parsed = TaskfeedConfigSchema.parse({
      version: 1,
      source: { type: "github", labels: ["agent-ready"] },
      execution: { type: "agent", name: "build" },
      approvals: { authorized_users: ["alice"], enqueue_users: ["alice"] },
    })
    expect(parsed.scheduler.enabled).toBe(false)
    expect(parsed.scheduler.concurrency).toBe(1)
    expect(parsed.publication.enabled).toBe(false)
    expect(parsed.limits.max_attempts).toBe(2)
    expect(parsed.limits.stall_seconds).toBe(3_600)
    expect(parsed.workspace.local_only).toBe(false)
  })

  it("bounds stall thresholds", () => {
    expect(() => TaskfeedConfigSchema.parse({ ...base, limits: { stall_seconds: 59 } })).toThrow()
    expect(() => TaskfeedConfigSchema.parse({ ...base, limits: { stall_seconds: 7 * 24 * 60 * 60 + 1 } })).toThrow()
    expect(TaskfeedConfigSchema.parse({ ...base, limits: { stall_seconds: 60 } }).limits.stall_seconds).toBe(60)
    expect(TaskfeedConfigSchema.parse({
      ...base,
      limits: { stall_seconds: 60, stall_seconds_by_stage: { implementation: 120, review_publication: 900 } },
    }).limits.stall_seconds_by_stage).toEqual({ implementation: 120, review_publication: 900 })
    expect(() => TaskfeedConfigSchema.parse({
      ...base,
      limits: { stall_seconds: 60, stall_seconds_by_stage: { review_publication: 59 } },
    })).toThrow()
    expect(() => TaskfeedConfigSchema.parse({
      ...base,
      limits: { stall_seconds: 60, stall_seconds_by_stage: { integration: 60 } },
    })).toThrow()
  })

  it("rejects unknown execution modes and keys", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        execution: { type: "deployment", name: "build" },
      }),
    ).toThrow()
    expect(() => TaskfeedConfigSchema.parse({ ...base, unexpected: true })).toThrow()
  })

  it("requires an enqueue authorization source", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        approvals: { authorized_users: [], enqueue_users: [] },
      }),
    ).toThrow(/enqueue user/)
  })

  it("requires an authorized approver for manual publication only", () => {
    const config = { ...base, approvals: { authorized_users: [], enqueue_users: ["alice"] } }
    expect(TaskfeedConfigSchema.safeParse(config).success).toBe(true)
    expect(TaskfeedConfigSchema.safeParse({ ...config, publication: { enabled: true } }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({ ...config, publication: { enabled: true },
      delivery: { mode: "autonomous", reviewer: "review" } }).success).toBe(true)
    expect(TaskfeedConfigSchema.safeParse({ ...config, publication: { enabled: true },
      delivery: { mode: "autonomous", reviewer: "build" } }).success).toBe(false)
  })

  it("parses an explicit local-only workspace only without publication", () => {
    const local = TaskfeedConfigSchema.parse({
      ...base,
      workspace: { isolation: "worktree", local_only: true },
    })
    expect(local.workspace.local_only).toBe(true)

    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        workspace: { isolation: "worktree", local_only: true },
        publication: { enabled: true },
      }),
    ).toThrow(/local_only/)
  })

  it("rejects trigger/status label collisions", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        source: {
          type: "github",
          repository: "auto",
          labels: ["agent-ready"],
          status_labels: { running: "agent-ready", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
        },
      }),
    ).toThrow(/trigger/)
  })

  it("defaults draft pull requests off while preserving an explicit choice", () => {
    expect(TaskfeedConfigSchema.parse(base).publication.draft_pull_request).toBe(false)
    expect(
      TaskfeedConfigSchema.parse({ ...base, publication: { enabled: true } }).publication.draft_pull_request,
    ).toBe(false)
    expect(
      TaskfeedConfigSchema.parse({ ...base, publication: { enabled: true, draft_pull_request: true } }).publication.draft_pull_request,
    ).toBe(true)
    expect(
      TaskfeedConfigSchema.parse({ ...base, publication: { enabled: true, draft_pull_request: false } }).publication.draft_pull_request,
    ).toBe(false)
    const parsed = TaskfeedConfigSchema.parse(base)
    expect(parsed.publication.protected_paths).toEqual([])
    expect(parsed.publication.generated_artifacts).toEqual([])
    expect(parsed.publication.max_file_bytes).toBeUndefined()
  })

  it("parses only credential-free GitHub remotes", () => {
    expect(parseGitHubRemote("git@github.com:owner/repo.git")).toBe("owner/repo")
    expect(parseGitHubRemote("https://github.com/owner/repo.git")).toBe("owner/repo")
    expect(parseGitHubRemote("https://token:secret@github.com/owner/repo.git")).toBe("owner/repo")
    expect(parseGitHubRemote("https://gitlab.com/owner/repo.git")).toBeUndefined()
    expect(parseGitHubRemote("git@github.com:owner/repo/extra")).toBeUndefined()
  })
})
