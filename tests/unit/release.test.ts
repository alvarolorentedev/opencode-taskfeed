import { describe, expect, it } from "vitest"
import {
  decidePublication,
  registryState,
  releaseInfo,
  versionInfo,
} from "../../scripts/release.js"

describe("release versioning", () => {
  it("maps stable and prerelease versions to the correct npm dist-tag", () => {
    expect(versionInfo("0.1.0-alpha.1")).toEqual({
      version: "0.1.0-alpha.1",
      distTag: "next",
      prerelease: true,
    })
    expect(versionInfo("0.1.0-beta.1").distTag).toBe("next")
    expect(versionInfo("1.2.3")).toEqual({ version: "1.2.3", distTag: "latest", prerelease: false })
    expect(versionInfo("0.1.1").distTag).toBe("latest")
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
})
