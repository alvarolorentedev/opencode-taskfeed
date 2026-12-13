import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGE_NAME = "@alvarolorentedev/opencode-taskfeed"
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u

export type DistTag = "next" | "latest"
export type ReleaseChannel = "candidate" | "stable"
export type Bump = "patch" | "minor" | "major"

export interface ReleaseInfo {
  version: string
  distTag: DistTag
  prerelease: boolean
}

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

export interface RegistryResult {
  code: number
  stdout: string
  stderr: string
}

export type RegistryState = "found" | "missing" | "error"
export type PublicationDecision = "publish" | "skip" | "bootstrap" | "error"
export type CandidateDecision = "publish" | "skip" | "error"
export type PromotionDecision = "promote" | "current" | "downgrade" | "invalid"
export type SourceDecision = "current" | "forward" | "stale" | "unverified"
export type PromotionIdentityDecision = "match" | "invalid" | "mismatch" | "unverified"
export type ReleaseStatusDecision = "stable" | "prerelease" | "error"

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

export function parseVersion(version: string): ParsedVersion {
  const match = SEMVER.exec(version)
  if (!match) throw new Error(`Invalid semantic version: ${version}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  }
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index++) {
    const leftPart = left.prerelease[index]
    const rightPart = right.prerelease[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    if (leftPart === rightPart) continue
    const leftNumeric = /^\d+$/u.test(leftPart)
    const rightNumeric = /^\d+$/u.test(rightPart)
    if (leftNumeric && rightNumeric) return Number(leftPart) > Number(rightPart) ? 1 : -1
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return leftPart > rightPart ? 1 : -1
  }
  return 0
}

export function bumpVersion(version: string, bump: Bump): string {
  const parsed = parseVersion(version)
  if (bump === "major") return `${parsed.major + 1}.0.0`
  if (bump === "minor") return `${parsed.major}.${parsed.minor + 1}.0`
  if (parsed.prerelease.length > 0) return `${parsed.major}.${parsed.minor}.${parsed.patch}`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

export function nextCandidateVersion(baseVersion: string, knownVersions: string[], bump: Bump = "patch"): string {
  let highest: string | undefined
  for (const candidate of knownVersions) {
    if (SEMVER.test(candidate) && (!highest || compareVersions(candidate, highest) > 0)) highest = candidate
  }
  // A committed package.json bump is the candidate; otherwise move past every
  // tagged and published version so next can never move backwards.
  if (!highest || compareVersions(baseVersion, highest) > 0) return baseVersion
  return bumpVersion(highest, bump)
}

// The dist-tag and GitHub prerelease status come from the delivery channel,
// never from a SemVer suffix. Historical prerelease versions stay valid.
export function versionInfo(version: string, channel: ReleaseChannel = "candidate"): ReleaseInfo {
  if (!SEMVER.test(version)) throw new Error(`Invalid semantic version: ${version}`)
  return {
    version,
    distTag: channel === "candidate" ? "next" : "latest",
    prerelease: channel === "candidate",
  }
}

export function releaseInfo(
  tag: string,
  packageVersion: string,
  runtimeVersion: string,
  channel: ReleaseChannel = "candidate",
): ReleaseInfo {
  if (!tag.startsWith("v")) throw new Error(`Release tag must start with v: ${tag}`)
  const info = versionInfo(tag.slice(1), channel)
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

export function applyVersion(version: string, directory = root, source?: string): void {
  parseVersion(version)
  const packagePath = path.join(directory, "package.json")
  const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as Record<string, unknown>
  manifest.version = version
  // npm publish from a tarball does not add gitHead, so record the validated
  // source identity in the packed manifest before publication.
  if (source) manifest.gitHead = source
  writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`)
  const runtimePath = path.join(directory, "src", "version.ts")
  const runtime = readFileSync(runtimePath, "utf8")
  if (!/export const PLUGIN_VERSION = "[^"]+"/u.test(runtime)) {
    throw new Error("src/version.ts has no PLUGIN_VERSION")
  }
  writeFileSync(runtimePath, runtime.replace(/export const PLUGIN_VERSION = "[^"]+"/u, `export const PLUGIN_VERSION = "${version}"`))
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

export function candidatePublicationDecision(input: {
  versionLookup: RegistryState
  sourceSha?: string
  publishedGitHead?: string
  integrity?: string
  publishedIntegrity?: string
}): CandidateDecision {
  if (input.versionLookup === "error") return "error"
  if (input.versionLookup === "missing") return "publish"
  if (!input.sourceSha || !input.publishedGitHead || !input.integrity || !input.publishedIntegrity) return "error"
  if (input.publishedGitHead !== input.sourceSha) return "error"
  return input.publishedIntegrity === input.integrity ? "skip" : "error"
}

// A candidate may only move next forward. Metadata-only recovery of an
// already published version is handled before this check and writes no npm data.
export function sourceRollbackDecision(input: {
  publishedSource?: string
  candidateSource?: string
  containsPublished?: boolean
}): SourceDecision {
  if (!input.publishedSource) return "current"
  if (!input.candidateSource) return "unverified"
  if (input.candidateSource === input.publishedSource) return "current"
  if (input.containsPublished === undefined) return "unverified"
  return input.containsPublished ? "forward" : "stale"
}

export function promotionIdentityDecision(input: {
  releaseSource?: string
  releaseIntegrity?: string
  tagSource?: string
  registryGitHead?: string
  registryIntegrity?: string
}): PromotionIdentityDecision {
  if (!input.releaseSource || !input.releaseIntegrity) return "invalid"
  if (!input.tagSource || !input.registryGitHead || !input.registryIntegrity) return "unverified"
  if (input.tagSource !== input.releaseSource || input.registryGitHead !== input.releaseSource) return "mismatch"
  return input.registryIntegrity === input.releaseIntegrity ? "match" : "mismatch"
}

export function promotionDecision(input: { version: string; latest?: string }): PromotionDecision {
  if (!SEMVER.test(input.version) || input.version.includes("-")) return "invalid"
  if (!input.latest) return "promote"
  const comparison = compareVersions(input.version, input.latest)
  if (comparison > 0) return "promote"
  return comparison === 0 ? "current" : "downgrade"
}

// Recreating missing release metadata must not re-mark the version already on
// latest as a prerelease.
export function releaseStatusDecision(input: {
  latestState: RegistryState
  latest?: string
  version: string
}): ReleaseStatusDecision {
  if (input.latestState === "error") return "error"
  return input.latestState === "found" && input.latest === input.version ? "stable" : "prerelease"
}

export function isBookkeepingCommit(message: string): boolean {
  return message.includes("[skip release]")
}

export function npmSupportsDistTags(version: string): boolean {
  const [major, minor] = version.trim().split(".").map(Number)
  if (major === undefined || minor === undefined) return false
  return (major === 11 && minor >= 21) || (major === 12 && minor >= 2) || major > 12
}

export function parseReleaseNotes(body: string): { source: string; integrity: string } | undefined {
  const source = /^Source commit: ([0-9a-f]{7,40})$/mu.exec(body)?.[1]
  const integrity = /^Registry integrity: (sha512-[A-Za-z0-9+/=]+)$/mu.exec(body)?.[1]
  return source && integrity ? { source, integrity } : undefined
}

function run(command: string, args: string[], options: { inherit?: boolean } = {}): RegistryResult {
  try {
    const stdout = execFileSync(command, args, {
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
      stderr: failure.stderr ?? failure.message ?? `${command} failed`,
    }
  }
}

function npm(args: string[], options: { inherit?: boolean } = {}): RegistryResult {
  return run("npm", args, options)
}

function npmLookup(args: string[]): { state: RegistryState; value: string } {
  const result = npm(args)
  return { state: registryState(result), value: result.stdout.trim() }
}

function fail(message: string): never {
  console.error(`release: ${message}`)
  process.exit(1)
}

function parseBump(value: string): Bump {
  if (value === "patch" || value === "minor" || value === "major") return value
  fail(`Unknown version bump: ${value}. Use patch, minor or major.`)
}

function publishedVersions(): string[] {
  const result = npm(["view", PACKAGE_NAME, "versions", "--json"])
  const state = registryState(result)
  if (state === "missing") return []
  if (state === "error") fail(`npm version lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  const parsed = JSON.parse(result.stdout) as unknown
  const values = Array.isArray(parsed) ? parsed : [parsed]
  return values.filter((value): value is string => typeof value === "string" && SEMVER.test(value))
}

function taggedVersions(): string[] {
  const result = run("git", ["tag", "--list", "v*"])
  if (result.code !== 0) fail(`git tag lookup failed: ${result.stderr.trim()}`)
  return result.stdout
    .split("\n")
    .map((line) => line.trim().replace(/^v/u, ""))
    .filter((value) => value.length > 0 && SEMVER.test(value))
}

function planCandidate(bump: Bump, requested?: string): void {
  const source = process.env.SOURCE_SHA ?? ""
  const published = publishedVersions()
  const known = [...taggedVersions(), ...published]
  const base = readPackageVersion()
  let version: string
  if (requested) {
    if (!SEMVER.test(requested)) fail(`Invalid semantic version: ${requested}`)
    version = requested
  } else {
    const next = npmLookup(["view", PACKAGE_NAME, "dist-tags.next"])
    const nextGitHead =
      next.state === "found" && next.value ? npmLookup(["view", `${PACKAGE_NAME}@${next.value}`, "gitHead"]) : undefined
    // A queued or rerun workflow can find its own source already published to
    // next; reuse that version so it only completes metadata, not a new release.
    version =
      source && next.state === "found" && nextGitHead?.state === "found" && nextGitHead.value === source
        ? next.value
        : nextCandidateVersion(base, known, bump)
  }
  const highest = known.reduce<string | undefined>(
    (current, value) => (!current || compareVersions(value, current) > 0 ? value : current),
    undefined,
  )
  if (published.includes(version)) {
    const gitHead = npmLookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"])
    if (!source || gitHead.state !== "found" || gitHead.value !== source) {
      fail(
        `${PACKAGE_NAME}@${version} already exists from ${gitHead.value || "an unknown source"}, not ${source || "<unset source>"}.`,
      )
    }
    console.log("published=true")
  } else if (highest && compareVersions(version, highest) <= 0) {
    fail(`Candidate ${version} is not newer than ${highest}; refusing to move next backwards.`)
  } else {
    console.log("published=false")
  }
  console.log(`version=${version}`)
}

function publishCandidate(tarball: string, sourceSha: string, integrity: string): void {
  const version = readPackageVersion()
  if (readRuntimeVersion() !== version) {
    fail(`package.json version ${version} does not match src/version.ts version ${readRuntimeVersion()}`)
  }
  versionInfo(version)
  if (!sourceSha) fail("A source commit SHA is required to publish a candidate.")
  if (!tarball || !existsSync(tarball)) fail(`A verified candidate tarball is required: ${tarball || "<missing>"}`)
  if (!integrity) fail("The verified tarball integrity is required before publishing.")
  const packageLookup = registryState(npm(["view", PACKAGE_NAME, "version"]))
  if (packageLookup === "missing") {
    fail(
      `${PACKAGE_NAME} is not on npm yet. Bootstrap the first version once with:\n` +
        "  npm publish --access public --tag next\n" +
        "Then configure the trusted publisher documented in docs/development.md.",
    )
  }
  if (packageLookup === "error") fail(`npm package lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  const latestBefore = npmLookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latestBefore.state === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  const next = npmLookup(["view", PACKAGE_NAME, "dist-tags.next"])
  if (next.state === "error") fail(`npm next lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  const versionLookup = registryState(npm(["view", `${PACKAGE_NAME}@${version}`, "version"]))
  const publishedGitHead =
    versionLookup === "found" ? npmLookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"]).value : ""
  const publishedIntegrity =
    versionLookup === "found" ? npmLookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"]).value : ""
  const decision = candidatePublicationDecision({
    versionLookup,
    sourceSha,
    publishedGitHead,
    integrity,
    publishedIntegrity,
  })
  if (decision === "error") {
    fail(`${PACKAGE_NAME}@${version} already exists with a different source or tarball; refusing to overwrite or republish it.`)
  }
  if (decision === "skip") {
    // An already published version only repairs tag/release metadata, so it may
    // sit below next; a new publication must still move next forward.
    console.log(`${PACKAGE_NAME}@${version} is already published from ${sourceSha}; skipping publication.`)
  } else {
    if (next.value && compareVersions(version, next.value) < 0) {
      fail(`${PACKAGE_NAME}@${version} is lower than the current next tag ${next.value}; refusing to move next backwards.`)
    }
    if (next.value) {
      const nextGitHead = npmLookup(["view", `${PACKAGE_NAME}@${next.value}`, "gitHead"])
      if (nextGitHead.state !== "found" || !nextGitHead.value) {
        fail(`Cannot verify the source of the current next tag ${next.value}; refusing to publish.`)
      }
      const sourceDecision = sourceRollbackDecision({
        publishedSource: nextGitHead.value,
        candidateSource: sourceSha,
        containsPublished:
          nextGitHead.value === sourceSha
            ? undefined
            : run("git", ["merge-base", "--is-ancestor", nextGitHead.value, sourceSha]).code === 0,
      })
      if (sourceDecision === "unverified" || sourceDecision === "stale") {
        fail(`${sourceSha} is not a descendant of the source already on next (${nextGitHead.value}); refusing to move next backwards.`)
      }
    }
    console.log(`Publishing ${PACKAGE_NAME}@${version} to next.`)
    const result = npm(["publish", tarball, "--tag", "next", "--provenance", "--access", "public"], { inherit: true })
    if (result.code !== 0) fail(`npm publish failed for ${PACKAGE_NAME}@${version}.`)
  }
  const published = npmLookup(["view", `${PACKAGE_NAME}@${version}`, "version"])
  if (published.state !== "found") fail(`npm did not report ${PACKAGE_NAME}@${version} after publication.`)
  const gitHead = npmLookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"])
  if (gitHead.state !== "found" || gitHead.value !== sourceSha) {
    fail(`${PACKAGE_NAME}@${version} was published from ${gitHead.value || "an unknown source"}, not ${sourceSha}.`)
  }
  const registryIntegrity = npmLookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"])
  if (registryIntegrity.state !== "found" || registryIntegrity.value !== integrity) {
    fail(`Registry integrity for ${PACKAGE_NAME}@${version} does not match the verified tarball.`)
  }
  const latestAfter = npmLookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latestAfter.state === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  if ((latestBefore.value || "") !== (latestAfter.value || "")) {
    fail(`latest moved from ${latestBefore.value || "<unset>"} to ${latestAfter.value || "<unset>"}; a candidate must not move latest.`)
  }
  console.log(`next=${version}`)
  console.log(`latest=${latestAfter.value || "<unset>"}`)
}

function promoteCheck(version: string): void {
  const info = versionInfo(version, "stable")
  if (info.prerelease) fail("Promotion requires a stable version without a prerelease suffix.")
  const npmVersion = npm(["--version"])
  if (npmVersion.code !== 0 || !npmSupportsDistTags(npmVersion.stdout)) {
    fail(`npm ${npmVersion.stdout.trim() || "<unknown>"} cannot perform OIDC dist-tag operations; use npm 11.21+ or 12.2+.`)
  }
  const metadata = parseReleaseNotes(process.env.RELEASE_BODY ?? "")
  if (!metadata) fail("The GitHub release does not record a source commit and registry integrity.")
  const packageLookup = registryState(npm(["view", PACKAGE_NAME, "version"]))
  if (packageLookup !== "found") fail(`${PACKAGE_NAME} is not published or the registry lookup failed.`)
  const latest = npmLookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latest.state === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  const decision = promotionDecision({ version, latest: latest.value || undefined })
  if (decision === "invalid") fail(`${version} is not a stable semantic version.`)
  if (decision === "downgrade") {
    fail(`${version} is lower than current latest ${latest.value}; a downgrade requires separate explicit authorization.`)
  }
  const versionLookup = registryState(npm(["view", `${PACKAGE_NAME}@${version}`, "version"]))
  if (versionLookup === "missing") fail(`${PACKAGE_NAME}@${version} is not published.`)
  if (versionLookup === "error") fail(`npm version lookup failed for ${PACKAGE_NAME}@${version}.`)
  const tag = run("git", ["rev-list", "-n", "1", `refs/tags/v${version}`])
  if (tag.code !== 0) fail(`The release tag v${version} is missing; refusing to promote.`)
  const gitHead = npmLookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"])
  const integrity = npmLookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"])
  const identity = promotionIdentityDecision({
    releaseSource: metadata.source,
    releaseIntegrity: metadata.integrity,
    tagSource: tag.stdout.trim(),
    registryGitHead: gitHead.state === "found" ? gitHead.value : undefined,
    registryIntegrity: integrity.state === "found" ? integrity.value : undefined,
  })
  if (identity === "unverified") fail(`Cannot verify the tag and registry identity for ${PACKAGE_NAME}@${version}.`)
  if (identity !== "match") {
    fail(`Release tag v${version}, source and tarball identity do not match the recorded candidate.`)
  }
  const next = npmLookup(["view", PACKAGE_NAME, "dist-tags.next"])
  if (next.state === "error") fail(`npm next lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  console.log(`decision=${decision}`)
  console.log(`next=${next.value}`)
}

function verifyPromotion(version: string, expectedNext: string): void {
  const latest = npmLookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latest.state !== "found" || latest.value !== version) {
    fail(`latest is ${latest.value || "<unset>"}, not ${version}.`)
  }
  const next = npmLookup(["view", PACKAGE_NAME, "dist-tags.next"])
  if (next.state === "error") fail(`npm next lookup failed for ${PACKAGE_NAME}; check connectivity and the registry.`)
  if ((next.value || "") !== (expectedNext || "")) {
    fail(`next moved from ${expectedNext || "<unset>"} to ${next.value || "<unset>"}; promotion must not change next.`)
  }
  console.log(`latest=${version}`)
  console.log(`next=${next.value || "<unset>"}`)
}

function releaseStatus(version: string): void {
  versionInfo(version)
  const latest = npmLookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  const decision = releaseStatusDecision({ latestState: latest.state, latest: latest.value, version })
  if (decision === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}; refusing to create release metadata.`)
  console.log(`stable=${decision === "stable"}`)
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
  if (command === "plan-candidate") {
    planCandidate(parseBump(process.argv[3] ?? "patch"), process.argv[4]?.trim() || undefined)
    return
  }
  if (command === "apply-version") {
    const version = process.argv[3] ?? ""
    applyVersion(version, root, process.env.SOURCE_SHA?.trim() || undefined)
    console.log(`release: set package and runtime versions to ${version}`)
    return
  }
  if (command === "publish-candidate") {
    publishCandidate(process.argv[3] ?? "", process.argv[4] ?? "", process.argv[5] ?? "")
    return
  }
  if (command === "promote-check") {
    promoteCheck(process.argv[3] ?? process.env.VERSION ?? "")
    return
  }
  if (command === "verify-promotion") {
    verifyPromotion(process.argv[3] ?? "", process.argv[4] ?? "")
    return
  }
  if (command === "release-status") {
    releaseStatus(process.argv[3] ?? "")
    return
  }
  fail(
    "usage: release.ts check-version | info <tag> | plan-candidate <bump> [version] | apply-version <version> | " +
      "publish-candidate <tarball> <source-sha> <integrity> | promote-check <version> | verify-promotion <version> <next> | " +
      "release-status <version>",
  )
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  try {
    main()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
