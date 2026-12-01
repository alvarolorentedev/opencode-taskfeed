import { describe, expect, it } from "vitest"
import { safeGitHubUrl } from "../../src/ui/links.js"

describe("safe GitHub links", () => {
  it("allows HTTPS issue and pull request URLs on github.com", () => {
    expect(safeGitHubUrl("https://github.com/owner/repo/issues/12")).toBe("https://github.com/owner/repo/issues/12")
    expect(safeGitHubUrl("https://github.com/owner/repo/pull/12")).toBe("https://github.com/owner/repo/pull/12")
  })

  it("rejects other hosts, protocols, credentials and unrelated paths", () => {
    expect(safeGitHubUrl("https://github.com.attacker.invalid/owner/repo/issues/12")).toBeUndefined()
    expect(safeGitHubUrl("http://github.com/owner/repo/issues/12")).toBeUndefined()
    expect(safeGitHubUrl("https://user@github.com/owner/repo/issues/12")).toBeUndefined()
    expect(safeGitHubUrl("https://github.com/owner/repo/settings")).toBeUndefined()
    expect(safeGitHubUrl("not a url")).toBeUndefined()
  })
})
