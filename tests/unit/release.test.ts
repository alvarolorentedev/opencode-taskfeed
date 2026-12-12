import { describe, expect, it } from "vitest"
import {
  allocateCandidateVersion,
  applyProvenanceSource,
  assertDistTagUnchanged,
  assertHeadNotReleased,
  assertPublishedIdentity,
  bumpVersion,
  compareSemver,
  decidePublication,
  formatReleaseManifest,
  highestVersion,
  packageAffecting,
  parseReleaseManifest,
  parseSemver,
  provenanceSource,
  registryState,
  releaseInfo,
  resolveRecoverySource,
  tarballIntegrity,
  validatePromotion,
  versionInfo,
} from "../../scripts/release.js"

describe("release channels", () => {
  it("publishes ordinary candidate versions to next and marks them prerelease", () => {
    expect(versionInfo("0.10.2")).toEqual({ version: "0.10.2", distTag: "next", prerelease: true })
    expect(versionInfo("0.10.2", "candidate").distTag).toBe("next")
    expect(versionInfo("0.10.2", "stable")).toEqual({ version: "0.10.2", distTag: "latest", prerelease: false })
  })

  it("rejects malformed tags instead of treating every v* tag as a release", () => {
    for (const tag of ["v1.2", "v01.2.3", "v1.2.3-01", "release-1.2.3", "1.2.3"]) {
      expect(() => releaseInfo(tag, "1.2.3", "1.2.3")).toThrow()
    }
  })

  it("requires the tag, package version and runtime version to match", () => {
    expect(releaseInfo("v0.1.0-alpha.1", "0.1.0-alpha.1", "0.1.0-alpha.1").distTag).toBe("next")
    expect(() => releaseInfo("v0.1.0-alpha.2", "0.1.0-alpha.1", "0.1.0-alpha.1")).toThrow(/package\.json/u)
    expect(() => releaseInfo("v0.1.0-alpha.1", "0.1.0-alpha.1", "0.1.0")).toThrow(/src\/version\.ts/u)
  })
})

describe("candidate version allocation", () => {
  const base = { packageVersion: "0.10.1", tags: ["0.10.1"], next: "0.10.1", latest: "0.10.1" }

  it("parses and orders semantic versions, including prereleases", () => {
    expect(parseSemver("1.2.3-alpha.2+build.5").prerelease).toEqual(["alpha", "2"])
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0)
    expect(compareSemver("1.2.3", "1.2.4")).toBeLessThan(0)
    expect(compareSemver("1.2.3-alpha.2", "1.2.3")).toBeLessThan(0)
    expect(compareSemver("1.2.3-alpha.10", "1.2.3-alpha.9")).toBeGreaterThan(0)
    expect(compareSemver("1.2.3-alpha", "1.2.3-alpha.1")).toBeLessThan(0)
    expect(() => parseSemver("1.2")).toThrow()
    expect(highestVersion(["0.10.1", "0.9.9", "junk", "0.10.2-alpha.1"])).toBe("0.10.2-alpha.1")
  })

  it("allocates ordinary patch, minor and major versions above every tag", () => {
    expect(bumpVersion("0.10.1", "patch")).toBe("0.10.2")
    expect(bumpVersion("0.10.1", "minor")).toBe("0.11.0")
    expect(bumpVersion("0.10.1", "major")).toBe("1.0.0")
    expect(allocateCandidateVersion({ ...base, bump: "patch" })).toBe("0.10.2")
    expect(allocateCandidateVersion({ ...base, bump: "minor" })).toBe("0.11.0")
    expect(allocateCandidateVersion({ ...base, bump: "major" })).toBe("1.0.0")
    expect(
      allocateCandidateVersion({ ...base, bump: "patch", tags: ["0.10.1", "0.10.4"], next: "0.10.4", latest: "0.10.1" }),
    ).toBe("0.10.5")
  })

  it("supports exact-version recovery without moving next or latest backwards", () => {
    expect(allocateCandidateVersion({ ...base, bump: "patch", requested: "0.10.2" })).toBe("0.10.2")
    expect(allocateCandidateVersion({ ...base, bump: "patch", requested: "0.10.1" })).toBe("0.10.1")
    expect(() =>
      allocateCandidateVersion({ ...base, bump: "patch", requested: "0.10.0" }),
    ).toThrow(/backwards/u)
    expect(() =>
      allocateCandidateVersion({ ...base, bump: "patch", requested: "0.10.2-alpha.1" }),
    ).toThrow(/ordinary/u)
  })

  it("rejects stale candidates and untagged published next versions", () => {
    expect(() =>
      allocateCandidateVersion({ ...base, bump: "patch", tags: ["0.10.1"], next: "0.11.0" }),
    ).toThrow(/without an immutable tag/u)
    expect(() =>
      allocateCandidateVersion({ ...base, bump: "patch", tags: ["0.10.1"], next: "0.10.9" }),
    ).toThrow(/without an immutable tag/u)
    expect(() =>
      allocateCandidateVersion({ ...base, bump: "patch", latest: "0.10.3" }),
    ).toThrow(/older than @latest/u)
  })
})

