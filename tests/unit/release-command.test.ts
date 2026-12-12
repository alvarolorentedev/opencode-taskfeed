import { execFile, execFileSync } from "node:child_process"
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import os from "node:os"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { tarballIntegrity } from "../../scripts/release.js"

const releaseScript = path.resolve(import.meta.dirname, "../../scripts/release.ts")
const run = promisify(execFile)

const repos: string[] = []
const servers: Array<{ close: () => void }> = []

function git(directory: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

function commit(directory: string, files: Record<string, string>, message: string): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true })
    writeFileSync(path.join(directory, file), content)
  }
  git(directory, "add", "--all")
  git(directory, "commit", "-q", "-m", message)
  return git(directory, "rev-parse", "HEAD")
}

type NpmResponse = { stdout?: string; stderr?: string; code?: number }

interface Fixture {
  directory: string
  scratch: string
  base: string
  head: string
  env: NodeJS.ProcessEnv
  responses: Record<string, NpmResponse | NpmResponse[]>
  githubEnv: string
}

function fixture(): Fixture {
  const directory = mkdtempSync(path.join(os.tmpdir(), "taskfeed-release-command-"))
  // Keep fake tooling outside the repository: `commit()` stages every path.
  const scratch = mkdtempSync(path.join(os.tmpdir(), "taskfeed-release-tools-"))
  repos.push(directory, scratch)
  mkdirSync(path.join(directory, "src"), { recursive: true })
  git(directory, "init", "-q", "-b", "main")
  git(directory, "config", "user.email", "release@example.test")
  git(directory, "config", "user.name", "Release Test")
  const base = commit(
    directory,
    {
      "package.json": `${JSON.stringify({ name: "@alvarolorentedev/opencode-taskfeed", version: "0.10.1" }, null, 2)}\n`,
      "src/version.ts": 'export const PLUGIN_VERSION = "0.10.1"\n',
      "src/index.ts": "export const value = 1\n",
    },
    "base",
  )
  const head = commit(directory, { "src/index.ts": "export const value = 2\n" }, "package change")

  const bin = path.join(scratch, "bin")
  const fake = path.join(scratch, "fake-npm.js")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    fake,
    `const fs = require("node:fs")
const args = process.argv.slice(2)
const key = args.join(" ")
if (process.env.FAKE_NPM_LOG) {
  fs.appendFileSync(process.env.FAKE_NPM_LOG, JSON.stringify({ key, sha: process.env.GITHUB_SHA ?? null }) + "\\n")
}
const responses = JSON.parse(fs.readFileSync(process.env.FAKE_NPM_RESPONSES, "utf8"))
const statePath = process.env.FAKE_NPM_STATE
const state = statePath && fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {}
const call = state[key] ?? 0
if (statePath) fs.writeFileSync(statePath, JSON.stringify({ ...state, [key]: call + 1 }))
const configured = responses[key]
const response = Array.isArray(configured) ? configured[Math.min(call, configured.length - 1)] : configured
if (!response) {
  process.stderr.write("fake npm: unexpected " + key + "\\n")
  process.exit(1)
}
process.stdout.write(response.stdout ?? "")
process.stderr.write(response.stderr ?? "")
process.exit(response.code ?? 0)
`,
  )
  writeFileSync(path.join(bin, "npm"), '#!/bin/sh\nexec "$FAKE_NPM_NODE" "$FAKE_NPM_SCRIPT" "$@"\n')
  chmodSync(path.join(bin, "npm"), 0o755)

  const responses: Fixture["responses"] = {
    "view @alvarolorentedev/opencode-taskfeed dist-tags --json": {
      stdout: JSON.stringify({ next: "0.10.2", latest: "0.10.1" }),
    },
    "view @alvarolorentedev/opencode-taskfeed@0.10.2 version gitHead dist.integrity dist.attestations --json": {
      stdout: JSON.stringify({ version: "0.10.2" }),
    },
  }
  const responsesPath = path.join(scratch, "responses.json")
  writeFileSync(responsesPath, JSON.stringify(responses))
  const githubEnv = path.join(scratch, "github-env")
  writeFileSync(githubEnv, "")

  return {
    directory,
    scratch,
    base,
    head,
    responses,
    githubEnv,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      TASKFEED_RELEASE_ROOT: directory,
      GITHUB_ACTIONS: "true",
      GITHUB_ENV: githubEnv,
      FAKE_NPM_NODE: process.execPath,
      FAKE_NPM_SCRIPT: fake,
      FAKE_NPM_RESPONSES: responsesPath,
      FAKE_NPM_STATE: path.join(scratch, "npm-state.json"),
      FAKE_NPM_LOG: path.join(scratch, "npm.log"),
    },
  }
}

function writeResponses(test: Fixture): void {
  writeFileSync(path.join(test.scratch, "responses.json"), JSON.stringify(test.responses))
}

