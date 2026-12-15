import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createJob } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import type { OpenCodePluginContext } from "../../src/executors/native/bridge.js"
import {
  legacyProjectKeyCandidates,
  legacyProjectKeyFor,
  resolveProjectIdentity,
} from "../../src/runtime/project-identity.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { ExecaCommandRunner } from "../../src/util/process.js"
import { git, createGitCheckout } from "../helpers/git.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"

const roots: string[] = []
const services: TaskfeedService[] = []
const previousState = process.env.XDG_STATE_HOME

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop().catch(() => undefined)))
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const runner = new ExecaCommandRunner()

async function repoFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-identity-"))
  roots.push(root)
  process.env.XDG_STATE_HOME = root
  const repo = await realpath(await mkdtemp(path.join(root, "repo-")))
  await createGitCheckout(repo)
  const alias = path.join(root, "alias")
  await symlink(repo, alias, "dir")
  const tree = path.join(root, "tree")
  await git(repo, "worktree", "add", "-q", "-b", "taskfeed/issue-1", tree)
  return { root, repo, alias, tree: await realpath(tree) }
}

async function writeConfig(directory: string) {
  await writeFile(path.join(directory, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: false
`)
}

function makeCtx(input: { directory: string; id: string; canonical: string }) {
  return {
    rpc: () => ({}),
    options: { globalConcurrency: 2 },
    location: {
      directory: input.directory,
      project: { id: input.id, directory: input.directory, canonical: input.canonical },
    },
    storage: new MemoryKV(),
    worktree: { list: async () => [{ directory: input.canonical }] },
  } as unknown as OpenCodePluginContext
}

async function createService(input: { directory: string; id: string; canonical: string }) {
  const service = await TaskfeedService.create({ ctx: makeCtx(input), logger: new MemoryLogger() })
  services.push(service)
  return service
}

function internals(service: TaskfeedService) {
  return service as unknown as { db: ProjectDatabase }
}

describe("canonical project identity", () => {
  it("maps two host ids, a symlink and a linked worktree of one checkout to one identity", async () => {
    const { repo, alias, tree } = await repoFixture()
    const main = await resolveProjectIdentity({ directory: repo, runner })
    const viaAlias = await resolveProjectIdentity({ directory: alias, runner })
    const viaWorktree = await resolveProjectIdentity({ directory: tree, runner })
    const canonical = await realpath(repo)

    expect(main).toMatchObject({ kind: "git", canonical, commonDir: await realpath(path.join(repo, ".git")) })
    expect(viaAlias).toEqual(main)
    expect(viaWorktree).toEqual(main)

    const candidates = await legacyProjectKeyCandidates({ id: "host-a", paths: [repo, alias, main.canonical] })
    expect(candidates).toContain(legacyProjectKeyFor("host-a", repo))
    expect(candidates).toContain(legacyProjectKeyFor("host-a", alias))
    expect(new Set(candidates).size).toBe(candidates.length)
  })

  it("keeps independent clones distinct and non-Git directories on a normalized realpath fallback", async () => {
    const { root, repo } = await repoFixture()
    const clone = path.join(root, "clone")
    await git(root, "clone", "-q", repo, clone)
    const main = await resolveProjectIdentity({ directory: repo, runner })
    const cloned = await resolveProjectIdentity({ directory: clone, runner })
    expect(cloned.key).not.toBe(main.key)
    expect(cloned.canonical).toBe(await realpath(clone))

    const plain = await mkdtemp(path.join(root, "plain-"))
    const plainAlias = path.join(root, "plain-alias")
    await symlink(plain, plainAlias, "dir")
    const plainId = await resolveProjectIdentity({ directory: plain, runner })
    const aliasId = await resolveProjectIdentity({ directory: plainAlias, runner })
    expect(plainId).toMatchObject({ kind: "directory", commonDir: null, canonical: await realpath(plain) })
    expect(aliasId).toEqual(plainId)
    expect(plainId.key).not.toBe(main.key)
  })

  it("shares pause, capacity and backlog across host ids, symlinks and linked worktrees but not clones", async () => {
    const { root, repo, alias, tree } = await repoFixture()
    await writeConfig(repo)
    const service = async (directory: string, id: string) =>
      await createService({ directory, id, canonical: repo })

    const first = await service(repo, "host-a")
    await first.start()
    await first.setPaused(true)
    const second = await service(repo, "host-b")
    const viaAlias = await service(alias, "host-c")
    const viaWorktree = await service(tree, "host-d")

    const db = internals(first).db
    const base = createJob({
      issue: {
        key: "github:1#1", repository: "owner/repo", number: 1, title: "Shared",
        url: "https://github.com/owner/repo/issues/1",
      },
      authorization: { id: "comment:1", actor: "owner", at: 1, command: { actorID: "10", bodyHash: "hash" } },
      priority: 1,
    }, { id: "shared-job", project: db.project, now: 1, selection: { type: "agent", name: "build" }, publication: false })
    if (!db.insert(base)) throw new Error("could not insert shared job")
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2,
      workspace: {
        directory: tree, branch: "taskfeed/issue-1", baseBranch: "main",
        baseSHA: "b".repeat(40), strategy: "opencode-worktree", createdAt: 1,
      },
      request: { id: "request-1", prompt: "Implement", dispatched: true }, handle: { sessionID: "session-1" },
    })
    if (!db.save(base, executing, 2)) throw new Error("could not reserve shared job")

    for (const shared of [second, viaAlias, viaWorktree]) {
      const snapshot = await shared.snapshot()
      expect(snapshot.project.canonical).toBe(await realpath(repo))
      expect(snapshot.scheduler).toMatchObject({ paused: true, running: 1, globalUsed: 1 })
      expect(snapshot.jobs.map((job) => job.jobID)).toEqual(["shared-job"])
    }
    expect((await second.snapshot()).project).toMatchObject({ id: "host-b", directory: repo })
    expect((await viaWorktree.snapshot()).project).toMatchObject({ id: "host-d", directory: tree })

    await expect(viaWorktree.setPaused(false)).rejects.toThrow("canonical scheduler")

    const clone = path.join(root, "clone")
    await git(root, "clone", "-q", repo, clone)
    const isolated = await service(clone, "host-a")
    const isolatedSnapshot = await isolated.snapshot()
    expect(isolatedSnapshot.scheduler.paused).toBe(false)
    expect(isolatedSnapshot.jobs).toEqual([])
  })

  it("migrates legacy native-id and path state on open and preserves the active reservation exactly once", async () => {
    const { root, repo, tree } = await repoFixture()
    await writeConfig(repo)
    const nativeId = "host-legacy"
    const oldKey = legacyProjectKeyFor(nativeId, await realpath(repo))
    const admin = new ProjectDatabase(oldKey, 2)
    admin.lease()
    const base = createJob({
      issue: {
        key: "github:1#5", repository: "owner/repo", number: 5, title: "Legacy job",
        url: "https://github.com/owner/repo/issues/5",
      },
      authorization: { id: "comment:5", actor: "owner", at: 1, command: { actorID: "10", bodyHash: "hash" } },
      priority: 1,
    }, { id: "legacy-job", project: oldKey, now: 1, selection: { type: "agent", name: "build" }, publication: false })
    if (!admin.insert(base)) throw new Error("could not insert legacy job")
    const workspace = {
      directory: path.join(root, "legacy-worktree"), branch: "taskfeed/issue-5", baseBranch: "main",
      baseSHA: "c".repeat(40), strategy: "opencode-worktree", createdAt: 1,
    }
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: "legacy-request", prompt: "Implement", dispatched: true },
      handle: { sessionID: "legacy-session" },
    })
    if (!admin.save(base, executing, 2)) throw new Error("could not reserve legacy job")
    admin.setSettings({ paused: true })
    const revision = executing.revision
    admin.close()

    const migrated = await createService({ directory: tree, id: nativeId, canonical: repo })
    const snapshot = await migrated.snapshot()
    expect(snapshot.config.status).toBe("valid")
    expect(snapshot.project.canonical).toBe(await realpath(repo))
    expect(snapshot.scheduler.paused).toBe(true)
    expect(snapshot.jobs).toHaveLength(1)
    expect(snapshot.jobs[0]).toMatchObject({
      jobID: "legacy-job", revision, status: "running", attempts: 1,
      workspaceDirectory: workspace.directory, sessionID: "legacy-session", capacity: { state: "active" },
    })

    const reopened = await createService({ directory: repo, id: nativeId, canonical: repo })
    const again = await reopened.snapshot()
    expect(again.jobs).toHaveLength(1)
    expect(again.jobs[0]).toMatchObject({ jobID: "legacy-job", revision })
    const stored = internals(reopened).db.get("legacy-job")!
    expect(stored).toMatchObject({
      project: internals(reopened).db.project, revision, reserved: true, workspace,
      request: { id: "legacy-request", dispatched: true }, handle: { sessionID: "legacy-session" },
    })
  })

  it("discovers legacy state written under a different host id and symlink path from its workspace identity", async () => {
    const { repo, alias, tree } = await repoFixture()
    await writeConfig(repo)
    const oldKey = legacyProjectKeyFor("host-legacy", alias)
    const admin = new ProjectDatabase(oldKey, 2)
    admin.lease()
    const base = createJob({
      issue: {
        key: "github:1#6", repository: "owner/repo", number: 6, title: "Legacy cross-host job",
        url: "https://github.com/owner/repo/issues/6",
      },
      authorization: { id: "comment:6", actor: "owner", at: 1, command: { actorID: "10", bodyHash: "hash" } },
      priority: 1,
    }, { id: "cross-host-job", project: oldKey, now: 1, selection: { type: "agent", name: "build" }, publication: false })
    if (!admin.insert(base)) throw new Error("could not insert legacy job")
    const workspace = {
      directory: tree, branch: "taskfeed/issue-6", baseBranch: "main",
      baseSHA: "d".repeat(40), strategy: "opencode-worktree", createdAt: 1,
    }
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: "cross-request", prompt: "Implement", dispatched: true }, handle: { sessionID: "cross-session" },
    })
    if (!admin.save(base, executing, 2)) throw new Error("could not reserve legacy job")
    admin.setSettings({ paused: true })
    admin.close()

    const migrated = await createService({ directory: repo, id: "host-new", canonical: repo })
    const snapshot = await migrated.snapshot()
    expect(snapshot.scheduler).toMatchObject({ paused: true, running: 1 })
    expect(snapshot.jobs).toHaveLength(1)
    expect(snapshot.jobs[0]).toMatchObject({
      jobID: "cross-host-job", status: "running", workspaceDirectory: tree,
      sessionID: "cross-session", capacity: { state: "active" },
    })
    expect(internals(migrated).db.project).not.toBe(oldKey)
    expect(internals(migrated).db.get("cross-host-job")).toMatchObject({
      reserved: true, workspace, request: { id: "cross-request", dispatched: true },
    })
  })
})
