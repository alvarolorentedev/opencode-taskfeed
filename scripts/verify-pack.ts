import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  name: string
  version: string
  exports: Record<string, unknown>
  dependencies: Record<string, string>
  files: string[]
}
const bun = process.execPath
const staging = mkdtempSync(path.join(os.tmpdir(), "taskfeed-pack-"))

function run(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 180_000,
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env: { ...process.env, ...env } } : {}),
  })
}

function commandExists(command: string): boolean {
  try {
    execFileSync(command, ["--version"], { stdio: "ignore", timeout: 10_000 })
    return true
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("could not allocate a local port")))
        return
      }
      server.close(() => resolve(address.port))
    })
  })
}

async function verifyCodexMcp(installed: string, stagingRoot: string): Promise<void> {
  const clean = path.join(stagingRoot, "codex-clean")
  mkdirSync(clean, { recursive: true })
  copyFileSync(path.join(installed, "dist", "codex-mcp.js"), path.join(clean, "codex-mcp.js"))
  const project = path.join(stagingRoot, "codex-project")
  const codexHome = path.join(stagingRoot, "codex-home")
  mkdirSync(project, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(path.join(project, ".taskfeed.yaml"), `version: 4
source:
  repository: owner/repo
  enqueue_users: [maintainer]
execution:
  type: agent
  name: build
scheduler:
  enabled: false
workspace:
  base_branch: main
  local_only: true
publication:
  enabled: false
`)
  const fakeCodex = path.join(stagingRoot, "fake-codex")
  writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n")
  chmodSync(fakeCodex, 0o755)

  const child = spawn(process.env.NODE_BIN ?? "node", ["codex-mcp.js"], {
    cwd: clean,
    env: {
      ...process.env,
      NODE_PATH: "",
      XDG_STATE_HOME: path.join(stagingRoot, "codex-xdg"),
      CODEX_HOME: codexHome,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
  const pending = new Map<number, (message: any) => void>()
  const buffered: any[] = []
  let output = ""
  child.stdout.on("data", (chunk) => {
    output += chunk.toString()
    const lines = output.split("\n")
    output = lines.pop() ?? ""
    for (const line of lines) {
      if (!line.trim()) continue
      let message: any
      try { message = JSON.parse(line) } catch { throw new Error(`codex-mcp wrote non-JSON output: ${line.slice(0, 400)}`) }
      if (message.id !== undefined && pending.has(message.id)) {
        const resolve = pending.get(message.id)!
        pending.delete(message.id)
        resolve(message)
      } else {
        buffered.push(message)
      }
    }
  })
  const request = (id: number, method: string, params: Record<string, unknown> = {}): Promise<any> => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`codex-mcp timed out waiting for ${method}:\n${stderr.slice(-4_000)}`))
      }, 15_000)
      pending.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }
  const close = async () => {
    if (child.exitCode !== null) return
    child.stdin.end()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve() }, 5_000)
      child.once("exit", () => { clearTimeout(timer); resolve() })
    })
  }
  try {
    const initialized = await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "verify-pack", version: "1.0.0" },
    })
    assert.ok(!initialized.error, `codex-mcp initialize failed: ${JSON.stringify(initialized.error)}`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`)
    const listed = await request(2, "tools/list")
    assert.ok(!listed.error, `codex-mcp tools/list failed: ${JSON.stringify(listed.error)}`)
    const tools = listed.result?.tools ?? []
    const names = tools.map((tool: any) => tool.name)
    for (const expected of ["taskfeed_status", "taskfeed_pause", "taskfeed_delete", "taskfeed_recover_orphan"]) {
      assert.ok(names.includes(expected), `codex-mcp is missing tool ${expected}`)
    }
    assert.equal(names.some((name: string) => /resource|prompt/iu.test(name)), false)
    const capabilities = initialized.result?.capabilities ?? {}
    assert.ok(capabilities.tools, "codex-mcp did not advertise tools")
    assert.equal(capabilities.resources, undefined, "codex-mcp must not advertise resources")
    assert.equal(capabilities.prompts, undefined, "codex-mcp must not advertise prompts")

    const status = await request(3, "tools/call", {
      name: "taskfeed_status",
      arguments: {},
      _meta: {
        "codex/sandbox-state": { sandboxCwd: project },
        "codex/sandbox-launcher": { codexExecutable: fakeCodex },
      },
    })
    assert.ok(!status.error, `codex-mcp taskfeed_status failed: ${JSON.stringify(status.error)}`)
    const statusPayload = JSON.parse(status.result?.content?.find((item: any) => item.type === "text")?.text ?? "{}")
    assert.equal(statusPayload.ok, true, `taskfeed_status was not ok: ${JSON.stringify(statusPayload)}`)
    assert.match(statusPayload.status, /Taskfeed/u)
    assert.match(statusPayload.status, /owner\/repo/u)
    await close()
    assert.equal(child.exitCode, 0, `codex-mcp did not exit cleanly after stdin closed:\n${stderr.slice(-4_000)}`)
    console.log("verify-pack: clean consumer ran the bundled Codex MCP server with tools-only status under Node")
  } finally {
    await close()
  }
}

async function verifyOpenCodeLoad(installed: string): Promise<void> {
  const binary = process.env.OPENCODE_BIN
  if (!binary) {
    console.log("verify-pack: OPENCODE_BIN is not set; skipping the OpenCode plugin-load smoke test")
    return
  }
  assert.ok(existsSync(binary), `OPENCODE_BIN does not exist: ${binary}`)
  const smoke = path.join(staging, "opencode-smoke")
  const xdg = path.join(smoke, "xdg")
  for (const name of ["config", "data", "state", "cache"]) mkdirSync(path.join(xdg, name), { recursive: true })
  mkdirSync(path.join(smoke, "runtime"), { recursive: true, mode: 0o700 })
  writeFileSync(
    path.join(smoke, ".taskfeed.yaml"),
    `version: 4
source:
  repository: owner/repo
  enqueue_users: [alice]
execution:
  type: agent
  name: build
scheduler:
  enabled: false
delivery:
  mode: manual
publication:
  enabled: false
`,
  )
  writeFileSync(
    path.join(smoke, "opencode.jsonc"),
    JSON.stringify(
      { $schema: "https://opencode.ai/config.json", plugins: [installed], experimental: { location_idle_timeout: false } },
      null,
      2,
    ),
  )
  const port = await freePort()
  const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
    cwd: smoke,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: path.join(xdg, "config"),
      XDG_DATA_HOME: path.join(xdg, "data"),
      XDG_STATE_HOME: path.join(xdg, "state"),
      XDG_CACHE_HOME: path.join(xdg, "cache"),
      XDG_RUNTIME_DIR: path.join(smoke, "runtime"),
      OPENCODE_SERVER_PASSWORD: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  const append = (chunk: Buffer) => {
    output += chunk.toString()
  }
  child.stdout.on("data", append)
  child.stderr.on("data", append)
  const close = async () => {
    child.kill("SIGTERM")
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        resolve()
      }, 5_000)
      child.once("exit", () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
  try {
    let password: string | undefined
    for (let attempt = 0; attempt < 60; attempt++) {
      const match = /server password (\S+)/u.exec(output)
      if (match?.[1]) {
        password = match[1]
        break
      }
      await sleep(500)
    }
    assert.ok(password, `OpenCode did not report a server password:\n${output.slice(-4_000)}`)
    const base = `http://127.0.0.1:${port}`
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
    const session = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ location: { directory: smoke }, title: "packed taskfeed check" }),
    })
    assert.ok(session.ok, `OpenCode session creation failed: ${session.status} ${await session.text()}`)
    const location = encodeURIComponent(smoke)
    let snapshot: any
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await fetch(`${base}/api/rpc/taskfeed/getSnapshot?location%5Bdirectory%5D=${location}`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      })
      if (response.ok) {
        snapshot = await response.json()
        break
      }
      await sleep(500)
    }
    assert.ok(snapshot, `Taskfeed RPC did not become available:\n${output.slice(-4_000)}`)
    const value = snapshot.output ?? snapshot
    assert.equal(value.plugin?.name, "taskfeed")
    assert.equal(value.plugin?.version, pkg.version, "runtime reports a different version than the package")
    assert.equal(value.config?.status, "valid", "packed plugin did not load a valid configuration")
    assert.equal(value.scheduler?.enabled, false, "automation must remain disabled by default")
    const pluginResponse = await fetch(`${base}/api/plugin?location%5Bdirectory%5D=${location}`, {
      headers: { authorization },
    })
    if (!pluginResponse.ok) {
      throw new Error(`OpenCode plugin inventory failed: ${pluginResponse.status} ${await pluginResponse.text()}`)
    }
    const inventory = await pluginResponse.json() as { data?: Array<{ id?: string; state?: { status?: string } }> }
    const taskfeedPlugin = inventory.data?.find((item) => item.id === "taskfeed")
    assert.equal(taskfeedPlugin?.state?.status, "active", "packed Taskfeed server plugin was not active")
    console.log(`verify-pack: OpenCode loaded ${pkg.name}@${pkg.version} with automation disabled and no Flowgraph`)
    console.log("verify-pack: OpenCode kept the packed taskfeed plugin active")
  } finally {
    await close()
  }
}

