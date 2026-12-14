import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import semver from "semver"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGE_NAME = "@alvarolorentedev/opencode-taskfeed"
const RELEASE_DIR = path.join(root, "dist", "release")

export interface RegistryResult {
  code: number
  stdout: string
  stderr: string
}

export type PublishState = "not-attempted" | "attempted" | "accepted" | "rejected"

export interface CandidateMetadata {
  version: string
  source: string
  integrity: string
  publishState?: PublishState
}

export type RegistryState = "found" | "missing" | "error"
export type PromotionDecision = "promote" | "current" | "downgrade" | "invalid"
export type PromotionIdentityDecision = "match" | "invalid" | "mismatch" | "unverified"
export type PublicationDecision = "publish" | "existing" | "error"
export type PublicationOutcome = "verified" | "pending" | "error"
export type RecoveryDecision = "resume" | "published" | "pending" | "invalid"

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

// A recorded attempt is only resumable when no publish was accepted. An
// accepted or ambiguous attempt is verified from the registry instead.
export function recoveryDecision(input: {
  versionLookup: RegistryState
  source?: string
  integrity?: string
  recordedSource?: string
  recordedIntegrity?: string
  recordedState?: PublishState
  gitHead?: string
  publishedIntegrity?: string
}): RecoveryDecision {
  if (!input.source || !input.integrity) return "invalid"
  if (input.recordedSource && input.recordedSource !== input.source) return "invalid"
  if (input.recordedIntegrity && input.recordedIntegrity !== input.integrity) return "invalid"
  if (input.versionLookup === "missing") {
    if (input.recordedState === "accepted" || input.recordedState === "attempted") return "pending"
    return "resume"
  }
  if (input.versionLookup !== "found") return "invalid"
  return input.gitHead === input.source && input.publishedIntegrity === input.integrity ? "published" : "invalid"
}

