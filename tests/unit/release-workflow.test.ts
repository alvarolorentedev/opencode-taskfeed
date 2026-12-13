import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parse as parseYaml } from "yaml"

const workflows = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.github/workflows")
const workflow = (name: string) => parseYaml(readFileSync(path.join(workflows, name), "utf8")) as any
const steps = (name: string) => workflow(name).jobs.publish?.steps ?? workflow(name).jobs.promote?.steps
const runs = (name: string) => steps(name).map((step: any) => step.run ?? "").join("\n")
const stepRun = (name: string, stepName: string) =>
  steps(name).find((step: any) => step.name === stepName)?.run ?? ""

describe("release candidate workflow", () => {
  it("runs only for package-affecting main pushes and explicit recovery", () => {
    const release = workflow("release.yml")
    expect(release.on.push.branches).toEqual(["main"])
    expect(release.on.push.tags).toBeUndefined()
    expect(release.on.push.paths).toContain("src/**")
    expect(release.on.push.paths).toContain("package.json")
    expect(release.on.push.paths).toContain("!**/*.md")
    expect(release.on.push.paths.some((entry: string) => entry.startsWith("docs/"))).toBe(false)
    expect(release.on.workflow_dispatch.inputs.bump.default).toBe("patch")
    expect(release.on.workflow_dispatch.inputs.version.required).toBe(false)
    expect(release.on.workflow_dispatch.inputs.source_sha.required).toBe(false)
  })

  it("validates, packs once, publishes that tarball and records the candidate", () => {
    const text = runs("release.yml")
    expect(text).toContain("plan-candidate")
    expect(text).toContain("apply-version")
    expect(text).toContain("npm pack")
    expect(text).toContain("verify:pack")
    expect(text).toContain("publish-candidate")
    expect(text).toContain("git push origin")
    expect(text).toContain("gh release create")
    expect(text).toContain("--prerelease")
  })

  it("shares one serialized release lock and least-privilege OIDC permissions", () => {
    const release = workflow("release.yml")
    const promote = workflow("promote.yml")
    expect(release.concurrency).toEqual({ group: "npm-release", "cancel-in-progress": false, queue: "max" })
    expect(promote.concurrency).toEqual({ group: "npm-release", "cancel-in-progress": false, queue: "max" })
    expect(release.permissions).toEqual({ contents: "write", "id-token": "write" })
    expect(promote.permissions).toEqual({ contents: "write", "id-token": "write" })
  })

  it("publishes the newest main source and verifies tag identity before any npm write", () => {
    const release = workflow("release.yml")
    expect(release.jobs.publish.if).toBe("github.ref == 'refs/heads/main'")
    const names = steps("release.yml").map((step: any) => step.name)
    const select = names.indexOf("Select source commit")
    const tagger = names.indexOf("Configure tagger identity")
    const identity = names.indexOf("Verify candidate identity")
    const publish = names.indexOf("Publish candidate to npm @next")
    expect(select).toBeGreaterThanOrEqual(0)
    expect(tagger).toBeGreaterThan(select)
    expect(identity).toBeGreaterThan(tagger)
    expect(publish).toBeGreaterThan(identity)
    const text = runs("release.yml")
    expect(text).toContain('target="${SOURCE_SHA:-origin/main}"')
    expect(text).not.toContain("EVENT_SHA")
    expect(text).toContain('git config user.name "github-actions[bot]"')
    expect(text).toContain('test "$(git rev-list -n 1 "$TAG")" = "$SOURCE_SHA"')
    expect(text).toContain('test "$INTEGRITY" = "$PACKED_INTEGRITY"')
  })

  it("recovers metadata without downgrading an existing release", () => {
    const text = runs("release.yml")
    expect(text).not.toContain('gh release edit "$TAG" --prerelease')
    expect(text).toContain('gh release edit "$TAG" --notes-file "$BODY"')
    expect(text).toContain('release-status "$VERSION"')
    expect(text).toContain('if [ "$STATUS" = "stable=true" ]')
  })

  it("recreates a missing release with the registry-derived stability and no npm writes", () => {
    const recovery = stepRun("release.yml", "Tag and record the candidate")
    expect(recovery.indexOf('gh release view "$TAG"')).toBeLessThan(
      recovery.indexOf('release-status "$VERSION"'),
    )
    expect(recovery.indexOf('release-status "$VERSION"')).toBeLessThan(
      recovery.indexOf('gh release create "$TAG"'),
    )
    expect(recovery).toContain('gh release create "$TAG" --verify-tag --title "$TAG" --notes-file "$BODY"')
    expect(recovery).toContain('gh release create "$TAG" --verify-tag --prerelease --title "$TAG" --notes-file "$BODY"')
    expect(recovery).not.toContain("npm publish")
    expect(recovery).not.toContain("npm dist-tag")
    expect(recovery).not.toContain("git tag -f")
    expect(recovery).not.toContain("--force")
  })
})

describe("promotion workflow", () => {
  it("requires an exact version and trusted main", () => {
    const promote = workflow("promote.yml")
    expect(promote.on.workflow_dispatch.inputs.version.required).toBe(true)
    expect(promote.on.push).toBeUndefined()
    expect(promote.jobs.promote.if).toBe("github.ref == 'refs/heads/main'")
  })

  it("validates the published candidate, moves only latest and verifies registry tags", () => {
    const text = runs("promote.yml")
    expect(text).toContain("merge-base --is-ancestor")
    expect(text).toContain("promote-check")
    expect(text).toContain("npm dist-tag add")
    expect(text).toContain("--prerelease=false")
    expect(text).toContain("verify-promotion")
    expect(text).not.toContain("npm publish")
    expect(text).not.toContain("git push")
  })
})