try {
  const npm = commandExists("npm") ? "npm" : undefined
  const providedTarball = process.env.TASKFEED_PACK_TARBALL
  let tarball: string
  if (providedTarball) {
    tarball = path.resolve(providedTarball)
    assert.ok(existsSync(tarball), `TASKFEED_PACK_TARBALL does not exist: ${tarball}`)
  } else {
    const packDir = path.join(staging, "pack")
    mkdirSync(packDir, { recursive: true })
    if (npm) {
      run(npm, ["pack", "--pack-destination", packDir, "--ignore-scripts"], root)
    } else {
      run(bun, ["pm", "pack", "--destination", packDir, "--ignore-scripts", "--quiet"], root)
    }
    const tarballs = readdirSync(packDir).filter((name) => name.endsWith(".tgz") && !name.startsWith("._"))
    assert.equal(tarballs.length, 1, "expected exactly one packed tarball")
    tarball = path.join(packDir, tarballs[0]!)
  }

  const entries = run("tar", ["-tzf", tarball], staging).split("\n").filter(Boolean)
  const forbidden = [
    /^package\/tests\//u,
    /^package\/node_modules\//u,
    /^package\/\.git\//u,
    /^package\/\.taskfeed\//u,
    /^package\/coverage\//u,
    /^package\/scripts\//u,
    /^package\/\.github\//u,
    /^package\/AGENTS\.md$/u,
    /^package\/.*\.tgz$/u,
    /^package\/\.env/u,
    /^package\/.*\.(pem|key)$/u,
    /^package\/\.npmrc$/u,
  ]
  for (const entry of entries) {
    for (const pattern of forbidden) assert.doesNotMatch(entry, pattern, `forbidden package content: ${entry}`)
  }
  assert.equal(entries.some((entry) => entry.endsWith("/gui-experimental.cjs")), false, "legacy GUI bundle is still packed")
  for (const entry of [
    "package/gui/plugin.toml",
    "package/gui/init.ts",
    "package/gui/app.ts",
    "package/gui/tsconfig.json",
    "package/gui/window.ts",
  ]) {
    assert.ok(entries.includes(entry), `${entry} missing from the packed tarball`)
  }

  const consumer = path.join(staging, "consumer")
  mkdirSync(consumer, { recursive: true })
  writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ name: "taskfeed-pack-check", private: true, type: "module" }, null, 2),
  )
  if (npm) {
    run(npm, ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], consumer)
  } else {
    run(bun, ["add", tarball, "--ignore-scripts"], consumer)
  }

  const installed = path.join(consumer, "node_modules", ...pkg.name.split("/"))
  const installedPackage = JSON.parse(readFileSync(path.join(installed, "package.json"), "utf8")) as {
    name: string
    version: string
    exports: Record<string, unknown>
    dependencies: Record<string, string>
  }
  assert.equal(installedPackage.name, pkg.name)
  assert.equal(installedPackage.version, pkg.version)
  for (const file of ["src/index.ts", "src/tui.tsx", "src/rpc.ts", "src/core/index.ts", "src/runtime/index.ts", "src/workspaces/index.ts", "gui/plugin.toml", "gui/init.ts", "gui/app.ts", "gui/tsconfig.json", "gui/window.ts", "dist/codex-mcp.js", "plugin.json", "mcp.json", "skills/taskfeed/SKILL.md", "skills/taskfeed-setup/SKILL.md", "LICENSE", "README.md"]) {
    assert.ok(existsSync(path.join(installed, file)), `${file} missing from the packed package`)
  }
  assert.equal(existsSync(path.join(installed, "dist", "gui-experimental.cjs")), false, "legacy GUI bundle was packed")
  const guiManifest = readFileSync(path.join(installed, "gui", "plugin.toml"), "utf8")
  const manifestValue = (key: string) => new RegExp(`^${key}\\s*=\\s*\"([^\"]+)\"`, "mu").exec(guiManifest)?.[1]
  assert.equal(manifestValue("id"), "taskfeed")
  assert.equal(manifestValue("name"), "Taskfeed")
  assert.equal(manifestValue("version"), pkg.version, "gui/plugin.toml version does not match the package version")
  assert.equal(manifestValue("contract"), "1.22")
  assert.equal(manifestValue("entry"), "init.ts")
  assert.equal(manifestValue("app"), "app.ts")
  assert.equal(/^capabilities\s*=\s*\[([^\]]*)\]/mu.exec(guiManifest)?.[1], '"server-rpc"')
  assert.ok(existsSync(path.join(installed, "gui", manifestValue("entry")!)), "GUI entry module missing")
  assert.ok(existsSync(path.join(installed, "gui", manifestValue("app")!)), "GUI app module missing")
  assert.ok(existsSync(path.join(consumer, "node_modules", "@opencode", "plugin", "gui-experimental", "tsconfig.json")), "GUI authoring tsconfig dependency missing")
  assert.ok(existsSync(path.join(consumer, "node_modules", "@opencode", "plugin", "gui-experimental", "plugin.schema.json")), "GUI manifest schema dependency missing")
  const installedDev = (installedPackage as unknown as { devDependencies?: Record<string, string> }).devDependencies ?? {}
  assert.equal(installedDev.vite, undefined, "legacy Vite GUI build dependency is still declared")
  assert.equal(installedDev["vite-plugin-solid"], undefined, "legacy Solid Vite plugin dependency is still declared")
  assert.equal(installedPackage.exports["./gui-experimental"], "./gui/plugin.toml")
  const plugin = JSON.parse(readFileSync(path.join(installed, "plugin.json"), "utf8")) as { name?: string; version?: string }
  assert.equal(plugin.name, "taskfeed")
  assert.equal(plugin.version, pkg.version, "plugin.json version does not match the package version")
  const mcp = JSON.parse(readFileSync(path.join(installed, "mcp.json"), "utf8")) as { mcpServers?: Record<string, any> }
  assert.deepEqual(mcp.mcpServers?.taskfeed?.args, ["${PLUGIN_ROOT}/dist/codex-mcp.js"])
  assert.equal(mcp.mcpServers?.taskfeed?.command, "node")
  const marketplace = JSON.parse(readFileSync(path.join(root, ".agents", "plugins", "marketplace.json"), "utf8")) as {
    plugins?: Array<{ name?: string; source?: { package?: string; version?: string } }>
  }
  const catalog = marketplace.plugins?.find((entry) => entry.name === "taskfeed")
  assert.equal(catalog?.source?.package, pkg.name)
  assert.equal(catalog?.source?.version, "next", "the Codex marketplace must follow npm next instead of a frozen version")
  for (const key of [".", "./tui", "./rpc", "./server", "./core", "./runtime", "./workspaces", "./gui-experimental"]) {
    assert.ok(key in installedPackage.exports, `export ${key} missing from the packed package`)
  }
  for (const dependency of Object.keys(installedPackage.dependencies)) {
    assert.ok(
      existsSync(path.join(consumer, "node_modules", ...dependency.split("/"))),
      `required dependency ${dependency} was not installed`,
    )
  }
  assert.equal(existsSync(path.join(consumer, "node_modules", "@alvarolorentedev", "opencode-flowgraph")), false)

  const check = path.join(consumer, "check.ts")
  writeFileSync(
    check,
    `import taskfeed from ${JSON.stringify(pkg.name + "/server")}\n` +
      `import { TaskfeedRpc } from ${JSON.stringify(pkg.name + "/rpc")}\n` +
      `import { JobRecord, Scheduler } from ${JSON.stringify(pkg.name + "/core")}\n` +
      `import { TaskfeedService, unavailableWorkflow } from ${JSON.stringify(pkg.name + "/runtime")}\n` +
      `import { createWorkspaceLifecycle, GitWorktreeApi, NativeWorkspaceProvider, workspaceFailure } from ${JSON.stringify(pkg.name + "/workspaces")}\n` +
      `const schema = await import(${JSON.stringify(path.join(installed, "src/config/schema.ts"))})\n` +
      `if (TaskfeedRpc.id !== "taskfeed") throw new Error("RPC contract missing")\n` +
      `if (!JobRecord || !Scheduler) throw new Error("core exports missing")\n` +
      `if (typeof taskfeed !== "object" || taskfeed === null) throw new Error("server entry missing")\n` +
      `if (typeof TaskfeedService !== "function" || unavailableWorkflow.executor.mode !== "workflow") throw new Error("runtime exports missing")\n` +
      `if (!createWorkspaceLifecycle || typeof GitWorktreeApi !== "function" || !NativeWorkspaceProvider || typeof workspaceFailure !== "function") throw new Error("workspace exports missing")\n` +
      `const defaults = schema.TaskfeedConfigSchema.parse({ version: 4, source: { repository: "owner/repo", enqueue_users: ["alice"] }, execution: { type: "agent", name: "build" } })\n` +
      `if (defaults.scheduler.enabled !== false) throw new Error("automation is not disabled by default")\n` +
      `if (defaults.publication.enabled !== false) throw new Error("publication is not disabled by default")\n` +
      `console.log(JSON.stringify({ ok: true, version: ${JSON.stringify(pkg.version)}, rpc: TaskfeedRpc.id }))\n`,
  )
  const output = run(bun, [check], consumer, { NODE_PATH: "" })
  assert.match(output, /"ok":true/u)
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc")
  assert.ok(existsSync(tsc), "TypeScript compiler is unavailable")
  run(process.execPath, [tsc, "--noEmit", "-p", path.join(installed, "gui", "tsconfig.json")], consumer)

  await verifyCodexMcp(installed, staging)
  await verifyOpenCodeLoad(installed)
  console.log(`verify-pack: ${pkg.name}@${pkg.version} installed and verified from ${path.basename(tarball)}`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
