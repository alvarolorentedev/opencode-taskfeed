import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { isCanonicalDirectory, TaskfeedService } from "../../src/runtime/service.js"
import { MemoryLogger } from "../helpers/memory.js"
import { inMemoryAgent, portableHost } from "../fixtures/portable-host.js"

const temporaryDirectories: string[] = []
const previousRuntimeDirectory = process.env.XDG_STATE_HOME

afterEach(async () => {
  vi.useRealTimers()
  if (previousRuntimeDirectory === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousRuntimeDirectory
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("isCanonicalDirectory", () => {
  it("recognizes symlink aliases of the canonical checkout", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-canonical-"))
    try {
      const canonical = path.join(root, "canonical")
      const alias = path.join(root, "alias")
      const other = path.join(root, "other")
      await Promise.all([mkdir(canonical), mkdir(other)])
      await symlink(canonical, alias, "dir")

      await expect(isCanonicalDirectory(alias, canonical)).resolves.toBe(true)
      await expect(isCanonicalDirectory(canonical, alias)).resolves.toBe(true)
      await expect(isCanonicalDirectory(other, canonical)).resolves.toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("TaskfeedService lifecycle", () => {
  it("clears the recurring timer and makes stop idempotent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-service-"))
    temporaryDirectories.push(root)
    const directory = path.join(root, "repo")
    await mkdir(directory)
    process.env.XDG_STATE_HOME = root
    vi.useFakeTimers()

    const service = await TaskfeedService.create({
      host: portableHost({ directory, projectID: "project-id", globalConcurrency: 1 }),
      agent: inMemoryAgent().bridge,
      logger: new MemoryLogger(),
    })

    await service.start()
    expect(vi.getTimerCount()).toBe(1)
    await service.stop()
    expect(vi.getTimerCount()).toBe(0)
    await expect(service.stop()).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(vi.getTimerCount()).toBe(0)
  })
})
