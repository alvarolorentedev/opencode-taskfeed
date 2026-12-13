import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import semver from "semver"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGE_NAME = "@alvarolorentedev/opencode-taskfeed"
const RELEASE_DIR = path.join(root, "dist", "release")
const CANDIDATE_FILE = path.join(RELEASE_DIR, "candidate.json")

export interface RegistryResult {
  code: number
  stdout: string
  stderr: string
}

export interface CandidateMetadata {
  version: string
  source: string
  integrity: string
}

export type RegistryState = "found" | "missing" | "error"
export type PromotionDecision = "promote" | "current" | "downgrade" | "invalid"
export type PromotionIdentityDecision = "match" | "invalid" | "mismatch" | "unverified"
export type PublicationDecision = "publish" | "existing" | "error"
export type PublicationOutcome = "verified" | "pending" | "error"
export type RecoveryDecision = "resume" | "published" | "invalid"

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

export function assertConsistentVersions(directory = root): string {
  const packageVersion = readPackageVersion(directory)
  const runtimeVersion = readRuntimeVersion(directory)
  if (!semver.valid(packageVersion)) throw new Error(`Invalid package.json version: ${packageVersion}`)
  if (packageVersion !== runtimeVersion) {
    throw new Error(`package.json version ${packageVersion} does not match src/version.ts version ${runtimeVersion}`)
  }
  return packageVersion
}

