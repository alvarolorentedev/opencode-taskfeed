import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import semver from "semver"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGE_NAME = "@alvarolorentedev/opencode-taskfeed"
const RELEASE_DIR = path.join(root, "dist", "release")
// Registry metadata can lag an accepted publish; tests shorten the bounded wait.
const POLL_MS = Number(process.env.TASKFEED_RELEASE_POLL_MS ?? 5_000)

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

export interface PublishedCandidate {
  state: RegistryState
  gitHead: string
  integrity: string
}

export type RegistryState = "found" | "missing" | "error"
export type PromotionDecision = "promote" | "current" | "downgrade" | "invalid"
export type PromotionIdentityDecision = "match" | "invalid" | "mismatch" | "unverified"
export type RecoveryDecision = "resume" | "published" | "pending" | "invalid"

export function assertConsistentVersions(directory = root): string {
  const packageVersion = (JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as { version?: unknown }).version
  const runtimeVersion = /export const PLUGIN_VERSION = "([^"]+)"/u.exec(readFileSync(path.join(directory, "src", "version.ts"), "utf8"))?.[1]
  if (typeof packageVersion !== "string") throw new Error("package.json has no version")
  if (!runtimeVersion) throw new Error("src/version.ts has no PLUGIN_VERSION")
  if (!semver.valid(packageVersion)) throw new Error(`Invalid package.json version: ${packageVersion}`)
  if (packageVersion !== runtimeVersion) {
    throw new Error(`package.json version ${packageVersion} does not match src/version.ts version ${runtimeVersion}`)
  }
  const pluginPath = path.join(directory, "plugin.json")
  if (existsSync(pluginPath)) {
    const pluginVersion = (JSON.parse(readFileSync(pluginPath, "utf8")) as { version?: unknown }).version
    if (pluginVersion !== packageVersion) {
      throw new Error(`package.json version ${packageVersion} does not match plugin.json version ${String(pluginVersion)}`)
    }
  }
  const guiManifestPath = path.join(directory, "gui", "plugin.toml")
  if (existsSync(guiManifestPath)) {
    const guiVersion = /^version\s*=\s*"([^"]+)"/mu.exec(readFileSync(guiManifestPath, "utf8"))?.[1]
    if (guiVersion !== packageVersion) {
      throw new Error(`package.json version ${packageVersion} does not match gui/plugin.toml version ${String(guiVersion)}`)
    }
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
  const pluginPath = path.join(directory, "plugin.json")
  if (existsSync(pluginPath)) {
    const plugin = JSON.parse(readFileSync(pluginPath, "utf8")) as Record<string, unknown>
    plugin.version = version
    writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`)
  }
  const guiManifestPath = path.join(directory, "gui", "plugin.toml")
  if (existsSync(guiManifestPath)) {
    const manifest = readFileSync(guiManifestPath, "utf8")
    writeFileSync(guiManifestPath, manifest.replace(/^version\s*=\s*"[^"]+"/mu, `version = "${version}"`))
  }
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
export function candidateMatch(published: PublishedCandidate, source: string, integrity: string): "publish" | "existing" | "error" {
  if (published.state === "error") return "error"
  if (published.state === "missing") return "publish"
  if (!source || !published.gitHead || !integrity || !published.integrity) return "error"
  return published.gitHead === source && published.integrity === integrity ? "existing" : "error"
}

// A recorded attempt is only resumable when no publish was accepted. An
// accepted or ambiguous attempt is verified from the registry instead.
export function recoveryDecision(input: {
  published: PublishedCandidate
  source: string
  integrity: string
  recorded?: Pick<CandidateMetadata, "source" | "integrity" | "publishState">
}): RecoveryDecision {
  const { published, source, integrity, recorded } = input
  if (!source || !integrity) return "invalid"
  if (recorded && (recorded.source !== source || recorded.integrity !== integrity)) return "invalid"
  const match = candidateMatch(published, source, integrity)
  if (match === "existing") return "published"
  if (match === "error") return "invalid"
  return recorded?.publishState === "accepted" || recorded?.publishState === "attempted" ? "pending" : "resume"
}

// A nonzero npm exit is ambiguous unless npm rejected the request before
// accepting it, so only these errors allow a later publish attempt. npm writes
// some failures to stdout, so callers pass both captured streams.
export function publishRejected(output: string): boolean {
  return /\bnpm (?:error|ERR!) code (?:E400|E401|E402|E404|EOTP|ENEEDAUTH|EINVALIDPACKAGENAME)\b/u.test(output)
}

export function sanitizeNpmOutput(output: string): string {
  return output.replace(/\b(_authToken|npm_config__authToken|password|token)\b\s*[=:]\s*\S+/giu, "$1=<redacted>")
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

export function parseReleaseNotes(body: string): Pick<CandidateMetadata, "source" | "integrity" | "publishState"> | undefined {
  const source = /^Source commit: ([0-9a-f]{7,40})$/mu.exec(body)?.[1]
  const integrity = /^Registry integrity: (sha512-[A-Za-z0-9+/=]+)$/mu.exec(body)?.[1]
  const state = /^Publish state: (not-attempted|attempted|accepted|rejected)$/mu.exec(body)?.[1] as PublishState | undefined
  if (!source || !integrity) return undefined
  return state ? { source, integrity, publishState: state } : { source, integrity }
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

function run(command: string, args: string[], options: { forward?: boolean; env?: NodeJS.ProcessEnv } = {}): RegistryResult {
  try {
    const stdout = execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 32 * 1024 * 1024,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (options.forward) process.stdout.write(stdout)
    return { code: 0, stdout, stderr: "" }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string; message?: string }
    const result = {
      code: failure.status ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? `${command} failed`,
    }
    if (options.forward) {
      process.stdout.write(result.stdout)
      process.stderr.write(result.stderr)
    }
    return result
  }
}

function distTags(): { next: string; latest: string } {
  const result = run("npm", ["view", PACKAGE_NAME, "dist-tags", "--json"])
  if (result.code !== 0 && registryState(result) !== "missing") fail(`npm dist-tags lookup failed for ${PACKAGE_NAME}.`)
  const tags = result.code === 0 ? (JSON.parse(result.stdout) as { next?: string; latest?: string }) : {}
  return { next: tags.next ?? "", latest: tags.latest ?? "" }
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

function releaseBody(tag: string): string | undefined {
  const view = run("gh", ["release", "view", tag, "--json", "body", "--jq", ".body"])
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
  const edit = run("gh", ["release", "edit", tag, "--notes-file", file])
  if (edit.code !== 0) fail(`cannot record metadata on ${tag}: ${edit.stderr.trim()}`)
}

function publishedVersion(version: string): PublishedCandidate {
  const result = run("npm", ["view", `${PACKAGE_NAME}@${version}`, "gitHead", "dist.integrity", "--json"])
  if (result.code !== 0) return { state: registryState(result), gitHead: "", integrity: "" }
  const value = JSON.parse(result.stdout) as { gitHead?: string; "dist.integrity"?: string }
  return { state: "found", gitHead: value.gitHead ?? "", integrity: value["dist.integrity"] ?? "" }
}

function awaitPublished(version: string): PublishedCandidate {
  let result = publishedVersion(version)
  for (let attempt = 0; attempt < 6 && result.state === "missing"; attempt++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS)
    result = publishedVersion(version)
  }
  return result
}

function publishCandidate(version: string, source = sourceSha()): void {
  const current = assertConsistentVersions()
  if (current !== version) fail(`package.json version ${current} does not match the release version ${version}`)
  const tarball = singleTarball()
  const integrity = tarballIntegrity(tarball)
  if (run("bun", ["run", "verify:pack"], { forward: true, env: { TASKFEED_PACK_TARBALL: tarball } }).code !== 0) {
    fail("the packed artifact failed verify:pack; refusing to publish it.")
  }

  const existing = publishedVersion(version)
  const initial = candidateMatch(existing, source, integrity)
  if (initial === "error") {
    fail(`${PACKAGE_NAME}@${version} already exists with a different source or tarball; refusing to republish it.`)
  }
  if (initial === "existing") {
    persistCandidate({ version, source, integrity, publishState: "accepted" })
    console.log(`${PACKAGE_NAME}@${version} is already published from ${source}; skipping publication.`)
    return
  }

  const before = distTags()
  if (before.next && semver.lt(version, before.next)) {
    fail(`${version} is lower than the current next tag ${before.next}; refusing to move next backwards.`)
  }

  // Record an attempt before publishing; an accepted or ambiguous attempt must
  // never be resumed by publishing again.
  persistCandidate({ version, source, integrity, publishState: "attempted" })

  const published = run("npm", ["publish", tarball, "--tag", "next", "--provenance", "--access", "public"])
  const accepted = published.code === 0
  process.stdout.write(sanitizeNpmOutput(published.stdout))
  process.stderr.write(sanitizeNpmOutput(published.stderr))
  if (!accepted) console.error(`npm publish exited ${published.code}; checking whether the registry accepted it.`)
  const evidence = sanitizeNpmOutput(`${published.stdout}\n${published.stderr}`)

  const visible = awaitPublished(version)
  const outcome =
    visible.state === "found"
      ? candidateMatch(visible, source, integrity) === "existing"
        ? "verified"
        : "error"
      : accepted
        ? "pending"
        : "error"
  const publishState: PublishState =
    accepted || outcome === "verified" ? "accepted" : publishRejected(evidence) ? "rejected" : "attempted"
  persistCandidate({ version, source, integrity, publishState })
  if (outcome === "error") {
    fail(`npm did not confirm ${PACKAGE_NAME}@${version} from ${source}; publication state is ${publishState}. ${evidence.trim()}`)
  }
  if (outcome === "pending") {
    console.log(`${PACKAGE_NAME}@${version} was accepted by npm but is not visible yet; pending=${version}`)
    return
  }
  const after = distTags()
  if (before.latest !== after.latest) {
    fail(`latest moved from ${before.latest || "<unset>"} to ${after.latest || "<unset>"}; a candidate must not move latest.`)
  }
  console.log(`next=${version}`)
}

// A new semantic-release run stops at the existing tag, so an interrupted
// publish is resumed from the tagged source and the draft release's tarball.
function recoverCandidate(version: string): void {
  if (!semver.valid(version) || semver.prerelease(version)) fail(`recovery needs an exact semantic version, not "${version}".`)
  const source = remoteRef(`refs/tags/v${version}`)
  if (!source) fail(`tag v${version} is missing; refusing to recover.`)
  const integrity = tarballIntegrity(recordedTarball(version))
  const body = releaseBody(`v${version}`)
  const recorded = body ? parseReleaseNotes(body) : undefined
  const decide = (published: PublishedCandidate) => recoveryDecision({ published, source, integrity, recorded })
  let decision = decide(publishedVersion(version))
  if (decision === "pending") decision = decide(awaitPublished(version))
  if (decision === "invalid") fail(`${version} does not match tag v${version}, its tested tarball or the recorded candidate; refusing to recover.`)
  if (decision === "pending") fail(`${PACKAGE_NAME}@${version} was accepted by npm but is not visible yet; pending=${version}, not republished.`)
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
  const download = run("gh", ["release", "download", `v${version}`, "--pattern", "*.tgz", "--dir", RELEASE_DIR])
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
  const metadata = { version, ...recorded, publishState: recorded.publishState ?? ("accepted" as const) }
  persistCandidate(metadata)
  const tagSource = remoteRef(`refs/tags/${tag}`)
  if (tagSource !== metadata.source) fail(`tag ${tag} does not point at the tested source ${metadata.source}; refusing to publish it.`)
  const promoted = distTags().latest === metadata.version
  const channel = run("gh", [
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
export function baselineFailure(input: {
  version: string
  gitHead?: string
  tagSource?: string
  reachable?: boolean
}): string | undefined {
  if (!semver.valid(input.version)) return `npm serves an invalid version: ${input.version}`
  if (!input.gitHead) return `npm serves ${input.version} without a gitHead; cannot reconcile the release baseline.`
  if (!input.tagSource) {
    return `npm serves ${input.version} from ${input.gitHead} but v${input.version} is missing; reconcile the tag and release metadata before automatic releases.`
  }
  if (input.tagSource !== input.gitHead) {
    return `tag v${input.version} points at ${input.tagSource}, not the published source ${input.gitHead}; reconcile the release metadata before automatic releases.`
  }
  if (input.reachable === false) {
    return `tag v${input.version} points at ${input.tagSource}, which is not on the release branch; merge or reconcile it before automatic releases.`
  }
  return undefined
}

function baselineCheck(): void {
  const tags = distTags()
  const highest = [tags.latest, tags.next].filter(Boolean).sort((left, right) => semver.rcompare(left, right))[0]
  if (!highest) {
    console.log("baseline: no published candidate")
    return
  }
  const gitHead = run("npm", ["view", `${PACKAGE_NAME}@${highest}`, "gitHead"]).stdout.trim()
  const tagSource = remoteRef(`refs/tags/v${highest}`)
  const reachable = Boolean(tagSource) && run("git", ["merge-base", "--is-ancestor", tagSource, "HEAD"]).code === 0
  const failure = baselineFailure({ version: highest, gitHead, tagSource, reachable })
  if (failure) fail(failure)
  console.log(`baseline: ${highest} is tagged at ${tagSource}`)
}

function promoteCheck(version: string): void {
  const decision = promotionDecision({ version, latest: distTags().latest || undefined })
  if (decision === "invalid") fail(`${version} is not a stable semantic version.`)
  if (decision === "downgrade") fail(`${version} is lower than the current latest; refusing to downgrade.`)
  const metadata = parseReleaseNotes(process.env.RELEASE_BODY ?? "")
  if (!metadata) fail("The GitHub release does not record a source commit and registry integrity.")
  const candidate = publishedVersion(version)
  if (candidate.state !== "found") fail(`${PACKAGE_NAME}@${version} is not published.`)
  const tag = run("git", ["rev-list", "-n", "1", `refs/tags/v${version}`])
  if (tag.code !== 0) fail(`The release tag v${version} is missing; refusing to promote.`)
  const identity = promotionIdentityDecision({
    releaseSource: metadata.source,
    releaseIntegrity: metadata.integrity,
    tagSource: tag.stdout.trim(),
    registryGitHead: candidate.gitHead,
    registryIntegrity: candidate.integrity,
  })
  if (identity === "unverified") fail(`Cannot verify the tag and registry identity for ${PACKAGE_NAME}@${version}.`)
  if (identity !== "match") fail(`Release tag v${version}, source and tarball identity do not match.`)
  console.log(`decision=${decision}`)
  console.log(`next=${distTags().next}`)
}

function verifyPromotion(version: string, expectedNext: string): void {
  const tags = distTags()
  if (tags.latest !== version) fail(`latest is ${tags.latest || "<unset>"}, not ${version}.`)
  if (tags.next !== expectedNext) {
    fail(`next moved from ${expectedNext || "<unset>"} to ${tags.next || "<unset>"}; promotion must not change next.`)
  }
}

function main(): void {
  const command = process.argv[2]
  if (command === "check-version") {
    console.log(`release: package and runtime versions match at ${assertConsistentVersions()}`)
    return
  }
  if (command === "sync-version") return syncVersion(process.argv[3] ?? "", sourceSha())
  if (command === "publish-candidate") return publishCandidate(process.argv[3] ?? "")
  if (command === "recover-candidate") return recoverCandidate(process.argv[3] ?? "")
  if (command === "record-release") return recordRelease(process.argv[3] ?? "")
  if (command === "promote-check") return promoteCheck(process.argv[3] ?? process.env.VERSION ?? "")
  if (command === "baseline-check") return baselineCheck()
  if (command === "verify-promotion") return verifyPromotion(process.argv[3] ?? "", process.argv[4] ?? "")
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