describe("rerun handling", () => {
  it("does not allocate a duplicate candidate for an already released commit", () => {
    expect(() => assertHeadNotReleased([], undefined)).not.toThrow()
    expect(() => assertHeadNotReleased(["v0.10.2"], "0.10.2")).not.toThrow()
    expect(() => assertHeadNotReleased(["v0.10.2"], undefined)).toThrow(/already has release tag/u)
    expect(() => assertHeadNotReleased(["v0.10.2"], "0.10.3")).toThrow(/already has release tag/u)
  })
})

describe("package-affecting changes", () => {
  it("releases source and build inputs but not docs-only or bookkeeping paths", () => {
    expect(packageAffecting(["src/core/state.ts"])).toBe(true)
    expect(packageAffecting(["scripts/release.ts"])).toBe(true)
    expect(packageAffecting(["package.json"])).toBe(true)
    expect(packageAffecting(["bun.lock"])).toBe(true)
    expect(packageAffecting(["tsconfig.json"])).toBe(true)
    expect(packageAffecting(["vite.gui.config.ts"])).toBe(true)
    expect(packageAffecting(["docs/development.md", "README.md"])).toBe(false)
    expect(packageAffecting(["tests/unit/release.test.ts"])).toBe(false)
    expect(packageAffecting([".github/workflows/release.yml"])).toBe(false)
    expect(packageAffecting([])).toBe(false)
    expect(packageAffecting(["src/index.ts", "docs/development.md"])).toBe(true)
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

  it("verifies the exact tarball and source of an existing version before skipping", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567"
    const published = { version: "0.10.2", gitHead: sha, integrity: "sha512-abc==" }
    expect(() =>
      assertPublishedIdentity({ version: "0.10.2", expectedIntegrity: "sha512-abc==", expectedSha: sha, published }),
    ).not.toThrow()
    expect(() =>
      assertPublishedIdentity({ version: "0.10.2", expectedIntegrity: "sha512-other==", expectedSha: sha, published }),
    ).toThrow(/different tarball integrity/u)
    expect(() =>
      assertPublishedIdentity({
        version: "0.10.2",
        expectedIntegrity: "sha512-abc==",
        expectedSha: "f".repeat(40),
        published,
      }),
    ).toThrow(/already exists at/u)
    expect(() =>
      assertPublishedIdentity({
        version: "0.10.2",
        expectedIntegrity: "sha512-abc==",
        expectedSha: sha,
        published: { integrity: "sha512-abc==" },
      }),
    ).not.toThrow()
  })

  it("never silently moves a dist-tag", () => {
    expect(() => assertDistTagUnchanged({ tag: "latest", before: "1.0.0", after: "1.0.0" })).not.toThrow()
    expect(() => assertDistTagUnchanged({ tag: "latest", before: "1.0.0", after: "1.0.1" })).toThrow(/changed/u)
    expect(() => assertDistTagUnchanged({ tag: "latest" })).not.toThrow()
  })
})

describe("exact-version recovery sources", () => {
  const source = "0123456789abcdef0123456789abcdef01234567"
  const head = "fedcba9876543210fedcba9876543210fedcba98"

  it("uses the immutable tag, then gitHead, then provenance, and rejects disagreement", () => {
    expect(resolveRecoverySource({ version: "0.10.2", head, tagSha: source })).toEqual({ source, checkout: true })
    expect(resolveRecoverySource({ version: "0.10.2", head: source, tagSha: source }).checkout).toBe(false)
    expect(resolveRecoverySource({ version: "0.10.2", head, gitHead: source })).toEqual({ source, checkout: true })
    expect(resolveRecoverySource({ version: "0.10.2", head, provenanceSha: source })).toEqual({
      source,
      checkout: true,
    })
    expect(() => resolveRecoverySource({ version: "0.10.2", head, tagSha: source, gitHead: head })).toThrow(
      /disagreeing source records/u,
    )
  })

  it("fails closed instead of rebuilding an unknown published version from a newer main", () => {
    expect(() => resolveRecoverySource({ version: "0.10.2", head })).toThrow(/no immutable tag or provenance/u)
    expect(() => resolveRecoverySource({ version: "0.10.2", head, tagSha: "not-a-sha" })).toThrow(/Invalid recovery/u)
  })

  it("extracts the source commit from a signed SLSA provenance attestation", () => {
    const attestation = (input: { sha?: string; repository?: string; path?: string; type?: string }) => ({
      predicateType: "https://slsa.dev/provenance/v1",
      bundle: {
        dsseEnvelope: {
          payload: Buffer.from(
            JSON.stringify({
              predicateType: input.type ?? "https://slsa.dev/provenance/v1",
              predicate: {
                buildDefinition: {
                  externalParameters: {
                    workflow: {
                      repository: input.repository ?? "https://github.com/alvarolorentedev/opencode-taskfeed",
                      path: input.path ?? ".github/workflows/release.yml",
                    },
                  },
                  resolvedDependencies: input.sha ? [{ digest: { gitCommit: input.sha } }] : [],
                },
              },
            }),
          ).toString("base64"),
        },
      },
    })
    const registryPayload = (entries: unknown[]) => ({
      attestations: [
        {
          predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
          bundle: { dsseEnvelope: { payload: Buffer.from('{"predicateType":"other"}').toString("base64") } },
        },
        ...entries,
      ],
    })

    expect(provenanceSource(registryPayload([attestation({ sha: source })]))).toBe(source)
    expect(() => provenanceSource(registryPayload([attestation({})]))).toThrow(/does not record a source commit/u)
    expect(() =>
      provenanceSource(registryPayload([attestation({ sha: source, repository: "https://github.com/other/repo" })])),
    ).toThrow(/not https:\/\/github\.com\/alvarolorentedev/u)
    expect(() =>
      provenanceSource(registryPayload([attestation({ sha: source, path: ".github/workflows/other.yml" })])),
    ).toThrow(/not \.github\/workflows\/release\.yml/u)
    expect(() => provenanceSource({})).toThrow(/no provenance attestations/u)
  })

  it("points npm provenance at the exact released source commit", () => {
    const env: NodeJS.ProcessEnv = { GITHUB_SHA: "event-sha" }
    applyProvenanceSource(source, env)
    expect(env.GITHUB_SHA).toBe(source)
    expect(() => applyProvenanceSource("nope", env)).toThrow(/Invalid provenance source SHA/u)
  })
})

describe("artifact integrity and manifest", () => {
  const manifest = {
    version: "0.10.2",
    sha: "0123456789abcdef0123456789abcdef01234567",
    integrity: "sha512-abc+/def==",
  }

  it("computes npm-style sha512 integrity from the exact tarball bytes", () => {
    expect(tarballIntegrity(Buffer.from(""))).toBe(
      "sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==",
    )
    expect(tarballIntegrity(Buffer.from("abc"))).toBe(tarballIntegrity(Buffer.from("abc")))
    expect(tarballIntegrity(Buffer.from("abc"))).not.toBe(tarballIntegrity(Buffer.from("abd")))
  })

  it("round-trips and validates the release manifest asset", () => {
    expect(parseReleaseManifest(formatReleaseManifest(manifest))).toEqual(manifest)
    expect(() => parseReleaseManifest("not json")).toThrow(/not valid JSON/u)
    expect(() => parseReleaseManifest('{"version":"0.10.2-alpha.1","sha":"' + manifest.sha + '","integrity":"sha512-abc"}')).toThrow(
      /invalid version/u,
    )
    expect(() => parseReleaseManifest('{"version":"0.10.2","sha":"nope","integrity":"sha512-abc"}')).toThrow(
      /invalid source SHA/u,
    )
    expect(() =>
      parseReleaseManifest('{"version":"0.10.2","sha":"' + manifest.sha + '","integrity":"md5-abc"}'),
    ).toThrow(/invalid tarball integrity/u)
  })
})

describe("stable promotion", () => {
  const manifest = {
    version: "0.10.2",
    sha: "0123456789abcdef0123456789abcdef01234567",
    integrity: "sha512-abc+/def==",
  }
  const published = { version: "0.10.2", gitHead: manifest.sha, integrity: manifest.integrity }
  const valid = {
    version: "0.10.2",
    latest: "0.10.1",
    published,
    manifest,
    tagSha: manifest.sha,
    onMain: true,
  }

  it("promotes a verified candidate that is newer than latest", () => {
    expect(validatePromotion(valid)).toBe("promote")
  })

  it("is idempotent when the candidate is already latest", () => {
    expect(validatePromotion({ ...valid, latest: "0.10.2" })).toBe("already-latest")
  })

  it("accepts a provenance-only publication and rejects a missing or mismatched source", () => {
    const provenanceOnly = { ...valid, published: { version: "0.10.2", integrity: manifest.integrity } }
    expect(() => validatePromotion(provenanceOnly)).toThrow(/no gitHead or provenance/u)
    expect(validatePromotion({ ...provenanceOnly, provenanceSha: manifest.sha })).toBe("promote")
    expect(() => validatePromotion({ ...provenanceOnly, provenanceSha: "f".repeat(40) })).toThrow(
      /Provenance source/u,
    )
  })

  it("refuses downgrades, prereleases and unverified candidates", () => {
    expect(() => validatePromotion({ ...valid, latest: "0.10.3" })).toThrow(/backwards/u)
    expect(() => validatePromotion({ ...valid, version: "0.10.2-alpha.1" })).toThrow(/ordinary/u)
    expect(() => validatePromotion({ ...valid, published: undefined })).toThrow(/not published/u)
    expect(() => validatePromotion({ ...valid, manifest: undefined })).toThrow(/No recorded/u)
    expect(() =>
      validatePromotion({ ...valid, published: { ...published, integrity: "sha512-other==" } }),
    ).toThrow(/does not match the recorded/u)
    expect(() => validatePromotion({ ...valid, tagSha: "f".repeat(40) })).toThrow(/Tag v0\.10\.2/u)
    expect(() => validatePromotion({ ...valid, onMain: false })).toThrow(/not on main/u)
    expect(() =>
      validatePromotion({ ...valid, published: { ...published, gitHead: "f".repeat(40) } }),
    ).toThrow(/Published source/u)
  })
})