async function candidate(test: Fixture): Promise<{ stdout: string; stderr: string }> {
  writeResponses(test)
  return await run(process.execPath, [releaseScript, "candidate", "--version", "0.10.2"], {
    cwd: test.directory,
    env: test.env,
    timeout: 60_000,
  })
}

async function assertion(
  test: Fixture,
  source: string,
  extra: string[] = [],
): Promise<{ stdout: string; stderr: string }> {
  return await run(process.execPath, [releaseScript, "assert-complete", "--source", source, ...extra], {
    cwd: test.directory,
    env: test.env,
    timeout: 60_000,
  })
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const directory of repos.splice(0)) execFileSync("rm", ["-rf", directory])
})

describe("candidate recovery commands", () => {
  it("recovers a published version from its immutable tag when the registry has no gitHead", async () => {
    const test = fixture()
    git(test.directory, "tag", "-a", "v0.10.2", "-m", "Release 0.10.2", test.base)

    const result = await candidate(test)

    expect(result.stdout).toContain("version=0.10.2")
    expect(result.stdout).toContain("follow_up=true")
    expect(readFileSync(test.githubEnv, "utf8")).toContain(`SOURCE_SHA=${test.base}`)
    expect(git(test.directory, "rev-parse", "HEAD")).toBe(test.base)
    expect(JSON.parse(readFileSync(path.join(test.directory, "package.json"), "utf8")).version).toBe("0.10.2")
    expect(readFileSync(path.join(test.directory, "src", "version.ts"), "utf8")).toContain('"0.10.2"')
  })

  it("recovers a published version without a tag from its provenance source", async () => {
    const test = fixture()
    const statement = Buffer.from(
      JSON.stringify({
        predicateType: "https://slsa.dev/provenance/v1",
        predicate: {
          buildDefinition: {
            externalParameters: {
              workflow: {
                repository: "https://github.com/alvarolorentedev/opencode-taskfeed",
                path: ".github/workflows/release.yml",
              },
            },
            resolvedDependencies: [{ digest: { gitCommit: test.base } }],
          },
        },
      }),
    ).toString("base64")
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json")
      response.end(
        JSON.stringify({
          attestations: [{ bundle: { dsseEnvelope: { payload: statement } } }],
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    servers.push({ close: () => server.close() })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("no test server address")
    test.responses[
      "view @alvarolorentedev/opencode-taskfeed@0.10.2 version gitHead dist.integrity dist.attestations --json"
    ] = {
      stdout: JSON.stringify({
        version: "0.10.2",
        "dist.attestations": { url: `http://127.0.0.1:${address.port}/attestation` },
      }),
    }

    const result = await candidate(test)

    expect(result.stdout).toContain("version=0.10.2")
    expect(readFileSync(test.githubEnv, "utf8")).toContain(`SOURCE_SHA=${test.base}`)
    expect(git(test.directory, "rev-parse", "HEAD")).toBe(test.base)
  })

  it("fails closed instead of rebuilding a published version from a newer main tip", async () => {
    const test = fixture()

    await expect(candidate(test)).rejects.toThrow(/no immutable tag or provenance/u)

    expect(git(test.directory, "rev-parse", "HEAD")).toBe(test.head)
    expect(JSON.parse(readFileSync(path.join(test.directory, "package.json"), "utf8")).version).toBe("0.10.1")
  })

  it("rejects disagreeing tag and registry source records", async () => {
    const test = fixture()
    git(test.directory, "tag", "-a", "v0.10.2", "-m", "Release 0.10.2", test.base)
    test.responses[
      "view @alvarolorentedev/opencode-taskfeed@0.10.2 version gitHead dist.integrity dist.attestations --json"
    ] = { stdout: JSON.stringify({ version: "0.10.2", gitHead: test.head }) }

    await expect(candidate(test)).rejects.toThrow(/disagreeing source records/u)
    expect(git(test.directory, "rev-parse", "HEAD")).toBe(test.head)
  })

  it("does not recover when the tagged source is not an ancestor of main", async () => {
    const test = fixture()
    git(test.directory, "checkout", "-q", "-b", "elsewhere", test.base)
    const orphan = commit(test.directory, { "src/index.ts": "export const value = 3\n" }, "orphan")
    git(test.directory, "tag", "-a", "v0.10.2", "-m", "Release 0.10.2", orphan)
    git(test.directory, "checkout", "-q", "main")

    await expect(candidate(test)).rejects.toThrow(/is not on/u)
    expect(git(test.directory, "rev-parse", "HEAD")).toBe(test.head)
  })

  it("recognizes a rerun of a version already tagged at HEAD", async () => {
    const test = fixture()
    git(test.directory, "tag", "-a", "v0.10.2", "-m", "Release 0.10.2", test.head)

    const result = await candidate(test)

    expect(result.stdout).toContain("follow_up=false")
    expect(git(test.directory, "rev-parse", "HEAD")).toBe(test.head)
  })

  it("rejects a conflicting tag before invoking npm publish", async () => {
    const test = fixture()
    git(test.directory, "tag", "-a", "v0.10.1", "-m", "Release 0.10.1", test.base)
    const tarball = path.join(test.directory, "artifact.tgz")
    const bytes = Buffer.from("artifact")
    writeFileSync(tarball, bytes)
    const log = path.join(test.scratch, "npm.log")
    writeFileSync(log, "")

    await expect(
      run(process.execPath, [releaseScript, "publish", tarball, "--integrity", tarballIntegrity(bytes), "--sha", test.head], {
        cwd: test.directory,
        env: test.env,
        timeout: 60_000,
      }),
    ).rejects.toThrow(/Tag v0\.10\.1 does not point at .*; refusing to publish/u)
    expect(readFileSync(log, "utf8")).toBe("")
  })

  it("publishes the exact tarball with provenance pointing at the released source", async () => {
    const test = fixture()
    const pkg = { name: "@alvarolorentedev/opencode-taskfeed", version: "0.10.2" }
    writeFileSync(path.join(test.directory, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`)
    writeFileSync(path.join(test.directory, "src", "version.ts"), 'export const PLUGIN_VERSION = "0.10.2"\n')
    const tarball = path.join(test.directory, "artifact.tgz")
    writeFileSync(tarball, "artifact")
    const integrity = tarballIntegrity(readFileSync(tarball))
    const source = "0123456789abcdef0123456789abcdef01234567"
    const statement = Buffer.from(
      JSON.stringify({
        predicateType: "https://slsa.dev/provenance/v1",
        predicate: {
          buildDefinition: {
            externalParameters: {
              workflow: {
                repository: "https://github.com/alvarolorentedev/opencode-taskfeed",
                path: ".github/workflows/release.yml",
              },
            },
            resolvedDependencies: [{ digest: { gitCommit: source } }],
          },
        },
      }),
    ).toString("base64")
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ attestations: [{ bundle: { dsseEnvelope: { payload: statement } } }] }))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    servers.push({ close: () => server.close() })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("no test server address")
    const tagsKey = "view @alvarolorentedev/opencode-taskfeed dist-tags --json"
    const publishedKey =
      "view @alvarolorentedev/opencode-taskfeed@0.10.2 version gitHead dist.integrity dist.attestations --json"
    test.responses = {
      "view @alvarolorentedev/opencode-taskfeed version": { stdout: "0.10.2\n" },
      "view @alvarolorentedev/opencode-taskfeed@0.10.2 version": {
        stderr: "npm error code E404\nnpm error 404 Not Found\n",
        code: 1,
      },
      [tagsKey]: [
        { stdout: JSON.stringify({ next: "0.10.1", latest: "0.10.1" }) },
        { stdout: JSON.stringify({ next: "0.10.2", latest: "0.10.1" }) },
      ],
      [`publish ${tarball} --provenance --access public --tag next`]: { stdout: "ok\n" },
      [publishedKey]: {
        stdout: JSON.stringify({
          version: "0.10.2",
          "dist.integrity": integrity,
          "dist.attestations": { url: `http://127.0.0.1:${address.port}/attestation` },
        }),
      },
    }

    writeResponses(test)
    const result = await run(
      process.execPath,
      [releaseScript, "publish", tarball, "--integrity", integrity, "--sha", source],
      { cwd: test.directory, env: test.env, timeout: 60_000 },
    )

    expect(result.stdout).toContain("version=0.10.2")
    const calls = readFileSync(path.join(test.scratch, "npm.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { key: string; sha: string | null })
    const publishCall = calls.find((call) => call.key.startsWith("publish "))
    expect(publishCall?.sha).toBe(source)
  })

  it("fails when newer package-affecting merges remain unreleased", async () => {
    const test = fixture()

    await expect(assertion(test, test.base)).rejects.toThrow(/still has package-affecting changes/u)
    await expect(assertion(test, test.head)).resolves.toBeTruthy()

    // A trailing docs-only commit does not need its own release.
    commit(test.directory, { "docs/notes.md": "notes\n" }, "docs")
    await expect(assertion(test, test.head)).resolves.toBeTruthy()
  })

  it("checks completeness against newest main, not the detached recovery source", async () => {
    const test = fixture()
    git(test.directory, "tag", "-a", "v0.10.2", "-m", "Release 0.10.2", test.base)
    git(test.directory, "update-ref", "refs/remotes/origin/main", test.head)

    const recovered = await candidate(test)

    expect(recovered.stdout).toContain("follow_up=true")
    expect(git(test.directory, "rev-parse", "HEAD")).toBe(test.base)
    // A green recovery run must not hide the newer package-affecting merge.
    await expect(assertion(test, test.base)).rejects.toThrow(/still has package-affecting changes/u)
    await expect(assertion(test, test.base, ["--main", test.base])).resolves.toBeTruthy()
  })
})
