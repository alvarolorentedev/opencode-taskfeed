import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parse as parseYaml } from "yaml"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const workflows = path.join(root, ".github/workflows")
const workflow = (name: string) => parseYaml(readFileSync(path.join(workflows, name), "utf8")) as any
const steps = (name: string) => workflow(name).jobs.publish?.steps ?? workflow(name).jobs.promote?.steps
const runs = (name: string) => steps(name).map((step: any) => step.run ?? "").join("\n")
const checkout = (name: string) => steps(name).find((step: any) => step.uses === "actions/checkout@v6")
const releaseConfig = () => JSON.parse(readFileSync(path.join(root, ".releaserc.json"), "utf8")) as any

describe("release candidate workflow", () => {
  it("runs only for package-affecting main pushes and manual releases", () => {
    const release = workflow("release.yml")
    expect(release.on.push.branches).toEqual(["main"])
    expect(release.on.push.tags).toBeUndefined()
    expect(release.on.push.paths).toContain("src/**")
    expect(release.on.push.paths).toContain("package.json")
    expect(release.on.push.paths).toContain("!**/*.md")
    expect(release.on.push.paths.some((entry: string) => entry.startsWith("docs/"))).toBe(false)
    expect(release.on).toHaveProperty("workflow_dispatch")
    expect(release.on.workflow_dispatch.inputs.recover.type).toBe("string")
  })

  it("releases the newest main with semantic-release instead of custom version allocation", () => {
    const release = workflow("release.yml")
    expect(release.jobs.publish.if).toBe("github.ref == 'refs/heads/main'")
    expect(release.jobs.publish.environment).toBe("npm")
    expect(checkout("release.yml").with).toMatchObject({ ref: "main", "fetch-depth": 0 })
    const text = runs("release.yml")
    expect(text).toContain("bun run release")
    expect(text).toContain("npm@11.21.3")
    expect(text).not.toContain("npm@latest")
    for (const removed of ["plan-candidate", "apply-version", "release-status", "npm pack", "npm publish", "git tag", "gh release"]) {
      expect(text).not.toContain(removed)
    }
  })

  it("lints the release commits before semantic-release", () => {
    const text = runs("release.yml")
    expect(text).toContain("commitlint --from")
    expect(text.indexOf("commitlint")).toBeLessThan(text.indexOf("bun run release"))
  })

  it("shares one serialized release lock and least-privilege OIDC permissions", () => {
    const release = workflow("release.yml")
    const promote = workflow("promote.yml")
    expect(release.concurrency).toEqual({ group: "npm-release", "cancel-in-progress": false, queue: "max" })
    expect(promote.concurrency).toEqual({ group: "npm-release", "cancel-in-progress": false, queue: "max" })
    expect(release.permissions).toEqual({ contents: "write", "id-token": "write" })
    expect(promote.permissions).toEqual({ contents: "write", "id-token": "write" })
  })
})

describe("release configuration", () => {
  it("uses semantic-release plugins for the version, notes, tarball and GitHub release", () => {
    const config = releaseConfig()
    expect(config.branches).toEqual([{ name: "main", channel: "next" }])
    const names = config.plugins.map((plugin: any) => (Array.isArray(plugin) ? plugin[0] : plugin))
    // The draft release keeps the exact tarball before npm publishes it.
    expect(names.indexOf("@semantic-release/github")).toBeLessThan(names.indexOf("@semantic-release/exec"))
    expect(names).toContain("@semantic-release/npm")
    const exec = config.plugins.find((plugin: any) => plugin[0] === "@semantic-release/exec")[1]
    expect(exec.verifyConditionsCmd).toContain("baseline-check")
    expect(exec.prepareCmd).toContain("sync-version")
    expect(exec.prepareCmd).toContain("bun run check")
    expect(exec.prepareCmd).toContain("bun run build")
    expect(exec.publishCmd).toContain("publish-candidate")
    expect(exec.successCmd).toContain("record-release")
    const npm = config.plugins.find((plugin: any) => plugin[0] === "@semantic-release/npm")[1]
    expect(npm).toEqual({ npmPublish: false, tarballDir: "dist/release" })
    const github = config.plugins.find((plugin: any) => plugin[0] === "@semantic-release/github")[1]
    expect(github.draftRelease).toBe(true)
    expect(github.assets[0].path).toBe("dist/release/*.tgz")
    // The token stays contents/id-token only, so the issue/PR comment hooks
    // (which need issues:write and pull-requests:write) must be disabled.
    expect(github.successCommentCondition).toBe(false)
    expect(github.failCommentCondition).toBe(false)
  })

  it("publishes the draft release without moving GitHub Latest", () => {
    const script = readFileSync(path.join(root, "scripts/release.ts"), "utf8")
    expect(script).toContain("--draft=false")
    expect(script).toContain("--latest=false")
    expect(script).toContain("refs/tags/${tag}")
  })

  it("records the tested candidate before publishing so an interrupted publish stays recoverable", () => {
    const script = readFileSync(path.join(root, "scripts/release.ts"), "utf8")
    expect(script.indexOf("persistCandidate(attempted)")).toBeGreaterThan(script.indexOf('"verify:pack"'))
    expect(script.indexOf("persistCandidate(attempted)")).toBeLessThan(script.indexOf("const published = npm(["))
    expect(script).toContain("Publish state:")
    expect(script).toContain("recover-candidate")
    expect(script).toContain("baseline-check")
  })

  it("recovers exactly one tagged version without rerunning semantic-release", () => {
    const release = workflow("release.yml")
    expect(release.on.workflow_dispatch.inputs.recover.required).not.toBe(true)
    expect(runs("release.yml")).toContain('recover-candidate "${{ inputs.recover }}"')
    const publish = steps("release.yml").find((step: any) => step.name === "Release")
    expect(publish.if).toContain("inputs.recover")
  })
})

describe("promotion workflow", () => {
  it("requires an exact version and trusted main", () => {
    const promote = workflow("promote.yml")
    expect(promote.on.workflow_dispatch.inputs.version.required).toBe(true)
    expect(promote.on.push).toBeUndefined()
    expect(promote.jobs.promote.if).toBe("github.ref == 'refs/heads/main'")
  })

  it("installs dependencies before validating, moving only latest and verifying tags", () => {
    const text = runs("promote.yml")
    expect(text).toContain("bun install --frozen-lockfile")
    expect(text.indexOf("bun install --frozen-lockfile")).toBeLessThan(text.indexOf("promote-check"))
    expect(text).toContain("merge-base --is-ancestor")
    expect(text).toContain("promote-check")
    expect(text).toContain("npm dist-tag add")
    expect(text).toContain("--prerelease=false")
    expect(text).toContain("--draft=false")
    expect(text).toContain("verify-promotion")
    expect(text).toContain("npm@11.21.3")
    expect(text).not.toContain("npm@latest")
    expect(text.indexOf("verify-promotion")).toBeLessThan(text.indexOf("gh release edit"))
    expect(text).not.toContain("gh release create")
    expect(text).not.toContain("npm publish")
    expect(text).not.toContain("git push")
  })
})

describe("commit linting", () => {
  it("lints the actual pull request commits in CI", () => {
    const ci = workflow("ci.yml")
    const checkoutStep = ci.jobs.test.steps.find((step: any) => step.uses === "actions/checkout@v6")
    expect(checkoutStep.with["fetch-depth"]).toBe(0)
    const text = ci.jobs.test.steps.map((step: any) => step.run ?? "").join("\n")
    expect(text).toContain("commitlint --from")
    expect(text).toContain("pull_request.base.sha")
    expect(text).toContain("pull_request.head.sha")
  })
})
