import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { NodeCommandRunner } from "../../src/util/process.js"
import { MemoryKV } from "../helpers/memory.js"
import { ProjectCatalog } from "../../src/runtime/project-catalog.js"
import { ProjectStore, projectKeyFor } from "../../src/storage/jobs.js"
import { createJob } from "../../src/core/state.js"
import type { IssueTask } from "../../src/core/types.js"
import { stableHash } from "../../src/util/ids.js"

const config = [
  "version: 1",
  "source:",
  "  type: github",
  "  repository: owner/repo",
  "  labels: [agent-ready]",
  "execution:",
  "  type: agent",
  "  name: build",
  "scheduler:",
  "  enabled: false",
  "  poll_interval_seconds: 60",
  "  concurrency: 1",
  "workspace:",
  "  isolation: worktree",
  "approvals:",
  "  enqueue_users: [alice]",
  "  authorized_users: [alice]",
].join("\n")

const issue: IssueTask = {
  repository: "owner/repo",
  number: 1,
  title: "Task",
  url: "https://github.com/owner/repo/issues/1",
  body: "Task body",
  bodyHash: "body-hash",
  labels: ["agent-ready"],
  updatedAt: "now",
  enqueuedBy: "alice",
  enqueuedAt: 1,
  comments: [],
  linkedPullRequests: [],
}

describe("ProjectCatalog", () => {
  async function checkout(root: string, name: string): Promise<string> {
    const directory = path.join(root, name)
    await mkdir(directory)
    await new NodeCommandRunner().run("git", ["init", "--quiet", directory])
    await mkdir(path.join(directory, ".taskfeed"))
    await writeFile(path.join(directory, ".taskfeed/config.yaml"), config)
    return directory
  }

  it("uses explicit override and recovers active state while disabled", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-catalog-"))
    try {
      const directory = await checkout(root, "repo")
      const kv = new MemoryKV()
      const ref = { id: "native-project", canonical: directory }
      const catalog = new ProjectCatalog({
        listWorktrees: async () => [{ directory }],
        kv,
        runner: new NodeCommandRunner(),
      })

      const initial = await catalog.inspect(ref)
      expect(initial.config).toBe("valid")
      expect(initial.automation?.enabled).toBe(false)
      expect(initial.shouldActivate).toBe(false)

      const store = new ProjectStore({ kv, projectKey: projectKeyFor(ref.id, ref.canonical) })
      await store.updateSettings((settings) => ({ ...settings, enabledOverride: true }), "test")
      expect((await catalog.inspect(ref)).shouldActivate).toBe(true)

      await store.updateSettings((settings) => ({ ...settings, enabledOverride: false }), "test")
      await store.create(
        createJob({
          projectKey: store.projectKey,
          issue,
          execution: { type: "agent", name: "build" },
          idempotencyKey: "github:owner/repo#1",
          statusLabels: { running: "running", review: "review", blocked: "blocked", completed: "completed" },
          now: 1,
          jobID: "job-active",
        }),
      )
      await store.mutate("job-active", (job) => ({ ...job, status: "running" }))
      const recovery = await catalog.inspect(ref)
      expect(recovery.automation?.enabled).toBe(false)
      expect(recovery.shouldActivate).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("rejects linked worktree identity and does not pin unconfigured projects", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-catalog-"))
    try {
      const directory = path.join(root, "repo")
      await mkdir(directory)
      await new NodeCommandRunner().run("git", ["init", "--quiet", directory])
      const kv = new MemoryKV()
      const ref = { id: "native-project", canonical: directory }
      const linked = new ProjectCatalog({
        listWorktrees: async () => [{ directory, strategy: "git" }],
        kv,
        runner: new NodeCommandRunner(),
      })
      expect((await linked.inspect(ref)).issue).toBe("stale_project")
      expect(await kv.get("identity/" + stableHash(ref.id, 40))).toBeUndefined()

      const canonical = new ProjectCatalog({
        listWorktrees: async () => [{ directory }],
        kv,
        runner: new NodeCommandRunner(),
      })
      expect((await canonical.inspect(ref)).config).toBe("missing")
      expect(await kv.scan({ prefix: "identity/", limit: 1 })).toMatchObject({ entries: [] })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("fails closed when the registered project moves or .taskfeed is a symlink", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-catalog-"))
    try {
      const original = await checkout(root, "original")
      const moved = await checkout(root, "moved")
      const kv = new MemoryKV()
      const ref = { id: "stable-id", canonical: original }
      let nativeDirectory = original
      const catalog = new ProjectCatalog({
        listWorktrees: async () => [{ directory: nativeDirectory }],
        kv,
        runner: new NodeCommandRunner(),
      })
      expect((await catalog.inspect(ref)).issue).toBeNull()
      nativeDirectory = moved
      expect((await catalog.inspect({ ...ref, canonical: moved })).issue).toBe("moved_project")

      const outside = path.join(root, "outside")
      await mkdir(outside)
      await writeFile(path.join(outside, "config.yaml"), config)
      const linkedDirectory = path.join(root, "linked")
      await mkdir(linkedDirectory)
      await new NodeCommandRunner().run("git", ["init", "--quiet", linkedDirectory])
      await symlink(outside, path.join(linkedDirectory, ".taskfeed"), "dir")
      const linkCatalog = new ProjectCatalog({
        listWorktrees: async () => [{ directory: linkedDirectory }],
        kv: new MemoryKV(),
        runner: new NodeCommandRunner(),
      })
      const result = await linkCatalog.inspect({ id: "linked-id", canonical: linkedDirectory })
      expect(result.config).toBe("invalid")
      expect(result.shouldActivate).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
