import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { executionConfigDigests } from "../../src/executors/native/trust.js"

async function hashProject(files: Record<string, string>, executable: readonly string[] = []): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskfeed-trust-"))
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(directory, name)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, content)
    }
    for (const name of executable) await chmod(path.join(directory, name), 0o755)
    return (await executionConfigDigests(directory)).configHash
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const permissions = [{ action: "edit", resource: "*", effect: "allow" }]

describe("executionConfigDigests", () => {
  it("ignores user-invoked command templates", async () => {
    const before = { commands: { release: { template: "old" } }, permissions }
    const after = { commands: { release: { template: "new" } }, permissions }
    expect(await hashProject({ "opencode.jsonc": JSON.stringify(before) })).toBe(
      await hashProject({ "opencode.jsonc": JSON.stringify(after) }),
    )
  })

  it("still hashes permissions and executable .opencode files", async () => {
    const changed = { permissions: [{ action: "shell", resource: "*", effect: "allow" }] }
    expect(await hashProject({ "opencode.jsonc": JSON.stringify({ permissions }) })).not.toBe(
      await hashProject({ "opencode.jsonc": JSON.stringify(changed) }),
    )
    const plugin = { "opencode.jsonc": JSON.stringify({ permissions }), ".opencode/plugins/tool.ts": "export {}" }
    expect(await hashProject(plugin)).not.toBe(await hashProject(plugin, [".opencode/plugins/tool.ts"]))
  })
})
