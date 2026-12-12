import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// TASKFEED_RELEASE_ROOT lets command-level tests target a temporary checkout.
const root = process.env.TASKFEED_RELEASE_ROOT
  ? path.resolve(process.env.TASKFEED_RELEASE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGE_NAME = "@alvarolorentedev/opencode-taskfeed"
const REPOSITORY = "https://github.com/alvarolorentedev/opencode-taskfeed"
const RELEASE_WORKFLOW = ".github/workflows/release.yml"
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u
const ORDINARY = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u
const SHA = /^[0-9a-f]{40,64}$/u
const INTEGRITY = /^sha512-[A-Za-z0-9+/]+=*$/u
const PACKAGE_AFFECTING = [
  /^src\//u,
  /^scripts\//u,
  /^package\.json$/u,
  /^bun\.lock$/u,
  /^tsconfig\.json$/u,
  /^vite\.gui\.config\.ts$/u,
]

export type ReleaseChannel = "candidate" | "stable"
export type Bump = "patch" | "minor" | "major"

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
export type PromotionDecision = "promote" | "already-latest"

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

export interface ReleaseManifest {
  version: string
  sha: string
  integrity: string
}

interface PublishedVersion {
  version: string
  gitHead?: string
  integrity?: string
  attestationsUrl?: string
}

function fail(message: string): never {
  console.error(`release: ${message}`)
  process.exit(1)
}

function option(name: string, argv = process.argv.slice(3)): string | undefined {
  const index = argv.indexOf(`--${name}`)
  if (index === -1) return undefined
  const value = argv[index + 1]
  if (!value || value.startsWith("--")) throw new Error(`missing value for --${name}`)
  return value
}

function required(name: string, argv = process.argv.slice(3)): string {
  const value = option(name, argv)
  if (!value) throw new Error(`missing required --${name}`)
  return value
}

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

export function parseSemver(version: string): ParsedVersion {
  const match = SEMVER.exec(version)
  if (!match?.[1] || match[2] === undefined || match[3] === undefined) {
    throw new Error(`Invalid semantic version: ${version}`)
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  }
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/u.test(left)
  const rightNumeric = /^\d+$/u.test(right)
  if (leftNumeric && rightNumeric) return Number(left) - Number(right)
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left)
  const b = parseSemver(right)
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] - b[key]
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index++) {
    const leftIdentifier = a.prerelease[index]
    const rightIdentifier = b.prerelease[index]
    if (leftIdentifier === undefined) return -1
    if (rightIdentifier === undefined) return 1
    const result = compareIdentifier(leftIdentifier, rightIdentifier)
    if (result !== 0) return result
  }
  return 0
}

