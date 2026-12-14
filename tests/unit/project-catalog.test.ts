import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { ProjectCatalog, projectKeyFor } from "../../src/runtime/project-catalog.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { ExecaCommandRunner } from "../../src/util/process.js"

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

function seedLegacySettings(projectID: string, canonical: string, body: Record<string, unknown>) {
  const key = projectKeyFor(projectID, canonical)
  const db = new ProjectDatabase(key, 1)
  db.lease()
  db.close(true)
  const raw = new DatabaseSync(path.join(process.env.XDG_STATE_HOME!, "opencode-taskfeed", "v4.sqlite"))
  raw.prepare("INSERT INTO settings VALUES (?, ?)").run(key, JSON.stringify(body))
  raw.close()
}

function inspect(directory: string) {
  return new ProjectCatalog({
    listWorktrees: async () => [{ directory }],
    runner: new ExecaCommandRunner(),
    globalLimit: 1,
  }).inspect({ id: directory, canonical: directory })
}

describe("project catalog automation state", () => {
  it("keeps scheduling disabled when YAML disables it despite a legacy enabled override", async () => {
    const directory = await fixture(false)
    seedLegacySettings(directory, directory, { enabled: true })

    const inspection = await inspect(directory)

    expect(inspection.config).toBe("valid")
    expect(inspection.automation).toEqual({ enabled: false, paused: false })
    expect(inspection.shouldActivate).toBe(false)
  })

  it("reports configured enablement separately from a preserved pause", async () => {
    const directory = await fixture(true)
    seedLegacySettings(directory, directory, { enabled: false, paused: true })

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
})
