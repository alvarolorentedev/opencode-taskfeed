import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { CONFIG_RELATIVE_PATH, loadConfig } from "../../src/config/load.js"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { parseGitHubRemote } from "../../src/config/repository.js"
import { NodeCommandRunner } from "../../src/util/process.js"

const base = {
  version: 3,
  source: { repository: "auto", labels: ["agent-ready"] },
  execution: { type: "agent", name: "build" },
  approvals: { mode: "human", authorized_users: ["alice"], enqueue_users: ["alice"] },
}

const loadable = { ...base, source: { ...base.source, repository: "owner/repo" } }

describe("configuration", () => {
  it("loads the canonical v3 configuration from the canonical checkout", async () => {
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

  it("does not read the legacy .taskfeed/config.yaml path", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    try {
      await mkdir(path.join(root, ".taskfeed"))
      await writeFile(path.join(root, ".taskfeed", "config.yaml"), JSON.stringify(loadable))
      const state = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(state.status).toBe("missing")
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

  it("rejects malformed, unsafe and old configuration versions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-config-"))
    const outside = path.join(root, "outside.yaml")
    try {
      await writeFile(path.join(root, CONFIG_RELATIVE_PATH), "not: [valid")
      const malformed = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(malformed.status).toBe("invalid")

      await rm(path.join(root, CONFIG_RELATIVE_PATH))
      await writeFile(outside, JSON.stringify(loadable))
      await symlink(outside, path.join(root, CONFIG_RELATIVE_PATH))
      const unsafe = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(unsafe.status).toBe("invalid")

      await rm(path.join(root, CONFIG_RELATIVE_PATH))
      await writeFile(path.join(root, CONFIG_RELATIVE_PATH), JSON.stringify({ ...loadable, version: 1 }))
      const old = await loadConfig({ canonicalDirectory: root, runner: new NodeCommandRunner() })
      expect(old.status).toBe("invalid")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("applies safe defaults", () => {
    const parsed = TaskfeedConfigSchema.parse(base)
    expect(parsed.scheduler.enabled).toBe(false)
    expect(parsed.scheduler.concurrency).toBe(1)
    expect(parsed.publication.enabled).toBe(false)
    expect(parsed.limits.max_attempts).toBe(2)
    expect(parsed.workspace.local_only).toBe(false)
    expect(parsed.approvals.mode).toBe("human")
    expect(parsed.delivery.mode).toBe("manual")
  })

  it("rejects unknown execution modes and keys", () => {
    expect(() => TaskfeedConfigSchema.parse({ ...base, execution: { type: "deployment", name: "build" } })).toThrow()
    expect(() => TaskfeedConfigSchema.parse({ ...base, unexpected: true })).toThrow()
    expect(() => TaskfeedConfigSchema.parse({ ...base, delivery: { reviewer: "review" } })).toThrow()
  })

  it("requires an enqueue authorization source", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({ ...base, approvals: { mode: "human", authorized_users: [], enqueue_users: [] } }),
    ).toThrow(/enqueue user/)
  })

  it("requires an approver for human approval and an integration agent for autonomous approval", () => {
    const noApprover = { ...base, approvals: { mode: "human", authorized_users: [], enqueue_users: ["alice"] } }
    expect(TaskfeedConfigSchema.safeParse(noApprover).success).toBe(true)
    expect(TaskfeedConfigSchema.safeParse({ ...noApprover, publication: { enabled: true } }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({
      ...base,
      publication: { enabled: true },
      delivery: { mode: "autonomous", integration_agent: "integrator" },
    }).success).toBe(true)
    expect(TaskfeedConfigSchema.safeParse({
      ...base,
      approvals: { mode: "autonomous", authorized_users: [], enqueue_users: ["alice"] },
      publication: { enabled: true },
      delivery: { mode: "autonomous", integration_agent: "integrator" },
    }).success).toBe(true)
    expect(TaskfeedConfigSchema.safeParse({
      ...base,
      approvals: { mode: "autonomous", authorized_users: [], enqueue_users: ["alice"] },
      publication: { enabled: true },
      delivery: { mode: "manual" },
    }).success).toBe(false)
  })

  it("rejects the integration agent when it has no autonomous role or matches the execution agent", () => {
    expect(TaskfeedConfigSchema.safeParse({
      ...base,
      publication: { enabled: true },
      delivery: { mode: "manual", integration_agent: "integrator" },
    }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({
      ...base,
      publication: { enabled: true },
      delivery: { mode: "autonomous", integration_agent: "build" },
    }).success).toBe(false)
  })

  it("parses an explicit local-only workspace only without publication", () => {
    const local = TaskfeedConfigSchema.parse({ ...base, workspace: { local_only: true } })
    expect(local.workspace.local_only).toBe(true)
    expect(() => TaskfeedConfigSchema.parse({
      ...base,
      workspace: { local_only: true },
      publication: { enabled: true },
    })).toThrow(/local_only/)
  })

  it("rejects trigger/status label collisions", () => {
    expect(() => TaskfeedConfigSchema.parse({
      ...base,
      source: {
        repository: "auto",
        labels: ["agent-ready"],
        status_labels: { running: "agent-ready", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
      },
    })).toThrow(/trigger/)
  })

  it("accepts the deprecated draft field and defaults secret scanning on", () => {
    expect(TaskfeedConfigSchema.parse(base).publication.draft_pull_request).toBeUndefined()
    expect(TaskfeedConfigSchema.parse({ ...base, publication: { enabled: true, draft_pull_request: false } }).publication.draft_pull_request).toBe(false)
    expect(TaskfeedConfigSchema.parse({ ...base, publication: { enabled: true, draft_pull_request: true } }).publication.draft_pull_request).toBe(true)
    const parsed = TaskfeedConfigSchema.parse(base)
    expect(parsed.publication.secret_scanning).toBe(true)
    expect(parsed.publication.secret_exceptions).toEqual([])
    expect(TaskfeedConfigSchema.parse({ ...base, publication: { enabled: true, secret_scanning: false } }).publication.secret_scanning).toBe(false)
  })

  it("parses only credential-free GitHub remotes", () => {
    expect(parseGitHubRemote("git@github.com:owner/repo.git")).toBe("owner/repo")
    expect(parseGitHubRemote("https://github.com/owner/repo.git")).toBe("owner/repo")
    const credential = ["https://", "token", ":", "secret", "@github.com/owner/repo.git"].join("")
    expect(parseGitHubRemote(credential)).toBe("owner/repo")
    expect(parseGitHubRemote("https://gitlab.com/owner/repo.git")).toBeUndefined()
    expect(parseGitHubRemote("git@github.com:owner/repo/extra")).toBeUndefined()
  })
})
