import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { OpenCodePluginContext } from "../../src/executors/native/bridge.js"
import { loadConfig } from "../../src/config/load.js"
import { resolveProjectIdentity } from "../../src/runtime/project-identity.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { ProjectDatabase, stateDirectory } from "../../src/storage/database.js"
import { ExecaCommandRunner } from "../../src/util/process.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"

const roots: string[] = []
const services: TaskfeedService[] = []
const previousState = process.env.XDG_STATE_HOME

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(services.splice(0).map((service) => service.stop()))
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function config(enabled: boolean) {
  return `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: ${enabled}
`
}

async function createService(canonical: string, projectID = "project-id", directory = canonical) {
  const ctx = {
    rpc: () => ({}),
    options: { globalConcurrency: 1 },
    location: { directory, project: { id: projectID, directory, canonical } },
    storage: new MemoryKV(),
    worktree: { list: async () => [{ directory: canonical }] },
  } as unknown as OpenCodePluginContext
  const service = await TaskfeedService.create({ ctx, logger: new MemoryLogger() })
  services.push(service)
  return service
}

async function fixture(input: { enabled: boolean; paused?: boolean; legacyEnabled?: boolean }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-enablement-"))
  roots.push(root)
  process.env.XDG_STATE_HOME = root
  const canonical = await realpath(await mkdtemp(path.join(root, "repo-")))
  const file = path.join(canonical, ".taskfeed.yaml")
  await writeFile(file, config(input.enabled))
  const identity = await resolveProjectIdentity({ directory: canonical, runner: new ExecaCommandRunner() })
  const key = identity.key
  const db = new ProjectDatabase(key, 1)
  db.lease()
  db.setSettings({ paused: input.paused ?? false })
  db.close(true)
  if (input.legacyEnabled !== undefined) {
    const raw = new DatabaseSync(path.join(stateDirectory(), "v4.sqlite"))
    raw.prepare("UPDATE settings SET body=? WHERE project=?")
      .run(JSON.stringify({ enabled: input.legacyEnabled, paused: input.paused ?? false }), key)
    raw.close()
  }
  return { root, canonical, file, key, service: await createService(canonical) }
}

async function effective(service: TaskfeedService, canonical: string) {
  const config = await loadConfig({ canonicalDirectory: canonical, runner: new ExecaCommandRunner() })
  return (service as unknown as { policy: (value: typeof config) => { enabled: boolean } }).policy(config).enabled
}

function own(service: TaskfeedService) {
  return (service as unknown as { db: { lease: () => boolean } }).db.lease()
}

function stored(key: string) {
  const db = new ProjectDatabase(key, 1)
  try {
    return db.settings()
  } finally {
    db.close()
  }
}

describe("scheduler configuration authority", () => {
  it("starts from YAML enablement when no settings exist", async () => {
    const { service, canonical } = await fixture({ enabled: true })

    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: true, paused: false })
    expect(await effective(service, canonical)).toBe(true)
  })

  it("ignores a legacy stored enable override and does not turn it into a pause", async () => {
    const { service, canonical } = await fixture({ enabled: true, paused: false, legacyEnabled: false })

    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: true, paused: false })
    expect(await effective(service, canonical)).toBe(true)
  })

  it("keeps scheduling disabled when YAML disables it despite a legacy enabled override", async () => {
    const { service, canonical } = await fixture({ enabled: false, paused: false, legacyEnabled: true })

    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: false, paused: false })
    expect(await effective(service, canonical)).toBe(false)
  })

  it("keeps an explicit pause across restart and ignores a legacy enable override", async () => {
    const first = await fixture({ enabled: true, paused: true, legacyEnabled: false })
    expect((await first.service.snapshot()).scheduler).toMatchObject({ enabled: true, paused: true })
    expect(await effective(first.service, first.canonical)).toBe(false)

    const restarted = await createService(first.canonical)
    expect((await restarted.snapshot()).scheduler).toMatchObject({ enabled: true, paused: true })
    expect(await effective(restarted, first.canonical)).toBe(false)
  })

  it("does not start on resume while YAML disables scheduling and follows YAML reloads while paused", async () => {
    const { service, canonical, file, key } = await fixture({ enabled: false, paused: true })
    const db = new ProjectDatabase(key, 1)
    db.lease()
    db.setSettings({ paused: false })
    db.close(true)

    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: false, paused: false })
    expect(await effective(service, canonical)).toBe(false)

    await writeFile(file, config(true))
    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: true, paused: false })
    expect(await effective(service, canonical)).toBe(true)

    const paused = new ProjectDatabase(key, 1)
    paused.lease()
    paused.setSettings({ paused: true })
    paused.close(true)
    await writeFile(file, config(true))
    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: true, paused: true })
    expect(await effective(service, canonical)).toBe(false)
  })

  it("never enables invalid or missing configuration", async () => {
    const { service, canonical, file } = await fixture({ enabled: true })
    await writeFile(file, (await readFile(file, "utf8")).replace("version: 4", "version: 3"))
    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: false, paused: false })
    expect(await effective(service, canonical)).toBe(false)

    await rm(file)
    expect((await service.snapshot()).scheduler).toMatchObject({ enabled: false, paused: false })
    expect(await effective(service, canonical)).toBe(false)
  })

  it("maps the legacy enable toggle to pause/resume without storing an enable override", async () => {
    const { service, key } = await fixture({ enabled: true })
    own(service)
    vi.spyOn(service, "refreshNow").mockResolvedValue(await service.snapshot())

    await service.setEnabled(false)
    expect(stored(key)).toMatchObject({ paused: true })
    expect(stored(key)).not.toHaveProperty("enabled")

    await service.setEnabled(true)
    expect(stored(key)).toMatchObject({ paused: false })
    expect(stored(key)).not.toHaveProperty("enabled")
  })

  it("refuses control from a non-owner checkout", async () => {
    const first = await fixture({ enabled: true })
    const observerDirectory = await realpath(await mkdtemp(path.join(first.root, "observer-")))
    const observer = await createService(first.canonical, "project-id", observerDirectory)

    await expect(observer.setPaused(true)).rejects.toThrow("canonical scheduler")
    await expect(observer.setEnabled(false)).rejects.toThrow("canonical scheduler")
  })

  it("refuses the legacy enable toggle when configuration is unavailable", async () => {
    const { service, canonical, file } = await fixture({ enabled: true })
    own(service)
    await rm(file)

    await expect(service.setEnabled(true)).rejects.toThrow("Taskfeed configuration is unavailable")
  })
})