export function bumpVersion(version: string, kind: Bump): string {
  const parsed = parseSemver(version)
  if (kind === "major") return `${parsed.major + 1}.0.0`
  if (kind === "minor") return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

export function highestVersion(versions: string[]): string | undefined {
  let highest: string | undefined
  for (const version of versions) {
    if (!SEMVER.test(version)) continue
    if (!highest || compareSemver(version, highest) > 0) highest = version
  }
  return highest
}

export function packageAffecting(paths: string[]): boolean {
  return paths.some((changed) => PACKAGE_AFFECTING.some((pattern) => pattern.test(changed)))
}

export function allocateCandidateVersion(input: {
  requested?: string
  bump: Bump
  packageVersion: string
  tags: string[]
  next?: string
  latest?: string
}): string {
  const tagVersions = input.tags.filter((version) => SEMVER.test(version))
  if (input.requested) {
    if (!ORDINARY.test(input.requested)) {
      throw new Error(`Candidate version must be ordinary SemVer: ${input.requested}`)
    }
    if (input.next && compareSemver(input.requested, input.next) < 0) {
      throw new Error(`Candidate ${input.requested} would move @next backwards from ${input.next}.`)
    }
    if (input.latest && compareSemver(input.requested, input.latest) < 0) {
      throw new Error(`Candidate ${input.requested} is older than @latest ${input.latest}.`)
    }
    return input.requested
  }
  const base = highestVersion([input.packageVersion, ...tagVersions])
  if (!base) throw new Error(`No valid version to bump from: ${input.packageVersion}`)
  const candidate = bumpVersion(base, input.bump)
  if (input.next && !tagVersions.includes(input.next) && input.next !== candidate) {
    throw new Error(
      `npm @next ${input.next} is published without an immutable tag; dispatch with version ${input.next} to recover it.`,
    )
  }
  if (input.next && compareSemver(candidate, input.next) < 0) {
    throw new Error(`Candidate ${candidate} would move @next backwards from ${input.next}.`)
  }
  if (input.latest && compareSemver(candidate, input.latest) < 0) {
    throw new Error(`Candidate ${candidate} is older than @latest ${input.latest}.`)
  }
  if (tagVersions.includes(candidate)) {
    throw new Error(`Tag v${candidate} already exists; release tags are immutable.`)
  }
  return candidate
}

export function assertHeadNotReleased(tagsAtHead: string[], requested?: string): void {
  if (tagsAtHead.length === 0) return
  if (requested && tagsAtHead.includes(`v${requested}`)) return
  throw new Error(
    `HEAD already has release tag ${tagsAtHead.join(", ")}; ` +
      "merge a new package-affecting change or recover that exact version.",
  )
}

export function versionInfo(version: string, channel: ReleaseChannel = "candidate"): ReleaseInfo {
  parseSemver(version)
  return {
    version,
    distTag: channel === "stable" ? "latest" : "next",
    prerelease: channel !== "stable",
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

export function assertPublishedIdentity(input: {
  version: string
  expectedIntegrity: string
  expectedSha?: string
  published: { integrity?: string; gitHead?: string }
}): void {
  if (input.published.integrity !== input.expectedIntegrity) {
    throw new Error(
      `${PACKAGE_NAME}@${input.version} already exists with a different tarball integrity; refusing to republish.`,
    )
  }
  if (input.expectedSha && input.published.gitHead && input.published.gitHead !== input.expectedSha) {
    throw new Error(
      `${PACKAGE_NAME}@${input.version} already exists at ${input.published.gitHead}, not ${input.expectedSha}. ` +
        `Tag a new version instead of moving v${input.version}.`,
    )
  }
}

// npm records provenance gitCommit from GITHUB_SHA, so the publishing step must
// point it at the exact source being released rather than the event commit.
export function applyProvenanceSource(sha: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!SHA.test(sha)) throw new Error(`Invalid provenance source SHA: ${sha}`)
  env.GITHUB_SHA = sha
}

// The SLSA provenance attestation is the durable record of the source commit.
// npm's tarball publish path does not record gitHead, so a retry after a failed
// tag push can only rebuild the exact published bytes from this source.
export function provenanceSource(payload: unknown): string {
  const attestations = (payload as { attestations?: unknown } | null)?.attestations
  if (!Array.isArray(attestations)) throw new Error("npm returned no provenance attestations")
  const sources = new Set<string>()
  for (const entry of attestations) {
    const payloadValue = (entry as { bundle?: { dsseEnvelope?: { payload?: unknown } } }).bundle?.dsseEnvelope?.payload
    if (typeof payloadValue !== "string") continue
    let statement: Record<string, any>
    try {
      statement = JSON.parse(Buffer.from(payloadValue, "base64").toString("utf8")) as Record<string, any>
    } catch {
      continue
    }
    if (statement.predicateType !== "https://slsa.dev/provenance/v1") continue
    const build = statement.predicate?.buildDefinition
    const workflow = build?.externalParameters?.workflow
    if (typeof workflow?.repository === "string" && workflow.repository !== REPOSITORY) {
      throw new Error(`Provenance was built from ${workflow.repository}, not ${REPOSITORY}.`)
    }
    if (typeof workflow?.path === "string" && workflow.path !== RELEASE_WORKFLOW) {
      throw new Error(`Provenance was built by ${workflow.path}, not ${RELEASE_WORKFLOW}.`)
    }
    for (const dependency of build?.resolvedDependencies ?? []) {
      const sha = dependency?.digest?.gitCommit
      if (typeof sha === "string" && SHA.test(sha)) sources.add(sha)
    }
  }
  if (sources.size === 0) throw new Error("Provenance does not record a source commit")
  if (sources.size > 1) throw new Error(`Provenance records conflicting source commits: ${[...sources].join(", ")}`)
  return [...sources][0]!
}

export function resolveRecoverySource(input: {
  version: string
  head: string
  tagSha?: string
  gitHead?: string
  provenanceSha?: string
}): { source: string; checkout: boolean } {
  const records = [input.tagSha, input.gitHead, input.provenanceSha].filter((sha): sha is string => Boolean(sha))
  if (records.length === 0) {
    throw new Error(
      `${PACKAGE_NAME}@${input.version} is already published but has no immutable tag or provenance record. ` +
        "Refusing to rebuild it from a newer main commit; publish a new version instead.",
    )
  }
  const distinct = [...new Set(records)]
  if (distinct.length > 1) {
    throw new Error(
      `${PACKAGE_NAME}@${input.version} has disagreeing source records (${distinct.join(", ")}); refusing to recover it.`,
    )
  }
  const source = distinct[0]!
  if (!SHA.test(source)) throw new Error(`Invalid recovery source SHA: ${source}`)
  return { source, checkout: source !== input.head }
}

export function assertDistTagUnchanged(input: { tag: string; before?: string; after?: string }): void {
  if (input.before !== input.after) {
    throw new Error(
      `npm dist-tag ${input.tag} changed from ${input.before ?? "(none)"} to ${input.after ?? "(none)"}`,
    )
  }
}

export function tarballIntegrity(bytes: Buffer): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`
}

export function formatReleaseManifest(manifest: ReleaseManifest): string {
  return `${JSON.stringify(manifest)}\n`
}

export function parseReleaseManifest(source: string): ReleaseManifest {
  let parsed: Partial<ReleaseManifest>
  try {
    parsed = JSON.parse(source) as Partial<ReleaseManifest>
  } catch {
    throw new Error("release-manifest.json is not valid JSON")
  }
  if (typeof parsed.version !== "string" || !ORDINARY.test(parsed.version)) {
    throw new Error("release manifest has an invalid version")
  }
  if (typeof parsed.sha !== "string" || !SHA.test(parsed.sha)) {
    throw new Error("release manifest has an invalid source SHA")
  }
  if (typeof parsed.integrity !== "string" || !INTEGRITY.test(parsed.integrity)) {
    throw new Error("release manifest has an invalid tarball integrity")
  }
  return { version: parsed.version, sha: parsed.sha, integrity: parsed.integrity }
}

export function validatePromotion(input: {
  version: string
  latest?: string
  published?: PublishedVersion
  provenanceSha?: string
  manifest?: ReleaseManifest
  tagSha?: string
  onMain: boolean
}): PromotionDecision {
  if (!ORDINARY.test(input.version)) {
    throw new Error(`Promotion requires an ordinary SemVer version: ${input.version}`)
  }
  if (!input.manifest) throw new Error(`No recorded release manifest for ${input.version}`)
  if (input.manifest.version !== input.version) {
    throw new Error(`Recorded version ${input.manifest.version} does not match ${input.version}`)
  }
  if (!input.published) throw new Error(`${PACKAGE_NAME}@${input.version} is not published`)
  if (input.published.version !== input.version) {
    throw new Error(`Registry returned ${input.published.version} for ${input.version}`)
  }
  if (!input.published.integrity || input.published.integrity !== input.manifest.integrity) {
    throw new Error(`Published integrity for ${input.version} does not match the recorded tarball`)
  }
  if (input.published.gitHead && input.published.gitHead !== input.manifest.sha) {
    throw new Error(
      `Published source ${input.published.gitHead} does not match recorded source ${input.manifest.sha}`,
    )
  }
  if (input.provenanceSha && input.provenanceSha !== input.manifest.sha) {
    throw new Error(`Provenance source ${input.provenanceSha} does not match recorded source ${input.manifest.sha}`)
  }
  if (!input.published.gitHead && !input.provenanceSha) {
    throw new Error(`${PACKAGE_NAME}@${input.version} has no gitHead or provenance source record`)
  }
  if (input.tagSha !== input.manifest.sha) {
    throw new Error(`Tag v${input.version} does not point at recorded source ${input.manifest.sha}`)
  }
  if (!input.onMain) throw new Error(`Recorded source ${input.manifest.sha} is not on main`)
  if (input.latest) {
    const order = compareSemver(input.version, input.latest)
    if (order < 0) throw new Error(`Refusing to move @latest backwards from ${input.latest} to ${input.version}`)
    if (order === 0) return "already-latest"
  }
  return "promote"
}

function npm(args: string[], options: { inherit?: boolean; timeout?: number } = {}): RegistryResult {
  try {
    const stdout = execFileSync("npm", args, {
      cwd: root,
      encoding: "utf8",
      timeout: options.timeout ?? 120_000,
      // Keep script stdout machine-readable for $GITHUB_OUTPUT; npm logs go to stderr.
      stdio: options.inherit ? ["inherit", process.stderr, "inherit"] : ["ignore", "pipe", "pipe"],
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

function git(args: string[]): RegistryResult {
  try {
    const stdout = execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 60_000 })
    return { code: 0, stdout, stderr: "" }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string; message?: string }
    return {
      code: failure.status ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? "git failed",
    }
  }
}

function tagVersions(): string[] {
  return git(["tag", "--list", "v*"])
    .stdout.split("\n")
    .filter(Boolean)
    .map((tag) => tag.slice(1))
}

function readDistTags(): Record<string, string> {
  const result = npm(["view", PACKAGE_NAME, "dist-tags", "--json"])
  const state = registryState(result)
  if (state === "missing") return {}
  if (state === "error") {
    fail(`npm dist-tag lookup failed for ${PACKAGE_NAME}; check authentication, connectivity and the registry.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout || "{}")
  } catch {
    fail(`npm returned an unreadable dist-tag payload for ${PACKAGE_NAME}.`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(`npm returned an unexpected dist-tag payload for ${PACKAGE_NAME}.`)
  }
  const distTags: Record<string, string> = {}
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || !SEMVER.test(value)) {
      fail(`npm returned an invalid dist-tag ${name} for ${PACKAGE_NAME}.`)
    }
    distTags[name] = value
  }
  return distTags
}