// The npm plugin writes package.json during prepare; this keeps the runtime
// version and the published source identity in the same tested tarball.
export function syncVersion(version: string, source: string, directory = root): void {
  if (!semver.valid(version)) throw new Error(`Invalid semantic version: ${version}`)
  const packagePath = path.join(directory, "package.json")
  const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as Record<string, unknown>
  manifest.version = version
  manifest.gitHead = source
  writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`)
  const runtimePath = path.join(directory, "src", "version.ts")
  const runtime = readFileSync(runtimePath, "utf8")
  writeFileSync(runtimePath, runtime.replace(/export const PLUGIN_VERSION = "[^"]+"/u, `export const PLUGIN_VERSION = "${version}"`))
}

export function tarballIntegrity(file: string): string {
  return `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`
}

export function registryState(result: RegistryResult): RegistryState {
  if (result.code === 0) return "found"
  const output = `${result.stdout}\n${result.stderr}`
  if (/\bE404\b|404 Not Found|is not in this registry/iu.test(output)) return "missing"
  return "error"
}

// An already published version may only be reused when it has the same source
// and tarball bytes; npm versions are immutable, so a mismatch needs a human.
export function candidateDecision(input: {
  versionLookup: RegistryState
  source?: string
  gitHead?: string
  integrity?: string
  publishedIntegrity?: string
}): PublicationDecision {
  if (input.versionLookup === "error") return "error"
  if (input.versionLookup === "missing") return "publish"
  if (!input.source || !input.gitHead || !input.integrity || !input.publishedIntegrity) return "error"
  if (input.gitHead !== input.source) return "error"
  return input.publishedIntegrity === input.integrity ? "existing" : "error"
}

// npm can accept a publish before its metadata is readable. Acceptance is not
// availability, and an accepted publish must never be retried.
export function publicationOutcome(input: {
  versionLookup: RegistryState
  accepted: boolean
  source?: string
  gitHead?: string
  integrity?: string
  publishedIntegrity?: string
}): PublicationOutcome {
  if (input.versionLookup === "found") {
    return candidateDecision(input) === "existing" ? "verified" : "error"
  }
  if (input.accepted) return "pending"
  return "error"
}

// semantic-release pushes the tag and creates the draft release with the
// tested tarball before npm publishes, so an interrupted publish is resumed
// from those recorded bytes: an accepted version is never republished.
export function recoveryDecision(input: {
  versionLookup: RegistryState
  source?: string
  integrity?: string
  recordedSource?: string
  recordedIntegrity?: string
  gitHead?: string
  publishedIntegrity?: string
}): RecoveryDecision {
  if (!input.source || !input.integrity) return "invalid"
  if (input.recordedSource && input.recordedSource !== input.source) return "invalid"
  if (input.recordedIntegrity && input.recordedIntegrity !== input.integrity) return "invalid"
  if (input.versionLookup === "missing") return "resume"
  if (input.versionLookup !== "found") return "invalid"
  return input.gitHead === input.source && input.publishedIntegrity === input.integrity ? "published" : "invalid"
}

export function promotionDecision(input: { version: string; latest?: string }): PromotionDecision {
  if (semver.valid(input.version) !== input.version || semver.prerelease(input.version)) return "invalid"
  if (!input.latest) return "promote"
  const comparison = semver.compare(input.version, input.latest)
  if (comparison > 0) return "promote"
  return comparison === 0 ? "current" : "downgrade"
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

export function parseReleaseNotes(body: string): { source: string; integrity: string } | undefined {
  const source = /^Source commit: ([0-9a-f]{7,40})$/mu.exec(body)?.[1]
  const integrity = /^Registry integrity: (sha512-[A-Za-z0-9+/=]+)$/mu.exec(body)?.[1]
  return source && integrity ? { source, integrity } : undefined
}

// Recovery edits notes in place, so an interrupted run must not duplicate them.
export function mergeReleaseMetadata(body: string, metadata: CandidateMetadata): string {
  const missing = [`Source commit: ${metadata.source}`, `Registry integrity: ${metadata.integrity}`].filter(
    (line) => !body.includes(line),
  )
  return missing.length > 0 ? `${body.trimEnd()}\n\n${missing.join("\n")}\n` : body
}

function run(command: string, args: string[], options: { inherit?: boolean; env?: NodeJS.ProcessEnv } = {}): RegistryResult {
  try {
    const stdout = execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 180_000,
      env: options.env ? { ...process.env, ...options.env } : process.env,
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

function github(args: string[]): RegistryResult {
  return run("gh", args)
}

function npm(args: string[], options: { inherit?: boolean } = {}): RegistryResult {
  return run("npm", args, options)
}

function lookup(args: string[]): { state: RegistryState; value: string } {
  const result = npm(args)
  return { state: registryState(result), value: result.stdout.trim() }
}

function fail(message: string): never {
  console.error(`release: ${message}`)
  process.exit(1)
}

function sourceSha(): string {
  const result = run("git", ["rev-parse", "HEAD"])
  if (result.code !== 0) fail(`cannot resolve the source commit: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

function singleTarball(): string {
  if (!existsSync(RELEASE_DIR)) fail(`the packed release directory is missing: ${RELEASE_DIR}`)
  const files = readdirSync(RELEASE_DIR).filter((name) => name.endsWith(".tgz") && !name.startsWith("._"))
  if (files.length !== 1) fail(`expected exactly one packed tarball in ${RELEASE_DIR}, found ${files.length}`)
  return path.join(RELEASE_DIR, files[0]!)
}

function wait(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function writeCandidate(metadata: CandidateMetadata): void {
  mkdirSync(RELEASE_DIR, { recursive: true })
  writeFileSync(CANDIDATE_FILE, `${JSON.stringify(metadata, null, 2)}\n`)
}

function publishCandidate(version: string, source = sourceSha()): void {
  const current = assertConsistentVersions()
  if (current !== version) fail(`package.json version ${current} does not match the release version ${version}`)
  const tarball = singleTarball()
  const integrity = tarballIntegrity(tarball)
  const verified = run("bun", ["run", "verify:pack"], { inherit: true, env: { TASKFEED_PACK_TARBALL: tarball } })
  if (verified.code !== 0) fail("the packed artifact failed verify:pack; refusing to publish it.")

  const existing = lookup(["view", `${PACKAGE_NAME}@${version}`, "version"])
  const existingGitHead = existing.state === "found" ? lookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"]).value : ""
  const existingIntegrity =
    existing.state === "found" ? lookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"]).value : ""
  const decision = candidateDecision({
    versionLookup: existing.state,
    source,
    gitHead: existingGitHead,
    integrity,
    publishedIntegrity: existingIntegrity,
  })
  if (decision === "error") {
    fail(`${PACKAGE_NAME}@${version} already exists with a different source or tarball; refusing to republish it.`)
  }
  // Record the tested bytes before publishing: the tag is already pushed, so a
  // rejected publish must stay recoverable from the draft release and this file.
  const metadata = { version, source, integrity }
  writeCandidate(metadata)
  if (decision === "existing") {
    console.log(`${PACKAGE_NAME}@${version} is already published from ${source}; skipping publication.`)
    return
  }

  const next = lookup(["view", PACKAGE_NAME, "dist-tags.next"])
  if (next.state === "error") fail(`npm next lookup failed for ${PACKAGE_NAME}.`)
  if (next.value && semver.lt(version, next.value)) {
    fail(`${version} is lower than the current next tag ${next.value}; refusing to move next backwards.`)
  }
  const latestBefore = lookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latestBefore.state === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}.`)

  const published = npm(["publish", tarball, "--tag", "next", "--provenance", "--access", "public"], { inherit: true })
  const accepted = published.code === 0
  if (!accepted) console.error(`npm publish exited ${published.code}; checking whether the registry accepted it.`)

  let visible = lookup(["view", `${PACKAGE_NAME}@${version}`, "version"])
  for (let attempt = 0; attempt < 6 && visible.state === "missing"; attempt++) {
    wait(5_000)
    visible = lookup(["view", `${PACKAGE_NAME}@${version}`, "version"])
    if (!accepted && visible.state === "found") break
  }
  const gitHead = visible.state === "found" ? lookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"]).value : ""
  const publishedIntegrity =
    visible.state === "found" ? lookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"]).value : ""
  const outcome = publicationOutcome({
    versionLookup: visible.state,
    accepted,
    source,
    gitHead,
    integrity,
    publishedIntegrity,
  })
  if (outcome === "error") {
    fail(`npm did not confirm ${PACKAGE_NAME}@${version} from ${source}; refusing to report a successful publish.`)
  }
  if (outcome === "pending") {
    console.log(`${PACKAGE_NAME}@${version} was accepted by npm; registry metadata is not visible yet.`)
  } else {
    const latestAfter = lookup(["view", PACKAGE_NAME, "dist-tags.latest"])
    if (latestAfter.state === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}.`)
    if ((latestBefore.value || "") !== (latestAfter.value || "")) {
      fail(`latest moved from ${latestBefore.value || "<unset>"} to ${latestAfter.value || "<unset>"}; a candidate must not move latest.`)
    }
  }
  console.log(`next=${version}`)
}

