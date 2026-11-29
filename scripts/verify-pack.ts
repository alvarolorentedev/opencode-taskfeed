import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  name: string
  version: string
  exports: Record<string, unknown>
  files: string[]
}
const bun = process.execPath
const staging = mkdtempSync(path.join(os.tmpdir(), "taskfeed-pack-"))

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] })
}

try {
  const packDir = path.join(staging, "pack")
  mkdirSync(packDir, { recursive: true })
  run(bun, ["pm", "pack", "--destination", packDir, "--ignore-scripts", "--quiet"], root)
  const tarballs = readdirSync(packDir).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1, "expected exactly one packed tarball")
  const consumer = path.join(staging, "consumer")
  mkdirSync(consumer, { recursive: true })
  writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "taskfeed-pack-check", private: true, type: "module" }, null, 2))
  run(bun, ["add", path.join(packDir, tarballs[0]!), "--ignore-scripts"], consumer)
  const installed = path.join(consumer, "node_modules", ...pkg.name.split("/"))
  assert.ok(existsSync(path.join(installed, "src/index.ts")), "server entrypoint missing from package")
  assert.ok(existsSync(path.join(installed, "src/tui.tsx")), "TUI entrypoint missing from package")
  assert.ok(existsSync(path.join(installed, "src/rpc.ts")), "RPC entrypoint missing from package")
  assert.ok(existsSync(path.join(installed, "LICENSE")), "LICENSE missing from package")
  for (const name of ["README.md", "AGENTS.md", "docs", "examples"]) {
    assert.ok(existsSync(path.join(installed, name)), `${name} missing from package`)
  }
  for (const key of [".", "./tui", "./rpc", "./core"]) assert.ok(key in pkg.exports, `export ${key} missing`)

  const check = path.join(consumer, "check.ts")
  writeFileSync(
    check,
    `import { TaskfeedRpc } from "${pkg.name}/rpc"\n` +
      `import { JobSchema, parseApprovalComment } from "${pkg.name}/core"\n` +
      `if (TaskfeedRpc.id !== "taskfeed") throw new Error("RPC contract missing")\n` +
      `if (!JobSchema || !parseApprovalComment) throw new Error("core exports missing")\n` +
      `console.log(JSON.stringify({ ok: true, version: "${pkg.version}" }))\n`,
  )
  const output = run(bun, ["check.ts"], consumer)
  assert.match(output, /"ok":true/)
  console.log(`verify-pack: ${pkg.name}@${pkg.version} installed and imported from ${path.basename(tarballs[0]!)}`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
