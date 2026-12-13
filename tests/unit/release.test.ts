import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  applyVersion,
  bumpVersion,
  candidatePublicationDecision,
  compareVersions,
  decidePublication,
  isBookkeepingCommit,
  nextCandidateVersion,
  npmSupportsDistTags,
  parseReleaseNotes,
  promotionDecision,
  promotionIdentityDecision,
  readPackageVersion,
  readRuntimeVersion,
  registryState,
  releaseInfo,
  releaseStatusDecision,
  sourceRollbackDecision,
  versionInfo,
} from "../../scripts/release.js"

describe("release channels", () => {
  it("takes the dist-tag and GitHub prerelease status from the delivery channel, not the SemVer suffix", () => {
    expect(versionInfo("2.2.1")).toEqual({ version: "2.2.1", distTag: "next", prerelease: true })
    expect(versionInfo("2.2.1", "stable")).toEqual({ version: "2.2.1", distTag: "latest", prerelease: false })
    expect(versionInfo("0.1.0-alpha.1")).toEqual({ version: "0.1.0-alpha.1", distTag: "next", prerelease: true })
    expect(versionInfo("0.1.0-alpha.1", "stable").distTag).toBe("latest")
  })

  it("rejects malformed tags instead of treating every v* tag as a release", () => {
    for (const tag of ["v1.2", "v01.2.3", "v1.2.3-01", "release-1.2.3", "1.2.3"]) {
      expect(() => releaseInfo(tag, "1.2.3", "1.2.3")).toThrow()
    }
  })

  it("requires the tag, package version and runtime version to match", () => {
    expect(releaseInfo("v0.1.0-alpha.1", "0.1.0-alpha.1", "0.1.0-alpha.1").distTag).toBe("next")
    expect(releaseInfo("v2.2.1", "2.2.1", "2.2.1", "stable").distTag).toBe("latest")
    expect(() => releaseInfo("v0.1.0-alpha.2", "0.1.0-alpha.1", "0.1.0-alpha.1")).toThrow(/package\.json/u)
    expect(() => releaseInfo("v0.1.0-alpha.1", "0.1.0-alpha.1", "0.1.0")).toThrow(/src\/version\.ts/u)
  })
})