function readPublished(version: string): PublishedVersion | undefined {
  const result = npm([
    "view",
    `${PACKAGE_NAME}@${version}`,
    "version",
    "gitHead",
    "dist.integrity",
    "dist.attestations",
    "--json",
  ])
  const state = registryState(result)
  if (state === "missing") return undefined
  if (state === "error") {
    fail(`npm version lookup failed for ${PACKAGE_NAME}@${version}; check authentication, connectivity and the registry.`)
  }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(result.stdout) as Record<string, unknown>
  } catch {
    fail(`npm returned an unreadable payload for ${PACKAGE_NAME}@${version}.`)
  }
  const nested = parsed.dist as { integrity?: unknown; attestations?: { url?: unknown } } | undefined
  const integrity =
    typeof parsed["dist.integrity"] === "string"
      ? parsed["dist.integrity"]
      : typeof nested?.integrity === "string"
        ? nested.integrity
        : undefined
  const flatAttestations = parsed["dist.attestations"]
  const attestations = (
    flatAttestations && typeof flatAttestations === "object" ? flatAttestations : nested?.attestations
  ) as { url?: unknown } | undefined
  return {
    version: typeof parsed.version === "string" ? parsed.version : version,
    ...(typeof parsed.gitHead === "string" ? { gitHead: parsed.gitHead } : {}),
    ...(integrity ? { integrity } : {}),
    ...(typeof attestations?.url === "string" && /^https?:\/\//u.test(attestations.url)
      ? { attestationsUrl: attestations.url }
      : {}),
  }
}