// A nonzero npm exit is ambiguous unless npm rejected the request before
// accepting it, so only these errors allow a later publish attempt.
export function publishRejected(stderr: string): boolean {
  return /\bnpm (?:error|ERR!) code (?:E400|E401|E402|E404|EOTP|ENEEDAUTH|EINVALIDPACKAGENAME)\b/u.test(stderr)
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

const PUBLISH_STATES: PublishState[] = ["not-attempted", "attempted", "accepted", "rejected"]

export function parseReleaseNotes(body: string): { source: string; integrity: string; publishState?: PublishState } | undefined {
  const source = /^Source commit: ([0-9a-f]{7,40})$/mu.exec(body)?.[1]
  const integrity = /^Registry integrity: (sha512-[A-Za-z0-9+/=]+)$/mu.exec(body)?.[1]
  const state = /^Publish state: ([a-z-]+)$/mu.exec(body)?.[1] as PublishState | undefined
  if (!source || !integrity) return undefined
  return state && PUBLISH_STATES.includes(state) ? { source, integrity, publishState: state } : { source, integrity }
}

// Recovery edits notes in place, so an interrupted run must not duplicate them.
export function mergeReleaseMetadata(body: string, metadata: CandidateMetadata): string {
  const lines = [`Source commit: ${metadata.source}`, `Registry integrity: ${metadata.integrity}`]
  if (metadata.publishState) lines.push(`Publish state: ${metadata.publishState}`)
  let merged = body
  const missing: string[] = []
  for (const line of lines) {
    const key = line.slice(0, line.indexOf(":"))
    const pattern = new RegExp(`^${key}: .*$`, "mu")
    if (pattern.test(merged)) merged = merged.replace(pattern, line)
    else missing.push(line)
  }
  return missing.length > 0 ? `${merged.trimEnd()}\n\n${missing.join("\n")}\n` : merged
}

function run(command: string, args: string[], options: { inherit?: boolean; env?: NodeJS.ProcessEnv } = {}): RegistryResult {
  try {
    const stdout = execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 180_000,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: options.inherit ? ["ignore", "inherit", "pipe"] : ["ignore", "pipe", "pipe"],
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

function releaseBody(tag: string): string | undefined {
  const view = github(["release", "view", tag, "--json", "body", "--jq", ".body"])
  return view.code === 0 ? view.stdout.trimEnd() : undefined
}

// The release notes are the durable recovery record: the draft release exists
// on a fresh runner and records the tested bytes and the publish outcome.
function persistCandidate(metadata: CandidateMetadata): void {
  const tag = `v${metadata.version}`
  const body = releaseBody(tag)
  if (body === undefined) {
    fail(`cannot read the GitHub release ${tag}; refusing to continue without durable recovery state.`)
  }
  const notes = mergeReleaseMetadata(body, metadata)
  if (notes === body) return
  mkdirSync(RELEASE_DIR, { recursive: true })
  const file = path.join(RELEASE_DIR, "release-notes.md")
  writeFileSync(file, notes)
  const edit = github(["release", "edit", tag, "--notes-file", file])
  if (edit.code !== 0) fail(`cannot record metadata on ${tag}: ${edit.stderr.trim()}`)
}

function publishedVersion(version: string): { state: RegistryState; gitHead: string; integrity: string } {
  const state = lookup(["view", `${PACKAGE_NAME}@${version}`, "version"]).state
  if (state !== "found") return { state, gitHead: "", integrity: "" }
  return {
    state,
    gitHead: lookup(["view", `${PACKAGE_NAME}@${version}`, "gitHead"]).value,
    integrity: lookup(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity"]).value,
  }
}

function awaitPublished(version: string): { state: RegistryState; gitHead: string; integrity: string } {
  let result = publishedVersion(version)
  for (let attempt = 0; attempt < 6 && result.state === "missing"; attempt++) {
    wait(5_000)
    result = publishedVersion(version)
  }
  return result
}

function publishCandidate(version: string, source = sourceSha()): void {
  const current = assertConsistentVersions()
  if (current !== version) fail(`package.json version ${current} does not match the release version ${version}`)
  const tarball = singleTarball()
  const integrity = tarballIntegrity(tarball)
  const verified = run("bun", ["run", "verify:pack"], { inherit: true, env: { TASKFEED_PACK_TARBALL: tarball } })
  if (verified.code !== 0) fail("the packed artifact failed verify:pack; refusing to publish it.")

  const existing = publishedVersion(version)
  const decision = candidateDecision({
    versionLookup: existing.state,
    source,
    gitHead: existing.gitHead,
    integrity,
    publishedIntegrity: existing.integrity,
  })
  if (decision === "error") {
    fail(`${PACKAGE_NAME}@${version} already exists with a different source or tarball; refusing to republish it.`)
  }
  if (decision === "existing") {
    persistCandidate({ version, source, integrity, publishState: "accepted" })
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

  // Record acceptance-aware state before publishing; an attempt that is
  // accepted or ambiguous must never be resumed by publishing again.
  const attempted = { version, source, integrity, publishState: "attempted" as const }
  persistCandidate(attempted)

  const published = npm(["publish", tarball, "--tag", "next", "--provenance", "--access", "public"], { inherit: true })
  const accepted = published.code === 0
  if (!accepted) console.error(`npm publish exited ${published.code}; checking whether the registry accepted it.`)

  const visible = awaitPublished(version)
  const outcome = publicationOutcome({
    versionLookup: visible.state,
    accepted,
    source,
    gitHead: visible.gitHead,
    integrity,
    publishedIntegrity: visible.integrity,
  })
  const publishState: PublishState =
    accepted || outcome === "verified" ? "accepted" : publishRejected(published.stderr) ? "rejected" : "attempted"
  persistCandidate({ version, source, integrity, publishState })
  if (outcome === "error") {
    fail(`npm did not confirm ${PACKAGE_NAME}@${version} from ${source}; publication state is ${publishState}.`)
  }
  if (outcome === "pending") {
    console.log(`${PACKAGE_NAME}@${version} was accepted by npm but is not visible yet; pending=${version}`)
    return
  }
  const latestAfter = lookup(["view", PACKAGE_NAME, "dist-tags.latest"])
  if (latestAfter.state === "error") fail(`npm latest lookup failed for ${PACKAGE_NAME}.`)
  if ((latestBefore.value || "") !== (latestAfter.value || "")) {
    fail(`latest moved from ${latestBefore.value || "<unset>"} to ${latestAfter.value || "<unset>"}; a candidate must not move latest.`)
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
  const body = releaseBody(`v${version}`)
  const recorded = body ? parseReleaseNotes(body) : undefined
  const existing = publishedVersion(version)
  let decision = recoveryDecision({
    versionLookup: existing.state,
    source,
    integrity,
    recordedSource: recorded?.source,
    recordedIntegrity: recorded?.integrity,
    recordedState: recorded?.publishState,
    gitHead: existing.gitHead,
    publishedIntegrity: existing.integrity,
  })
  if (decision === "invalid") {
    fail(`${version} does not match tag v${version}, its tested tarball or the recorded candidate; refusing to recover.`)
  }
  if (decision === "pending") {
    const visible = awaitPublished(version)
    decision = recoveryDecision({
      versionLookup: visible.state,
      source,
      integrity,
      recordedSource: recorded?.source,
      recordedIntegrity: recorded?.integrity,
      recordedState: recorded?.publishState,
      gitHead: visible.gitHead,
      publishedIntegrity: visible.integrity,
    })
    if (decision === "pending") {
      fail(`${PACKAGE_NAME}@${version} was accepted by npm but is not visible yet; pending=${version}, not republished.`)
    }
  }
  if (decision === "invalid") {
    fail(`${version} does not match tag v${version}, its tested tarball or the published bytes; refusing to recover.`)
  }
  if (decision === "resume") {
    syncVersion(version, source)
    publishCandidate(version, source)
  } else {
    console.log(`${PACKAGE_NAME}@${version} is already published from ${source}; nothing to recover.`)
  }
  recordRelease(version)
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

// Annotated tags are tag objects; resolve the commit a tag points at so tag
// identity compares with npm's gitHead for both annotated and lightweight tags.
export function parseRemoteRef(stdout: string, ref: string): string {
  const entries = new Map<string, string>()
  for (const line of stdout.split("\n")) {
    const [sha, name] = line.trim().split(/\s+/u)
    if (sha && name) entries.set(name, sha)
  }
  return entries.get(`${ref}^{}`) ?? entries.get(ref) ?? ""
}

function remoteRef(ref: string): string {
  const peeled = `${ref}^{}`
  const result = run("git", ["ls-remote", "origin", ref, peeled])
  return result.code === 0 ? parseRemoteRef(result.stdout, ref) : ""
}

// npm publishing follows semantic-release's own tag push, so the release must
// be created as a draft and published only with the tested source and bytes.
function recordRelease(version: string): void {
  if (!semver.valid(version) || semver.prerelease(version)) fail(`record-release needs an exact semantic version, not "${version}".`)
  const tag = `v${version}`
  const body = releaseBody(tag)
  const recorded = body ? parseReleaseNotes(body) : undefined
  if (!recorded) fail(`GitHub release ${tag} has no recorded source and integrity; refusing to complete it.`)
  const metadata = { version, ...recorded, publishState: recorded.publishState ?? "accepted" as const }
  persistCandidate(metadata)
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

// Fail-closed baseline: semantic-release selects from Git tags, so a version
// npm already serves must have a tag pointing at the published source.
export function baselineFailure(input: { version: string; gitHead?: string; tagSource?: string }): string | undefined {
  if (!semver.valid(input.version)) return `npm serves an invalid version: ${input.version}`
  if (!input.gitHead) return `npm serves ${input.version} without a gitHead; cannot reconcile the release baseline.`
  if (!input.tagSource) {
    return `npm serves ${input.version} from ${input.gitHead} but v${input.version} is missing; reconcile the tag and release metadata before automatic releases.`
  }
  if (input.tagSource !== input.gitHead) {
    return `tag v${input.version} points at ${input.tagSource}, not the published source ${input.gitHead}; reconcile the release metadata before automatic releases.`
  }
  return undefined
}

function baselineCheck(): void {
  const published = (["latest", "next"] as const)
    .map((channel) => {
      const result = lookup(["view", PACKAGE_NAME, `dist-tags.${channel}`])
      if (result.state === "error") fail(`npm ${channel} lookup failed for ${PACKAGE_NAME}.`)
      return result.value
    })
    .filter(Boolean)
    .sort((left, right) => semver.rcompare(left, right))
  const highest = published[0]
  if (!highest) {
    console.log("baseline: no published candidate")
    return
  }
  const gitHead = lookup(["view", `${PACKAGE_NAME}@${highest}`, "gitHead"]).value
  const tagSource = remoteRef(`refs/tags/v${highest}`)
  const failure = baselineFailure({ version: highest, gitHead, tagSource })
  if (failure) fail(failure)
  console.log(`baseline: ${highest} is tagged at ${tagSource}`)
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
    recordRelease(process.argv[3] ?? "")
    return
  }
  if (command === "promote-check") {
    promoteCheck(process.argv[3] ?? process.env.VERSION ?? "")
    return
  }
  if (command === "baseline-check") {
    baselineCheck()
    return
  }
  if (command === "verify-promotion") {
    verifyPromotion(process.argv[3] ?? "", process.argv[4] ?? "")
    return
  }
  fail("usage: release.ts check-version | sync-version <version> | publish-candidate <version> | recover-candidate <version> | record-release <version> | baseline-check | promote-check <version> | verify-promotion <version> <next>")
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  try {
    main()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}
