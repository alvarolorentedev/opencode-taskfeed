import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { isCanonicalDirectory } from "../../src/runtime/service.js"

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
