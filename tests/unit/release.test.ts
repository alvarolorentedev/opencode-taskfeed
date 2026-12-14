import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  assertConsistentVersions,
  baselineFailure,
  candidateDecision,
  mergeReleaseMetadata,
  parseReleaseNotes,
  parseRemoteRef,
  promotionDecision,
  promotionIdentityDecision,
  publicationOutcome,
  publishRejected,
  readPackageVersion,
  readRuntimeVersion,
  recoveryDecision,
  registryState,
  syncVersion,
  tarballIntegrity,
} from "../../scripts/release.js"

const found = { code: 0, stdout: "1.0.0\n", stderr: "" }
const missing = { code: 1, stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found" }
const unauthorized = { code: 1, stdout: "", stderr: "npm error code E401\nUnable to authenticate" }

describe("version identity", () => {
  it("writes the release version, runtime version and source commit together", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "taskfeed-release-"))
    try {
      mkdirSync(path.join(directory, "src"))
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "probe", version: "1.0.0" }, null, 2)}\n`)
      writeFileSync(path.join(directory, "src", "version.ts"), 'export const PLUGIN_VERSION = "1.0.0"\n')
      const source = "0123456789abcdef0123456789abcdef01234567"
      syncVersion("1.0.1", source, directory)
      expect(readPackageVersion(directory)).toBe("1.0.1")
      expect(readRuntimeVersion(directory)).toBe("1.0.1")
      expect(assertConsistentVersions(directory)).toBe("1.0.1")
      const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as { gitHead?: string }
      expect(manifest.gitHead).toBe(source)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects mismatched package and runtime versions", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "taskfeed-release-"))
    try {
      mkdirSync(path.join(directory, "src"))
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ version: "1.0.0" }, null, 2)}\n`)
      writeFileSync(path.join(directory, "src", "version.ts"), 'export const PLUGIN_VERSION = "1.0.1"\n')
      expect(() => assertConsistentVersions(directory)).toThrow(/does not match/u)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("computes the sha512 integrity of the exact tarball", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "taskfeed-release-"))
    try {
      const tarball = path.join(directory, "package.tgz")
      writeFileSync(tarball, "packed bytes")
      expect(tarballIntegrity(tarball)).toMatch(/^sha512-[A-Za-z0-9+/]+={0,2}$/u)
      expect(tarballIntegrity(tarball)).toBe(tarballIntegrity(tarball))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("registry safety", () => {
  it("separates missing versions from registry or authentication failures", () => {
    expect(registryState(found)).toBe("found")
    expect(registryState(missing)).toBe("missing")
    expect(registryState(unauthorized)).toBe("error")
  })

  it("publishes only unpublished versions and reuses an identical published version", () => {
    const published = {
      versionLookup: "found" as const,
      source: "abc",
      gitHead: "abc",
      integrity: "sha512-abc",
      publishedIntegrity: "sha512-abc",
    }
    expect(candidateDecision({ versionLookup: "missing", source: "abc" })).toBe("publish")
    expect(candidateDecision({ versionLookup: "error", source: "abc" })).toBe("error")
    expect(candidateDecision(published)).toBe("existing")
    expect(candidateDecision({ ...published, gitHead: "def" })).toBe("error")
    expect(candidateDecision({ ...published, publishedIntegrity: "sha512-def" })).toBe("error")
    expect(candidateDecision({ ...published, integrity: "" })).toBe("error")
  })

  it("treats accepted-but-invisible publishes as pending without a republish", () => {
    expect(publicationOutcome({ versionLookup: "missing", accepted: true })).toBe("pending")
    expect(publicationOutcome({ versionLookup: "missing", accepted: false })).toBe("error")
    expect(
      publicationOutcome({
        versionLookup: "found",
        accepted: false,
        source: "abc",
        gitHead: "abc",
        integrity: "sha512-abc",
        publishedIntegrity: "sha512-abc",
      }),
    ).toBe("verified")
  })

  it("verifies an already published version and rejects mismatched bytes", () => {
    const input = {
      versionLookup: "found" as const,
      accepted: true,
      source: "abc",
      gitHead: "abc",
      integrity: "sha512-abc",
      publishedIntegrity: "sha512-abc",
    }
    expect(publicationOutcome(input)).toBe("verified")
    expect(publicationOutcome({ ...input, publishedIntegrity: "sha512-def" })).toBe("error")
    expect(publicationOutcome({ ...input, versionLookup: "error" })).toBe("pending")
  })
})

describe("interrupted publication", () => {
  const recorded = {
    source: "abc123",
    integrity: "sha512-abc",
    recordedSource: "abc123",
    recordedIntegrity: "sha512-abc",
  }

  it("resumes only when no publish was accepted", () => {
    expect(recoveryDecision({ ...recorded, versionLookup: "missing" })).toBe("resume")
    expect(recoveryDecision({ ...recorded, recordedState: "not-attempted", versionLookup: "missing" })).toBe("resume")
    expect(recoveryDecision({ ...recorded, recordedState: "rejected", versionLookup: "missing" })).toBe("resume")
  })

  it("treats accepted and ambiguous attempts as pending without a republish", () => {
    expect(recoveryDecision({ ...recorded, recordedState: "accepted", versionLookup: "missing" })).toBe("pending")
    expect(recoveryDecision({ ...recorded, recordedState: "attempted", versionLookup: "missing" })).toBe("pending")
  })

  it("never republishes a version npm already accepted", () => {
    expect(
      recoveryDecision({
        ...recorded,
        recordedState: "accepted",
        versionLookup: "found",
        gitHead: "abc123",
        publishedIntegrity: "sha512-abc",
      }),
    ).toBe("published")
    expect(
      recoveryDecision({ ...recorded, versionLookup: "found", gitHead: "abc123", publishedIntegrity: "sha512-def" }),
    ).toBe("invalid")
    expect(recoveryDecision({ ...recorded, versionLookup: "found", gitHead: "def456", publishedIntegrity: "sha512-abc" })).toBe(
      "invalid",
    )
  })

  it("refuses to recover from a different recorded candidate or tarball", () => {
    expect(recoveryDecision({ ...recorded, recordedSource: "def456", versionLookup: "missing" })).toBe("invalid")
    expect(recoveryDecision({ ...recorded, recordedIntegrity: "sha512-def", versionLookup: "missing" })).toBe("invalid")
    expect(recoveryDecision({ ...recorded, integrity: "", versionLookup: "missing" })).toBe("invalid")
    expect(recoveryDecision({ ...recorded, versionLookup: "error" })).toBe("invalid")
  })

  it("keeps an accepted publish on verification while npm metadata is delayed", () => {
    const lookups = [
      { versionLookup: "missing" as const, gitHead: "", publishedIntegrity: "" },
      { versionLookup: "missing" as const, gitHead: "", publishedIntegrity: "" },
      { versionLookup: "found" as const, gitHead: "abc123", publishedIntegrity: "sha512-abc" },
    ]
    const decisions = lookups.map((lookup) => recoveryDecision({ ...recorded, recordedState: "accepted", ...lookup }))
    expect(decisions).toEqual(["pending", "pending", "published"])
    expect(decisions).not.toContain("resume")
  })

  it("only resumes a rejected publish for errors that could not accept it", () => {
    expect(publishRejected("npm error code E401")).toBe(true)
    expect(publishRejected("npm error code EOTP")).toBe(true)
    expect(publishRejected("npm error code E403\ncannot publish over previously published version")).toBe(false)
    expect(publishRejected("npm error network request to https://registry.npmjs.org failed")).toBe(false)
  })
})

describe("promotion", () => {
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
    expect(promotionIdentityDecision({ ...recorded, releaseIntegrity: undefined })).toBe("invalid")
  })

  it("reads the source commit and registry integrity recorded for a candidate", () => {
    const body = "## What changed\n\nSource commit: 0123456789abcdef0123456789abcdef01234567\nRegistry integrity: sha512-abc123+/="
    expect(parseReleaseNotes(body)).toEqual({
      source: "0123456789abcdef0123456789abcdef01234567",
      integrity: "sha512-abc123+/=",
    })
    expect(parseReleaseNotes("Source commit: 0123456")).toBeUndefined()
  })

  it("completes partial release metadata without duplicating recorded identity", () => {
    const metadata = {
      version: "2.2.4",
      source: "0123456789abcdef0123456789abcdef01234567",
      integrity: "sha512-abc123+/=",
    }
    const notes = mergeReleaseMetadata("## What changed\n", metadata)
    expect(parseReleaseNotes(notes)).toEqual({ source: metadata.source, integrity: metadata.integrity })
    expect(mergeReleaseMetadata(notes, metadata)).toBe(notes)
    expect(
      parseReleaseNotes(
        mergeReleaseMetadata(`Source commit: ${metadata.source}\n`, metadata),
      ),
    ).toEqual({ source: metadata.source, integrity: metadata.integrity })
  })

  it("records and replaces the durable publish state without duplicating it", () => {
    const metadata = {
      version: "2.2.4",
      source: "0123456789abcdef0123456789abcdef01234567",
      integrity: "sha512-abc123+/=",
      publishState: "attempted" as const,
    }
    const attempted = mergeReleaseMetadata("## What changed\n", metadata)
    expect(parseReleaseNotes(attempted)).toMatchObject({ source: metadata.source, publishState: "attempted" })
    const accepted = mergeReleaseMetadata(attempted, { ...metadata, publishState: "accepted" })
    expect(accepted.match(/^Publish state:/gmu)).toHaveLength(1)
    expect(parseReleaseNotes(accepted)?.publishState).toBe("accepted")
  })
})