// A new semantic-release run stops at the existing tag, so an interrupted
// publish is resumed from the tagged source and the draft release's tarball.
function recoverCandidate(version: string): void {
  if (!semver.valid(version) || semver.prerelease(version)) fail(`recovery needs an exact semantic version, not "${version}".`)
  const source = remoteRef(`refs/tags/v${version}`)
  if (!source) fail(`tag v${version} is missing; refusing to recover.`)
  const tarball = recordedTarball(version)
  const integrity = tarballIntegrity(tarball)
  const recorded = existsSync(CANDIDATE_FILE) ? (JSON.parse(readFileSync(CANDIDATE_FILE, "utf8")) as CandidateMetadata) : undefined
  const existing = lookup(["view", `${PACKAGE_NAME}@${version}`, "version"])
  const decision = recoveryDecision({
    versionLookup: existing.state,
    source,
    integrity,
    recordedSource: recorded?.source,
    recordedIntegrity: recorded?.integrity,
    gitHead: existing.state === "found" ? lookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"]).value : "",
    publishedIntegrity:
      existing.state === "found" ? lookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"]).value : "",
  })
  if (decision === "invalid") {
    fail(`${version} does not match tag v${version}, its tested tarball or the recorded candidate; refusing to recover.`)
  }
  // record-release needs the same identity to finish the metadata.
  writeCandidate({ version, source, integrity })
  if (decision === "published") {
    console.log(`${PACKAGE_NAME}@${version} is already published from ${source}; nothing to recover.`)
  } else {
    syncVersion(version, source)
    publishCandidate(version, source)
  }
  recordRelease()
}

// Recovery starts from a fresh checkout, so the tested bytes come from the
// draft release asset that the GitHub plugin uploaded before npm publish.
function recordedTarball(version: string): string {
  if (existsSync(RELEASE_DIR) && readdirSync(RELEASE_DIR).some((name) => name.endsWith(".tgz") && !name.startsWith("._"))) {
    return singleTarball()
  }
  const download = github(["release", "download", `v${version}`, "--pattern", "*.tgz", "--dir", RELEASE_DIR])
  if (download.code !== 0) fail(`cannot download the tested tarball of v${version}: ${download.stderr.trim()}`)
  return singleTarball()
}

function remoteRef(ref: string): string {
  const result = run("git", ["ls-remote", "origin", ref])
  return result.code === 0 ? (result.stdout.trim().split(/\s+/u)[0] ?? "") : ""
}

