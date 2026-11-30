import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGE_NAME = "@alvarolorentedev/opencode-taskfeed"
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u

export interface ReleaseInfo {
  version: string
  distTag: "next" | "latest"
  prerelease: boolean
}

export interface RegistryResult {
  code: number
  stdout: string
  stderr: string
}

export type RegistryState = "found" | "missing" | "error"
export type PublicationDecision = "publish" | "skip" | "bootstrap" | "error"

export function readPackageVersion(directory = root): string {
  const source = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as { version?: unknown }
  if (typeof source.version !== "string") throw new Error("package.json has no version")
  return source.version
}

export function readRuntimeVersion(directory = root): string {
  const source = readFileSync(path.join(directory, "src", "version.ts"), "utf8")
  const match = /export const PLUGIN_VERSION = "([^"]+)"/u.exec(source)
  if (!match?.[1]) throw new Error("src/version.ts has no PLUGIN_VERSION")
  return match[1]
}

export function versionInfo(version: string): ReleaseInfo {
  if (!SEMVER.test(version)) throw new Error(`Invalid semantic version: ${version}`)
  const prerelease = version.includes("-")
  return { version, distTag: prerelease ? "next" : "latest", prerelease }
}

export function releaseInfo(tag: string, packageVersion: string, runtimeVersion: string): ReleaseInfo {
  if (!tag.startsWith("v")) throw new Error(`Release tag must start with v: ${tag}`)
  const info = versionInfo(tag.slice(1))
  if (info.version !== packageVersion) {
    throw new Error(`Tag ${tag} does not match package.json version ${packageVersion}`)
  }
  if (info.version !== runtimeVersion) {
    throw new Error(`Tag ${tag} does not match src/version.ts version ${runtimeVersion}`)
  }
  return info
}

export function assertConsistentVersions(directory = root): ReleaseInfo {
  const info = versionInfo(readPackageVersion(directory))
  const runtime = readRuntimeVersion(directory)
  if (info.version !== runtime) {
    throw new Error(`package.json version ${info.version} does not match src/version.ts version ${runtime}`)
  }
  return info
}

export function registryState(result: RegistryResult): RegistryState {
  if (result.code === 0) return "found"
  const output = `${result.stdout}\n${result.stderr}`
  if (/\bE404\b|404 Not Found|is not in this registry/iu.test(output)) return "missing"
  return "error"
}

export function decidePublication(input: {
  packageLookup: RegistryState
  versionLookup: RegistryState
}): PublicationDecision {
  if (input.packageLookup === "error") return "error"
  if (input.packageLookup === "missing") return "bootstrap"
  if (input.versionLookup === "found") return "skip"
  if (input.versionLookup === "missing") return "publish"
  return "error"
}

function npm(args: string[], options: { inherit?: boolean } = {}): RegistryResult {
  try {
    const stdout = execFileSync("npm", args, {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    })
    return { code: 0, stdout: `${stdout ?? ""}`, stderr: "" }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string; message?: string }
    return {
      code: failure.status ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? "npm failed",
    }
  }
}

function fail(message: string): never {
  console.error(`release: ${message}`)
  process.exit(1)
}

function publish(): void {
  const info = releaseInfo(
    process.env.GITHUB_REF_NAME ?? process.argv[3] ?? "",
    readPackageVersion(),
    readRuntimeVersion(),
  )
  const packageLookup = registryState(npm(["view", PACKAGE_NAME, "version"]))
  if (packageLookup === "missing") {
    const tag = info.distTag
    fail(
      `${PACKAGE_NAME} is not on npm yet. Bootstrap the first version once:\n` +
        `  npm login\n` +
        `  npm publish --access public --tag ${tag}\n` +
        `Then configure the trusted publisher documented in docs/development.md.`,
    )
  }
  if (packageLookup === "error") {
    fail(`npm package lookup failed for ${PACKAGE_NAME}; check authentication, connectivity and the registry.`)
  }
  const versionLookup = registryState(npm(["view", `${PACKAGE_NAME}@${info.version}`, "version"]))
  const decision = decidePublication({ packageLookup, versionLookup })
  if (decision === "error") {
    fail(`npm version lookup failed for ${PACKAGE_NAME}@${info.version}; check authentication, connectivity and the registry.`)
  }
  if (decision === "skip") {
    const expectedSHA = process.env.GITHUB_SHA
    if (expectedSHA) {
      const gitHead = npm(["view", `${PACKAGE_NAME}@${info.version}`, "gitHead"])
      if (gitHead.code === 0 && gitHead.stdout.trim() && gitHead.stdout.trim() !== expectedSHA) {
        fail(
          `${PACKAGE_NAME}@${info.version} already exists at ${gitHead.stdout.trim()}, not ${expectedSHA}. ` +
            `Tag a new version instead of moving ${process.env.GITHUB_REF_NAME ?? "the tag"}.`,
        )
      }
    }
    console.log(`${PACKAGE_NAME}@${info.version} is already published; skipping publish.`)
    console.log("OIDC publication was skipped; this run does not validate trusted publishing.")
    return
  }
  console.log(`Publishing ${PACKAGE_NAME}@${info.version} with dist-tag ${info.distTag}.`)
  const result = npm(["publish", "--provenance", "--access", "public", "--tag", info.distTag], { inherit: true })
  if (result.code !== 0) fail(`npm publish failed for ${PACKAGE_NAME}@${info.version}.`)
}

function main(): void {
  const command = process.argv[2]
  if (command === "check-version") {
    const info = assertConsistentVersions()
    console.log(`release: package and runtime versions match at ${info.version}`)
    return
  }
  if (command === "info") {
    const tag = process.argv[3] ?? process.env.GITHUB_REF_NAME ?? ""
    const info = releaseInfo(tag, readPackageVersion(), readRuntimeVersion())
    console.log(`version=${info.version}`)
    console.log(`dist_tag=${info.distTag}`)
    console.log(`prerelease=${info.prerelease}`)
    return
  }
  if (command === "publish") {
    publish()
    return
  }
  fail("usage: release.ts check-version | info <tag> | publish [tag]")
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  try {
    main()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