describe("release baseline", () => {
  it("resolves annotated and lightweight tags to the tagged commit", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "taskfeed-baseline-"))
    const origin = path.join(directory, "origin.git")
    const repo = path.join(directory, "repo")
    const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim()
    try {
      git("init", "--bare", origin)
      git("init", repo)
      git("-C", repo, "config", "user.email", "release@example.com")
      git("-C", repo, "config", "user.name", "Release Test")
      git("-C", repo, "commit", "--allow-empty", "-m", "one")
      const annotatedCommit = git("-C", repo, "rev-parse", "HEAD")
      git("-C", repo, "tag", "-a", "v1.0.0", "-m", "1.0.0")
      git("-C", repo, "commit", "--allow-empty", "-m", "two")
      const lightweightCommit = git("-C", repo, "rev-parse", "HEAD")
      git("-C", repo, "tag", "v1.0.1")
      git("-C", repo, "push", origin, "--tags")
      const output = git(
        "-C",
        repo,
        "ls-remote",
        origin,
        "refs/tags/v1.0.0",
        "refs/tags/v1.0.0^{}",
        "refs/tags/v1.0.1",
        "refs/tags/v1.0.1^{}",
      )
      expect(parseRemoteRef(output, "refs/tags/v1.0.0")).toBe(annotatedCommit)
      expect(parseRemoteRef(output, "refs/tags/v1.0.1")).toBe(lightweightCommit)
      expect(parseRemoteRef(output, "refs/tags/v9.9.9")).toBe("")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("fails closed when npm serves a version whose tag is missing or elsewhere", () => {
    expect(baselineFailure({ version: "2.2.5", gitHead: "f67d6c4" })).toMatch(/v2\.2\.5 is missing/u)
    expect(baselineFailure({ version: "2.2.5", gitHead: "f67d6c4", tagSource: "74d0a7c" })).toMatch(
      /v2\.2\.5 points at 74d0a7c/u,
    )
    expect(baselineFailure({ version: "2.2.5", gitHead: "f67d6c4", tagSource: "f67d6c4" })).toBeUndefined()
    expect(baselineFailure({ version: "2.2.5" })).toMatch(/without a gitHead/u)
  })
})