// npm publishing follows semantic-release's own tag push, so the release must
// be created as a draft and published only with the tested source and bytes.
function recordRelease(): void {
  if (!existsSync(CANDIDATE_FILE)) {
    console.log("release: no candidate metadata in this run; nothing to record")
    return
  }
  const metadata = JSON.parse(readFileSync(CANDIDATE_FILE, "utf8")) as CandidateMetadata
  const tag = `v${metadata.version}`
  let view = github(["release", "view", tag, "--json", "body", "--jq", ".body"])
  if (view.code !== 0) {
    const create = github(["release", "create", tag, "--verify-tag", "--draft", "--title", tag, "--generate-notes"])
    if (create.code !== 0) fail(`cannot create GitHub release ${tag}: ${create.stderr.trim()}`)
    view = github(["release", "view", tag, "--json", "body", "--jq", ".body"])
    if (view.code !== 0) fail(`cannot read GitHub release ${tag}: ${view.stderr.trim()}`)
  }
  const body = view.stdout.trimEnd()
  const notes = mergeReleaseMetadata(body, metadata)
  if (notes.trimEnd() !== body) {
    const file = path.join(RELEASE_DIR, "release-notes.md")
    writeFileSync(file, notes)
    const edit = github(["release", "edit", tag, "--notes-file", file])
    if (edit.code !== 0) fail(`cannot record metadata on ${tag}: ${edit.stderr.trim()}`)
  }
  const tagSource = remoteRef(`refs/tags/${tag}`)
  if (!tagSource) fail(`tag ${tag} is missing; refusing to publish its release.`)
  if (tagSource !== metadata.source) fail(`tag ${tag} points at ${tagSource}, not the tested source ${metadata.source}; refusing to publish it.`)
  const latest = lookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  const promoted = latest.state === "found" && latest.value === metadata.version
  const channel = github([
    "release",
    "edit",
    tag,
    "--draft=false",
    promoted ? "--prerelease=false" : "--prerelease",
    "--latest=false",
  ])
  if (channel.code !== 0) fail(`cannot publish ${tag}: ${channel.stderr.trim()}`)
  if (promoted) console.log(`release: ${tag} is already latest; left it stable`)
}

function promoteCheck(version: string): void {
  const latest = lookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latest.state === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}.`)
  const decision = promotionDecision({ version, latest: latest.value || undefined })
  if (decision === "invalid") fail(`${version} is not a stable semantic version.`)
  if (decision === "downgrade") fail(`${version} is lower than the current latest; refusing to downgrade.`)
  const metadata = parseReleaseNotes(process.env.RELEASE_BODY ?? "")
  if (!metadata) fail("The GitHub release does not record a source commit and registry integrity.")
  const versionLookup = lookup(["view", `${PACKAGE_NAME}@${version}`, "version"])
  if (versionLookup.state === "missing") fail(`${PACKAGE_NAME}@${version} is not published.`)
  if (versionLookup.state === "error") fail(`npm version lookup failed for ${PACKAGE_NAME}@${version}.`)
  const tag = run("git", ["rev-list", "-n", "1", `refs/tags/v${version}`])
  if (tag.code !== 0) fail(`The release tag v${version} is missing; refusing to promote.`)
  const gitHead = lookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"]).value
  const integrity = lookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"]).value
  const identity = promotionIdentityDecision({
    releaseSource: metadata.source,
    releaseIntegrity: metadata.integrity,
    tagSource: tag.stdout.trim(),
    registryGitHead: gitHead,
    registryIntegrity: integrity,
  })
  if (identity === "unverified") fail(`Cannot verify the tag and registry identity for ${PACKAGE_NAME}@${version}.`)
  if (identity !== "match") fail(`Release tag v${version}, source and tarball identity do not match.`)
  const next = lookup(["view", PACKAGE_NAME, "dist-tags.next"])
  if (next.state === "error") fail(`npm next lookup failed for ${PACKAGE_NAME}.`)
  console.log(`decision=${decision}`)
  console.log(`next=${next.value}`)
}

function verifyPromotion(version: string, expectedNext: string): void {
  const latest = lookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latest.state !== "found" || latest.value !== version) fail(`latest is ${latest.value || "<unset>"}, not ${version}.`)
  const next = lookup(["view", PACKAGE_NAME, "dist-tags.next"])
  if (next.state === "error") fail(`npm next lookup failed for ${PACKAGE_NAME}.`)
  if ((next.value || "") !== (expectedNext || "")) {
    fail(`next moved from ${expectedNext || "<unset>"} to ${next.value || "<unset>"}; promotion must not change next.`)
  }
}

function main(): void {
  const command = process.argv[2]
  if (command === "check-version") {
    console.log(`release: package and runtime versions match at ${assertConsistentVersions()}`)
    return
  }
  if (command === "sync-version") {
    syncVersion(process.argv[3] ?? "", sourceSha())
    return
  }
  if (command === "publish-candidate") {
    publishCandidate(process.argv[3] ?? "")
    return
  }
  if (command === "recover-candidate") {
    recoverCandidate(process.argv[3] ?? "")
    return
  }
  if (command === "record-release") {
    recordRelease()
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
  fail("usage: release.ts check-version | sync-version <version> | publish-candidate <version> | recover-candidate <version> | record-release | promote-check <version> | verify-promotion <version> <next>")
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  try {
    main()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
