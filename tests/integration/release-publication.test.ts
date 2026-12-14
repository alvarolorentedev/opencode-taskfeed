import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const bun = execFileSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).trim()
const PACKAGE = "@alvarolorentedev/opencode-taskfeed"
const VERSION = "1.0.1"
const SOURCE = "0123456789abcdef0123456789abcdef01234567"
const temporary: string[] = []

afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const fakeNpm = `#!/usr/bin/env node
const { createHash } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const state = process.env.FAKE_STATE
const mode = fs.readFileSync(path.join(state, "mode"), "utf8").trim()
const tarball = process.env.FAKE_TARBALL
const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(tarball)).digest("base64")
const published = () => fs.existsSync(path.join(state, "published"))
const args = process.argv.slice(2)
if (args[0] === "publish") {
  fs.appendFileSync(path.join(state, "npm.log"), "publish\\n")
  if (mode === "reject") {
    // npm writes some failures to stdout, so the boundary must capture both streams.
    process.stdout.write("npm error code E401\\n")
    process.stderr.write("npm error Unable to authenticate\\n")
    process.exit(1)
  }
  if (mode === "network") {
    process.stderr.write("npm error network request to https://registry.npmjs.org failed\\n")
    process.exit(1)
  }
  if (mode === "accept-invisible") process.exit(0)
  fs.writeFileSync(path.join(state, "published"), "1")
  process.exit(0)
}
if (args[0] === "view") {
  const spec = args[1]
  const field = args[2]
  if (spec === process.env.FAKE_PACKAGE) {
    process.stdout.write(JSON.stringify({ next: "1.0.0", latest: "1.0.0" }) + "\\n")
    process.exit(0)
  }
  if (!published()) {
    process.stderr.write("npm error code E404\\nnpm error 404 Not Found\\n")
    process.exit(1)
  }
  if (args.includes("--json")) {
    process.stdout.write(JSON.stringify({ gitHead: process.env.FAKE_SOURCE, "dist.integrity": integrity }) + "\\n")
  } else {
    const values = { version: process.env.FAKE_VERSION, gitHead: process.env.FAKE_SOURCE, "dist.integrity": integrity }
    process.stdout.write(values[field] + "\\n")
  }
  process.exit(0)
}
process.exit(0)
`

const fakeGh = `#!/bin/sh
state="$FAKE_STATE"
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  cat "$state/body.md"
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "edit" ]; then
  shift 2
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--notes-file" ]; then cp "$2" "$state/body.md"; shift 2; else shift; fi
  done
fi
exit 0
`

const fakeGit = `#!/bin/sh
case "$1" in
  rev-parse) printf '%s\\n' "$FAKE_SOURCE" ;;
  ls-remote) printf '%s\\trefs/tags/v%s\\n' "$FAKE_SOURCE" "$FAKE_VERSION" ;;
  rev-list) printf '%s\\n' "$FAKE_SOURCE" ;;
esac
exit 0
`

function project(): { directory: string; bin: string; state: string } {
  const directory = mkdtempSync(path.join(os.tmpdir(), "taskfeed-release-boundary-"))
  temporary.push(directory)
  mkdirSync(path.join(directory, "scripts"))
  copyFileSync(path.join(root, "scripts/release.ts"), path.join(directory, "scripts/release.ts"))
  mkdirSync(path.join(directory, "src"))
  mkdirSync(path.join(directory, "dist", "release"), { recursive: true })
  writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: PACKAGE, version: VERSION }, null, 2)}\n`)
  writeFileSync(path.join(directory, "src", "version.ts"), `export const PLUGIN_VERSION = "${VERSION}"\n`)
  writeFileSync(path.join(directory, "dist", "release", "package.tgz"), "packed bytes\n")
  symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), "dir")
  const bin = path.join(directory, "bin")
  const state = path.join(directory, "state")
  mkdirSync(bin)
  mkdirSync(state)
  for (const [name, source] of [["npm", fakeNpm], ["gh", fakeGh], ["git", fakeGit], ["bun", "#!/bin/sh\nexit 0\n"]]) {
    const file = path.join(bin, name!)
    writeFileSync(file, source!)
    chmodSync(file, 0o755)
  }
  writeFileSync(path.join(state, "body.md"), "## What changed\n")
  writeFileSync(path.join(state, "mode"), "ok")
  return { directory, bin, state }
}

function release(directory: string, bin: string, state: string, mode: string, command: string, version: string) {
  writeFileSync(path.join(state, "mode"), mode)
  return spawnSync(bun, ["run", path.join(directory, "scripts", "release.ts"), command, version], {
    cwd: directory,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      FAKE_STATE: state,
      FAKE_PACKAGE: PACKAGE,
      FAKE_VERSION: VERSION,
      FAKE_SOURCE: SOURCE,
      FAKE_TARBALL: path.join(directory, "dist", "release", "package.tgz"),
      TASKFEED_RELEASE_POLL_MS: "1",
    },
  })
}

function publishCount(state: string): number {
  const log = path.join(state, "npm.log")
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line === "publish").length : 0
}

function recordedState(state: string): string | undefined {
  return /^Publish state: (\S+)$/mu.exec(readFileSync(path.join(state, "body.md"), "utf8"))?.[1]
}

describe("npm publish boundary", () => {
  it("resumes a definitive pre-acceptance rejection after its cause is fixed", () => {
    const { directory, bin, state } = project()
    const rejected = release(directory, bin, state, "reject", "publish-candidate", VERSION)
    expect(rejected.status).toBe(1)
    expect(`${rejected.stdout}${rejected.stderr}`).toContain("E401")
    expect(recordedState(state)).toBe("rejected")
    expect(publishCount(state)).toBe(1)

    const recovered = release(directory, bin, state, "ok", "recover-candidate", VERSION)
    expect(recovered.status).toBe(0)
    expect(recordedState(state)).toBe("accepted")
    expect(publishCount(state)).toBe(2)
  })

  it("treats a transport failure as ambiguous and never republishes it", () => {
    const { directory, bin, state } = project()
    const failed = release(directory, bin, state, "network", "publish-candidate", VERSION)
    expect(failed.status).toBe(1)
    expect(recordedState(state)).toBe("attempted")
    expect(publishCount(state)).toBe(1)

    const recovered = release(directory, bin, state, "ok", "recover-candidate", VERSION)
    expect(recovered.status).toBe(1)
    expect(`${recovered.stdout}${recovered.stderr}`).toContain(`pending=${VERSION}`)
    expect(recordedState(state)).toBe("attempted")
    expect(publishCount(state)).toBe(1)
  })

  it("never republishes a publish npm accepted before its metadata is visible", () => {
    const { directory, bin, state } = project()
    const accepted = release(directory, bin, state, "accept-invisible", "publish-candidate", VERSION)
    expect(accepted.status).toBe(0)
    expect(`${accepted.stdout}${accepted.stderr}`).toContain(`pending=${VERSION}`)
    expect(recordedState(state)).toBe("accepted")
    expect(publishCount(state)).toBe(1)

    const recovered = release(directory, bin, state, "ok", "recover-candidate", VERSION)
    expect(recovered.status).toBe(1)
    expect(`${recovered.stdout}${recovered.stderr}`).toContain("not republished")
    expect(publishCount(state)).toBe(1)
  })
})