function requirePackage(version: string): "publish" | "skip" {
  const packageLookup = registryState(npm(["view", PACKAGE_NAME, "version"]))
  if (packageLookup === "missing") {
    fail(
      `${PACKAGE_NAME} is not on npm yet. Bootstrap the first version once:\n` +
        `  npm login\n` +
        `  npm publish --access public --tag next\n` +
        `Then configure the trusted publisher documented in docs/development.md.`,
    )
  }
  if (packageLookup === "error") {
    fail(`npm package lookup failed for ${PACKAGE_NAME}; check authentication, connectivity and the registry.`)
  }
  const versionLookup = registryState(npm(["view", `${PACKAGE_NAME}@${version}`, "version"]))
  const decision = decidePublication({ packageLookup, versionLookup })
  if (decision === "error") {
    fail(`npm version lookup failed for ${PACKAGE_NAME}@${version}.`)
  }
  if (decision === "bootstrap") fail(`${PACKAGE_NAME} is not on npm yet.`)
  return decision
}

function writeVersion(version: string): void {
  if (!ORDINARY.test(version)) throw new Error(`Candidate version must be ordinary SemVer: ${version}`)
  const packagePath = path.join(root, "package.json")
  const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as Record<string, unknown>
  packageJson.version = version
  writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`)
  const runtimePath = path.join(root, "src", "version.ts")
  const runtime = readFileSync(runtimePath, "utf8")
  if (!/export const PLUGIN_VERSION = "[^"]+"/u.test(runtime)) throw new Error("src/version.ts has no PLUGIN_VERSION")
  writeFileSync(
    runtimePath,
    runtime.replace(/export const PLUGIN_VERSION = "[^"]+"/u, `export const PLUGIN_VERSION = "${version}"`),
  )
  assertConsistentVersions()
}

function headSha(): string {
  return git(["rev-parse", "HEAD"]).stdout.trim()
}

function tagSource(version: string): string | undefined {
  const result = git(["rev-list", "-n1", `refs/tags/v${version}`])
  return result.code === 0 ? result.stdout.trim() || undefined : undefined
}

async function fetchProvenanceSource(url: string): Promise<string> {
  let response: Response
  try {
    response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) })
  } catch (error) {
    fail(`Provenance lookup failed for ${url}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) fail(`Provenance lookup failed for ${url}: HTTP ${response.status}`)
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    fail(`Provenance lookup returned unreadable JSON for ${url}`)
  }
  try {
    return provenanceSource(payload)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}

