import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { ProjectCatalog } from "../../src/runtime/project-catalog.js"
import {
  legacyProjectKeyFor,
  resolveProjectIdentity,
} from "../../src/runtime/project-identity.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { ExecaCommandRunner } from "../../src/util/process.js"
import { createGitCheckout, git } from "../helpers/git.js"

const roots: string[] = []
const previousState = process.env.XDG_STATE_HOME

afterEach(async () => {
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(enabled: boolean) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-catalog-"))
  roots.push(root)
  process.env.XDG_STATE_HOME = root
  const directory = await realpath(await mkdtemp(path.join(root, "repo-")))
  await writeFile(path.join(directory, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: ${enabled}
`)
  return directory
}

async function seedLegacySettings(canonical: string, body: Record<string, unknown>) {
  const runner = new ExecaCommandRunner()
  const identity = await resolveProjectIdentity({ directory: canonical, runner })
  const db = new ProjectDatabase(identity.key, 1)
  db.lease()
  db.close(true)
  const raw = new DatabaseSync(path.join(process.env.XDG_STATE_HOME!, "opencode-taskfeed", "v4.sqlite"))
  raw.prepare("INSERT INTO settings VALUES (?, ?)").run(identity.key, JSON.stringify(body))
  raw.close()
}

function inspect(directory: string, id = directory) {
  return new ProjectCatalog({
    runner: new ExecaCommandRunner(),
    globalLimit: 1,
  }).inspect({ id, canonical: directory })
}

describe("project catalog automation state", () => {
  it("keeps scheduling disabled when YAML disables it despite a legacy enabled override", async () => {
    const directory = await fixture(false)
    await seedLegacySettings(directory, { enabled: true })

    const inspection = await inspect(directory)

    expect(inspection.config).toBe("valid")
    expect(inspection.automation).toEqual({ enabled: false, paused: false })
    expect(inspection.shouldActivate).toBe(false)
  })

  it("reports configured enablement separately from a preserved pause", async () => {
    const directory = await fixture(true)
    await seedLegacySettings(directory, { enabled: false, paused: true })

    const inspection = await inspect(directory)

    expect(inspection.automation).toEqual({ enabled: true, paused: true })
    expect(inspection.shouldActivate).toBe(true)
  })

  it("reloads scheduler.enabled from YAML on the next inspection", async () => {
    const directory = await fixture(false)
    const config = path.join(directory, ".taskfeed.yaml")

    expect((await inspect(directory)).automation?.enabled).toBe(false)
    await writeFile(config, (await readFile(config, "utf8")).replace("enabled: false", "enabled: true"))
    expect((await inspect(directory)).automation?.enabled).toBe(true)
  })

  it("inspects one paused state across host ids, symlink aliases and linked worktrees", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-catalog-git-"))
    roots.push(root)
    process.env.XDG_STATE_HOME = root
    const directory = await realpath(await mkdtemp(path.join(root, "repo-")))
    await createGitCheckout(directory)
    const alias = path.join(root, "alias")
    await symlink(directory, alias, "dir")
    const tree = path.join(root, "tree")
    await git(directory, "worktree", "add", "-q", "-b", "taskfeed/issue-1", tree)
    const linked = await realpath(tree)
    await writeFile(path.join(directory, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: true
`)
    await seedLegacySettings(directory, { paused: true })

    for (const [id, canonical] of [["host-a", directory], ["host-b", alias], ["host-c", linked]] as const) {
      const inspection = await inspect(canonical, id)
      expect(inspection.project).toEqual({ id, canonical: directory })
      expect(inspection.automation).toEqual({ enabled: true, paused: true })
      expect(inspection.shouldActivate).toBe(true)
    }
  })
})

describe("canonical catalog identity", () => {
  async function gitFixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-catalog-git-"))
    roots.push(root)
    process.env.XDG_STATE_HOME = root
    const repo = await realpath(await mkdtemp(path.join(root, "repo-")))
    await createGitCheckout(repo)
    await writeFile(path.join(repo, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: true
`)
    const alias = path.join(root, "alias")
    await symlink(repo, alias, "dir")
    const tree = path.join(root, "tree")
    await git(repo, "worktree", "add", "-q", "-b", "taskfeed/issue-1", tree)
    const nested = path.join(repo, "nested")
    await mkdir(nested)
    return { root, repo, alias, tree: await realpath(tree), nested }
  }

  it("normalizes two host ids, symlinks and linked worktrees to one project and reads config from the main checkout", async () => {
    const { repo, alias, tree } = await gitFixture()
    const canonical = await realpath(repo)
    const main = await inspect(repo, "host-a")
    const otherHost = await inspect(repo, "host-b")
    const symlinked = await inspect(alias, "host-c")
    const linked = await inspect(tree, "host-d")

    for (const result of [main, otherHost, symlinked, linked]) {
      expect(result.config).toBe("valid")
      expect(result.project.canonical).toBe(canonical)
      expect(result.automation).toEqual({ enabled: true, paused: false })
      expect(result.issue).toBeNull()
    }
    expect(main.project.id).toBe("host-a")
    expect(otherHost.project.id).toBe("host-b")
    expect(linked.project.id).toBe("host-d")
  })

  it("rejects subdirectories and unavailable checkouts", async () => {
    const { nested } = await gitFixture()
    expect((await inspect(nested, "host-nested")).issue).toBe("stale_project")
    expect((await inspect(path.join(nested, "missing"), "host-missing")).issue).toBe("checkout_unavailable")
  })

  it("migrates a legacy native-id bucket through inspection without duplicating enumeration", async () => {
    const { repo } = await gitFixture()
    const canonical = await realpath(repo)
    const runner = new ExecaCommandRunner()
    const oldKey = legacyProjectKeyFor("host-a", canonical)
    const legacy = new ProjectDatabase(oldKey, 1)
    legacy.lease()
    legacy.setSettings({ paused: true })
    legacy.close(true)

    const result = await inspect(repo, "host-a")
    expect(result.automation).toEqual({ enabled: true, paused: true })
    const identity = await resolveProjectIdentity({ directory: repo, runner })
    const database = new ProjectDatabase(identity.key, 1)
    try {
      expect(database.settings()).toEqual({ paused: true })
    } finally { database.close() }
  })
})
