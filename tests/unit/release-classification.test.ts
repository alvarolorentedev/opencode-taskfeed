import { analyzeCommits } from "@semantic-release/commit-analyzer"
import { describe, expect, it } from "vitest"

const silentLogger = {
  log: () => {},
  success: () => {},
  warn: () => {},
  error: () => {},
  scope: () => silentLogger,
}

async function classify(message: string) {
  return analyzeCommits(
    { preset: "conventionalcommits" },
    { commits: [{ message, hash: "fixture" }], cwd: process.cwd(), logger: silentLogger } as never,
  )
}

describe("semantic-release commit classification", () => {
  it("maps package-affecting conventional commits to SemVer releases", async () => {
    expect(await classify("fix(release): repair the packed artifact")).toBe("patch")
    expect(await classify("perf(registry): avoid a repeated lookup")).toBe("patch")
    expect(await classify("feat(cli): add an explicit output flag")).toBe("minor")
    expect(await classify("feat(cli)!: rename the output flag")).toBe("major")
    expect(await classify("fix(api): remove a deprecated export\n\nBREAKING CHANGE: use the new export")).toBe("major")
  })

  it("does not publish docs-only, test-only, CI or internal chores", async () => {
    expect(await classify("docs: explain the release policy")).toBeNull()
    expect(await classify("test: cover the promotion guard")).toBeNull()
    expect(await classify("ci: run commitlint")).toBeNull()
    expect(await classify("chore(deps): refresh the lockfile")).toBeNull()
    expect(await classify("refactor(core): move a helper")).toBeNull()
  })

  it("ignores native merge commits because the merged commits carry the release intent", async () => {
    expect(await classify("Merge pull request #50 from owner/branch")).toBeNull()
    expect(await classify('Merge branch "main" into feature')).toBeNull()
  })
})