// Exact-version recovery must publish the source that produced the candidate,
// not a newer main tip. The immutable tag is preferred; a publish without a tag
// falls back to the signed provenance source before failing closed.
async function recoverSource(published: PublishedVersion, head: string): Promise<string> {
  const tagSha = tagSource(published.version)
  let provenanceSha: string | undefined
  if (!tagSha && !published.gitHead && published.attestationsUrl) {
    provenanceSha = await fetchProvenanceSource(published.attestationsUrl)
  }
  const resolved = resolveRecoverySource({
    version: published.version,
    head,
    ...(tagSha ? { tagSha } : {}),
    ...(published.gitHead ? { gitHead: published.gitHead } : {}),
    ...(provenanceSha ? { provenanceSha } : {}),
  })
  if (!resolved.checkout) return resolved.source
  if (git(["merge-base", "--is-ancestor", resolved.source, head]).code !== 0) {
    fail(`${PACKAGE_NAME}@${published.version} source ${resolved.source} is not on ${head}.`)
  }
  const checkout = git(["checkout", "--detach", resolved.source])
  if (checkout.code !== 0) {
    fail(`Could not check out candidate source ${resolved.source}: ${checkout.stderr.trim()}`)
  }
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `SOURCE_SHA=${resolved.source}\n`)
  console.error(`release: recovering ${PACKAGE_NAME}@${published.version} from ${resolved.source}`)
  return resolved.source
}

