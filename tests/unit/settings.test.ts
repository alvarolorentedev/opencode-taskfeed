import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { ProjectDatabase } from "../../src/storage/database.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function legacy(settings: Record<string, unknown>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-settings-"))
  roots.push(root)
  const file = path.join(root, "v4.sqlite")
  const db = new ProjectDatabase("project", 1, file)
  db.lease()
  db.close(true)
  const raw = new DatabaseSync(file)
  raw.prepare("INSERT INTO settings VALUES (?, ?)").run("project", JSON.stringify(settings))
  raw.close()
  return file
}

describe("project settings compatibility", () => {
  it("ignores a legacy enabled override instead of turning it into a pause", async () => {
    const file = await legacy({ enabled: false })
    const db = new ProjectDatabase("project", 1, file)
    expect(db.settings()).toEqual({ paused: false })
    db.close()
  })

  it("preserves pause and cutover while stripping legacy enabled on write", async () => {
    const file = await legacy({ enabled: true, paused: true, cutover: 5 })
    const db = new ProjectDatabase("project", 1, file)
    db.lease()
    expect(db.settings()).toEqual({ paused: true, cutover: 5 })
    db.setSettings({ paused: false })
    db.close()

    const raw = new DatabaseSync(file)
    const row = raw.prepare("SELECT body FROM settings WHERE project=?").get("project") as { body: string }
    raw.close()
    expect(JSON.parse(row.body)).toEqual({ paused: false, cutover: 5 })
  })
})