describe("candidate version allocation", () => {
  it("compares prerelease and stable semantic versions", () => {
    expect(compareVersions("2.2.1", "2.2.0")).toBe(1)
    expect(compareVersions("2.2.0", "2.2.0")).toBe(0)
    expect(compareVersions("2.2.0-beta.1", "2.2.0")).toBe(-1)
    expect(compareVersions("2.2.0-beta.2", "2.2.0-beta.1")).toBe(1)
    expect(compareVersions("2.2.0-beta.10", "2.2.0-beta.2")).toBe(1)
  })

  it("bumps patch by default and supports explicit minor and major decisions", () => {
    expect(bumpVersion("2.2.0", "patch")).toBe("2.2.1")
    expect(bumpVersion("2.2.3", "minor")).toBe("2.3.0")
    expect(bumpVersion("2.2.3", "major")).toBe("3.0.0")
    expect(bumpVersion("2.3.0-beta.1", "patch")).toBe("2.3.0")
  })

  it("preserves a committed version bump and otherwise moves above every tagged or published version", () => {
    expect(nextCandidateVersion("2.2.1", ["2.2.0"])).toBe("2.2.1")
    expect(nextCandidateVersion("3.0.0", ["2.2.2"])).toBe("3.0.0")
    expect(nextCandidateVersion("2.2.0", ["2.2.0"])).toBe("2.2.1")
    expect(nextCandidateVersion("2.2.0", ["2.2.1", "2.2.2"])).toBe("2.2.3")
    expect(nextCandidateVersion("2.2.0", ["2.2.1", "3.0.0"])).toBe("3.0.1")
    expect(nextCandidateVersion("2.2.0", ["2.2.1", "2.2.2"], "minor")).toBe("2.3.0")
  })

  it("treats marked bookkeeping commits as non-publishing", () => {
    expect(isBookkeepingCommit("chore(release): v2.2.1 [skip release]")).toBe(true)
    expect(isBookkeepingCommit("docs: update the release guide")).toBe(false)
  })

  it("requires an npm version that can perform OIDC dist-tag operations", () => {
    expect(npmSupportsDistTags("11.20.0")).toBe(false)
    expect(npmSupportsDistTags("11.21.0")).toBe(true)
    expect(npmSupportsDistTags("12.1.0")).toBe(false)
    expect(npmSupportsDistTags("12.2.0")).toBe(true)
    expect(npmSupportsDistTags("13.0.0")).toBe(true)
    expect(npmSupportsDistTags("not-a-version")).toBe(false)
  })

  it("writes the candidate version and source identity into the packed metadata", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "taskfeed-release-"))
    try {
      mkdirSync(path.join(directory, "src"))
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "probe", version: "1.0.0" }, null, 2)}\n`)
      writeFileSync(path.join(directory, "src", "version.ts"), 'export const PLUGIN_VERSION = "1.0.0"\n')
      const source = "0123456789abcdef0123456789abcdef01234567"
      applyVersion("1.0.1", directory, source)
      expect(readPackageVersion(directory)).toBe("1.0.1")
      expect(readRuntimeVersion(directory)).toBe("1.0.1")
      const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as { gitHead?: string }
      expect(manifest.gitHead).toBe(source)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("release publication decisions", () => {
  const found = { code: 0, stdout: "1.0.0\n", stderr: "" }
  const missing = { code: 1, stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found" }
  const unauthorized = { code: 1, stdout: "", stderr: "npm error code E401\nUnable to authenticate" }
  const offline = { code: 1, stdout: "", stderr: "getaddrinfo ENOTFOUND registry.npmjs.org" }

  it("classifies registry results without treating every failure as unpublished", () => {
    expect(registryState(found)).toBe("found")
    expect(registryState(missing)).toBe("missing")
    expect(registryState(unauthorized)).toBe("error")
    expect(registryState(offline)).toBe("error")
  })

  it("requires a one-time bootstrap when the package is missing", () => {
    expect(decidePublication({ packageLookup: "missing", versionLookup: "missing" })).toBe("bootstrap")
    expect(decidePublication({ packageLookup: "error", versionLookup: "missing" })).toBe("error")
  })

  it("skips an existing version and publishes a new one", () => {
    expect(decidePublication({ packageLookup: "found", versionLookup: "found" })).toBe("skip")
    expect(decidePublication({ packageLookup: "found", versionLookup: "missing" })).toBe("publish")
    expect(decidePublication({ packageLookup: "found", versionLookup: "error" })).toBe("error")
  })

  it("verifies source and tarball identity before skipping an already published candidate", () => {
    const published = {
      versionLookup: "found" as const,
      sourceSha: "abc",
      publishedGitHead: "abc",
      integrity: "sha512-abc",
      publishedIntegrity: "sha512-abc",
    }
    expect(candidatePublicationDecision({ versionLookup: "missing", sourceSha: "abc" })).toBe("publish")
    expect(candidatePublicationDecision({ versionLookup: "error", sourceSha: "abc" })).toBe("error")
    expect(candidatePublicationDecision(published)).toBe("skip")
    expect(candidatePublicationDecision({ ...published, publishedGitHead: "def" })).toBe("error")
    expect(candidatePublicationDecision({ ...published, publishedIntegrity: "sha512-def" })).toBe("error")
    expect(candidatePublicationDecision({ ...published, integrity: "" })).toBe("error")
    expect(candidatePublicationDecision({ ...published, publishedIntegrity: undefined })).toBe("error")
  })

  it("refuses a historical source unless the candidate is already published", () => {
    expect(sourceRollbackDecision({})).toBe("current")
    expect(sourceRollbackDecision({ publishedSource: "abc", candidateSource: "abc" })).toBe("current")
    expect(sourceRollbackDecision({ publishedSource: "abc", candidateSource: "def", containsPublished: true })).toBe("forward")
    expect(sourceRollbackDecision({ publishedSource: "abc", candidateSource: "def", containsPublished: false })).toBe("stale")
    expect(sourceRollbackDecision({ publishedSource: "abc", candidateSource: "def" })).toBe("unverified")
    expect(sourceRollbackDecision({ publishedSource: "abc" })).toBe("unverified")
  })
})

describe("stable promotion decisions", () => {
  it("promotes forward, treats an equal latest as idempotent and refuses downgrades", () => {
    expect(promotionDecision({ version: "2.2.1", latest: "2.2.0" })).toBe("promote")
    expect(promotionDecision({ version: "2.2.1", latest: "2.2.1" })).toBe("current")
    expect(promotionDecision({ version: "2.2.0", latest: "2.2.1" })).toBe("downgrade")
    expect(promotionDecision({ version: "2.2.1" })).toBe("promote")
  })

  it("refuses prerelease and malformed promotion targets", () => {
    expect(promotionDecision({ version: "2.2.0-beta.1", latest: "2.2.0" })).toBe("invalid")
    expect(promotionDecision({ version: "v2.2.1", latest: "2.2.0" })).toBe("invalid")
  })

  it("requires the tag, release metadata and registry identity to agree", () => {
    const recorded = {
      releaseSource: "abc123",
      releaseIntegrity: "sha512-abc",
      tagSource: "abc123",
      registryGitHead: "abc123",
      registryIntegrity: "sha512-abc",
    }
    expect(promotionIdentityDecision(recorded)).toBe("match")
    expect(promotionIdentityDecision({ ...recorded, tagSource: "def456" })).toBe("mismatch")
    expect(promotionIdentityDecision({ ...recorded, registryGitHead: "def456" })).toBe("mismatch")
    expect(promotionIdentityDecision({ ...recorded, registryIntegrity: "sha512-def" })).toBe("mismatch")
    expect(promotionIdentityDecision({ ...recorded, tagSource: undefined })).toBe("unverified")
    expect(promotionIdentityDecision({ ...recorded, registryIntegrity: undefined })).toBe("unverified")
    expect(promotionIdentityDecision({ ...recorded, releaseIntegrity: undefined })).toBe("invalid")
  })
})

describe("release metadata recovery decisions", () => {
  it("keeps a version already on latest stable and creates new metadata as prerelease", () => {
    expect(releaseStatusDecision({ latestState: "found", latest: "2.2.0", version: "2.2.0" })).toBe("stable")
    expect(releaseStatusDecision({ latestState: "found", latest: "2.1.0", version: "2.2.1" })).toBe("prerelease")
    expect(releaseStatusDecision({ latestState: "missing", version: "2.2.1" })).toBe("prerelease")
    expect(releaseStatusDecision({ latestState: "error", version: "2.2.1" })).toBe("error")
  })
})

describe("release notes metadata", () => {
  it("reads the source commit and registry integrity recorded for a candidate", () => {
    const body = [
      "## What changed",
      "",
      "Source commit: 0123456789abcdef0123456789abcdef01234567",
      "Registry integrity: sha512-abc123+/=",
    ].join("\n")
    expect(parseReleaseNotes(body)).toEqual({
      source: "0123456789abcdef0123456789abcdef01234567",
      integrity: "sha512-abc123+/=",
    })
  })

  it("refuses release notes without verifiable metadata", () => {
    expect(parseReleaseNotes("Source commit: 0123456")).toBeUndefined()
    expect(parseReleaseNotes("Registry integrity: sha512-abc")).toBeUndefined()
  })
})