async function candidate(): Promise<void> {
  const bump = (option("bump") ?? "patch") as Bump
  if (!["patch", "minor", "major"].includes(bump)) throw new Error(`bump must be patch, minor or major: ${bump}`)
  const requested = option("version")
  const head = headSha()
  const tagsAtHead = git(["tag", "--points-at", "HEAD", "--list", "v*"])
    .stdout.split("\n")
    .filter(Boolean)
  assertHeadNotReleased(tagsAtHead, requested)
  const distTags = readDistTags()
  const version = allocateCandidateVersion({
    ...(requested ? { requested } : {}),
    bump,
    packageVersion: readPackageVersion(),
    tags: tagVersions(),
    ...(distTags.next ? { next: distTags.next } : {}),
    ...(distTags.latest ? { latest: distTags.latest } : {}),
  })
  const published = readPublished(version)
  if (published && published.version !== version) {
    fail(`Registry returned ${published.version} for requested ${version}.`)
  }
  const source = published ? await recoverSource(published, head) : head
  writeVersion(version)
  const unreleased =
    source !== head &&
    packageAffecting(
      git(["diff", "--name-only", `${source}..${head}`])
        .stdout.split("\n")
        .filter(Boolean),
    )
  console.log(`version=${version}`)
  console.log("dist_tag=next")
  console.log("prerelease=true")
  console.log(`follow_up=${unreleased ? "true" : "false"}`)
  if (unreleased) {
    console.error(
      `release: recovered ${PACKAGE_NAME}@${version} from ${source}, but ${head} has unreleased ` +
        "package-affecting changes. Run the Release candidate workflow again without an exact version " +
        `after v${version} is tagged; do not treat this run as releasing ${head}.`,
    )
  }
}

async function verifyProvenance(version: string, sha: string): Promise<void> {
  const published = readPublished(version)
  if (!published) fail(`${PACKAGE_NAME}@${version} is not visible in the registry.`)
  if (!published.attestationsUrl) {
    console.error(`release: npm returned no provenance attestation for ${PACKAGE_NAME}@${version}; source check skipped.`)
    return
  }
  const provenance = await fetchProvenanceSource(published.attestationsUrl)
  if (provenance !== sha) {
    fail(`Provenance for ${PACKAGE_NAME}@${version} records ${provenance}, expected ${sha}.`)
  }
}

async function publish(): Promise<void> {
  const tarball = process.argv[3]
  if (!tarball) throw new Error("usage: release.ts publish <tarball> --integrity <integrity> --sha <sha>")
  const expectedIntegrity = required("integrity")
  const sha = required("sha")
  const actualIntegrity = tarballIntegrity(readFileSync(tarball))
  if (actualIntegrity !== expectedIntegrity) {
    fail(`tarball integrity ${actualIntegrity} does not match --integrity ${expectedIntegrity}.`)
  }
  const info = assertConsistentVersions()
  const tag = `v${info.version}`
  const existing = git(["show-ref", "--verify", "--quiet", `refs/tags/${tag}`])
  if (existing.code === 0 && tagSource(info.version) !== sha) {
    fail(`Tag ${tag} does not point at ${sha}; refusing to publish.`)
  }
  if (existing.code !== 0 && existing.code !== 1) {
    fail(`Could not check tag ${tag}; refusing to publish.`)
  }
  const decision = requirePackage(info.version)
  const printIdentity = (): void => {
    console.log(`version=${info.version}`)
    console.log(`integrity=${expectedIntegrity}`)
  }
  if (decision === "skip") {
    const published = readPublished(info.version)
    if (!published) fail(`${PACKAGE_NAME}@${info.version} is not visible in the registry.`)
    assertPublishedIdentity({ version: info.version, expectedIntegrity, expectedSha: sha, published })
    await verifyProvenance(info.version, sha)
    console.error(`${PACKAGE_NAME}@${info.version} is already published; skipping publish.`)
    console.error("OIDC publication was skipped; this run does not validate trusted publishing.")
    printIdentity()
    return
  }
  const before = readDistTags()
  if (before.next && compareSemver(info.version, before.next) < 0) {
    fail(`Candidate ${info.version} would move @next backwards from ${before.next}.`)
  }
  if (before.latest && compareSemver(info.version, before.latest) < 0) {
    fail(`Candidate ${info.version} is older than @latest ${before.latest}.`)
  }
  applyProvenanceSource(sha)
  console.error(`Publishing ${tarball} as ${PACKAGE_NAME}@${info.version} with dist-tag next.`)
  const result = npm(["publish", tarball, "--provenance", "--access", "public", "--tag", "next"], {
    inherit: true,
    timeout: 300_000,
  })
  if (result.code !== 0) fail(`npm publish failed for ${PACKAGE_NAME}@${info.version}.`)
  const published = readPublished(info.version)
  if (!published) fail(`${PACKAGE_NAME}@${info.version} is not visible in the registry after publishing.`)
  assertPublishedIdentity({ version: info.version, expectedIntegrity, expectedSha: sha, published })
  await verifyProvenance(info.version, sha)
  const after = readDistTags()
  if (after.next !== info.version) {
    fail(`npm dist-tag next is ${after.next ?? "(none)"} after publishing, expected ${info.version}.`)
  }
  assertDistTagUnchanged({ tag: "latest", ...(before.latest ? { before: before.latest } : {}), ...(after.latest ? { after: after.latest } : {}) })
  printIdentity()
}

function changed(): void {
  const paths = readFileSync(0, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  console.log(`release=${packageAffecting(paths) ? "true" : "false"}`)
}

function fetchedMain(): string | undefined {
  const result = git(["rev-parse", "--verify", "origin/main^{commit}"])
  return result.code === 0 ? result.stdout.trim() || undefined : undefined
}

// A queued run releases the newest main commit, so a recovery run that started
// from an older source must fail once its own version is complete instead of
// reporting success while newer package-affecting merges stay unreleased.
// Recovery detaches HEAD at the old source, so compare against main itself.
function assertComplete(): void {
  const source = required("source")
  if (!SHA.test(source)) throw new Error(`Invalid source SHA: ${source}`)
  const main = option("main") ?? fetchedMain() ?? headSha()
  if (!SHA.test(main)) throw new Error(`Invalid main SHA: ${main}`)
  if (git(["merge-base", "--is-ancestor", source, main]).code !== 0) {
    fail(`${source} is not on ${main}; cannot prove its changes were released.`)
  }
  const paths = git(["diff", "--name-only", `${source}..${main}`])
  if (paths.code !== 0) fail(`Could not compare ${source} with ${main}: ${paths.stderr.trim()}`)
  const pending = paths.stdout.split("\n").filter(Boolean).filter((file) => packageAffecting([file]))
  if (pending.length > 0) {
    fail(
      `${main} still has package-affecting changes after ${source} (${pending.join(", ")}). ` +
        "Run the Release candidate workflow again without an exact version to release the newest main commit.",
    )
  }
}

function verifyManifest(): void {
  const file = process.argv[3]
  if (!file) throw new Error("usage: release.ts verify-manifest <file> --version <version> --sha <sha> --integrity <integrity>")
  const manifest = parseReleaseManifest(readFileSync(file, "utf8"))
  const version = required("version")
  const sha = required("sha")
  const integrity = required("integrity")
  if (manifest.version !== version || manifest.sha !== sha || manifest.integrity !== integrity) {
    throw new Error("existing release manifest does not match the current artifact.")
  }
}

async function promote(): Promise<void> {
  const version = process.argv[3]
  if (!version) throw new Error("usage: release.ts promote <version> --manifest <file> --main <sha>")
  const manifestPath = required("manifest")
  const main = required("main")
  const manifest = parseReleaseManifest(readFileSync(manifestPath, "utf8"))
  if (manifest.version !== version) {
    throw new Error(`Release manifest version ${manifest.version} does not match ${version}.`)
  }
  const tagResult = git(["rev-list", "-n1", `refs/tags/v${version}`])
  const tagSha = tagResult.code === 0 ? tagResult.stdout.trim() : undefined
  const published = readPublished(version)
  const provenanceSha =
    published && !published.gitHead && published.attestationsUrl
      ? await fetchProvenanceSource(published.attestationsUrl)
      : undefined
  const onMain = git(["merge-base", "--is-ancestor", manifest.sha, main]).code === 0
  const distTags = readDistTags()
  const decision = validatePromotion({
    version,
    ...(distTags.latest ? { latest: distTags.latest } : {}),
    ...(published ? { published } : {}),
    ...(provenanceSha ? { provenanceSha } : {}),
    manifest,
    ...(tagSha ? { tagSha } : {}),
    onMain,
  })
  console.log(`decision=${decision}`)
  if (decision === "already-latest") {
    console.log(`${PACKAGE_NAME}@${version} is already @latest.`)
    return
  }
  const nextBefore = distTags.next
  const result = npm(["dist-tag", "add", `${PACKAGE_NAME}@${version}`, "latest"], {
    inherit: true,
    timeout: 120_000,
  })
  if (result.code !== 0) fail(`npm dist-tag add failed for ${PACKAGE_NAME}@${version}.`)
  const after = readDistTags()
  if (after.latest !== version) {
    fail(`npm dist-tag latest is ${after.latest ?? "(none)"} after promotion, expected ${version}.`)
  }
  assertDistTagUnchanged({
    tag: "next",
    ...(nextBefore ? { before: nextBefore } : {}),
    ...(after.next ? { after: after.next } : {}),
  })
}

function guardPublish(): void {
  if (process.env.npm_config_tag !== "next") {
    fail(
      "Direct npm publication is disabled. Candidates publish with --tag next from release.yml; " +
        "@latest is only moved by promote.yml.",
    )
  }
}

async function main(): Promise<void> {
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
  if (command === "changed") {
    changed()
    return
  }
  if (command === "candidate") {
    await candidate()
    return
  }
  if (command === "integrity") {
    const tarball = process.argv[3]
    if (!tarball) throw new Error("usage: release.ts integrity <tarball>")
    console.log(tarballIntegrity(readFileSync(tarball)))
    return
  }
  if (command === "publish") {
    await publish()
    return
  }
  if (command === "verify-manifest") {
    verifyManifest()
    return
  }
  if (command === "promote") {
    await promote()
    return
  }
  if (command === "guard-publish") {
    guardPublish()
    return
  }
  if (command === "assert-complete") {
    assertComplete()
    return
  }
  fail(
    "usage: release.ts check-version | info <tag> | changed | candidate --bump <patch|minor|major> [--version <version>] | " +
      "integrity <tarball> | publish <tarball> --integrity <integrity> --sha <sha> | " +
      "verify-manifest <file> --version <version> --sha <sha> --integrity <integrity> | " +
      "promote <version> --manifest <file> --main <sha> | assert-complete --source <sha> [--main <sha>]",
  )
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)))
}
