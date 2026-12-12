import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

const root = path.resolve(import.meta.dirname, "../..")
const readWorkflow = (name: string): { source: string; workflow: Record<string, any> } => {
  const source = readFileSync(path.join(root, ".github", "workflows", name), "utf8")
  return { source, workflow: parse(source) as Record<string, any> }
}

describe("release workflows", () => {
  it("publishes candidates only from main pushes or manual dispatch", () => {
    const { workflow } = readWorkflow("release.yml")
    expect(workflow.on.push.branches).toEqual(["main"])
    expect(workflow.on.push).not.toHaveProperty("tags")
    expect(workflow.on).not.toHaveProperty("pull_request")
    expect(workflow.on.workflow_dispatch).toBeTruthy()
    expect(workflow.on.push.paths).toContain("src/**")
    expect(workflow.on.push.paths).toContain("package.json")
    expect(workflow.on.push.paths.some((pattern: string) => pattern.startsWith("docs"))).toBe(false)
  })

  it("serializes candidate publication and stable promotion in one group", () => {
    const release = readWorkflow("release.yml").workflow
    const promote = readWorkflow("promote.yml").workflow
    expect(release.concurrency).toEqual({ group: "npm-release", queue: "max", "cancel-in-progress": false })
    expect(promote.concurrency).toEqual(release.concurrency)
  })

  it("keeps least-privilege OIDC permissions without long-lived tokens", () => {
    for (const name of ["release.yml", "promote.yml"]) {
      const { source, workflow } = readWorkflow(name)
      expect(workflow.permissions).toEqual({ contents: "write", "id-token": "write" })
      expect(source).not.toMatch(/NODE_AUTH_TOKEN\s*:|NPM_TOKEN\s*:|npm_token\s*:/u)
      expect(workflow.jobs[Object.keys(workflow.jobs)[0]!]["runs-on"]).toBe("ubuntu-latest")
    }
  })

  it("never pushes a branch or a moved tag from the release workflow", () => {
    const { source } = readWorkflow("release.yml")
    const pushes = source.split("\n").filter((line) => /git push/u.test(line))
    expect(pushes.length).toBeGreaterThan(0)
    for (const line of pushes) expect(line).toContain("refs/tags/")
    expect(source).not.toMatch(/git push[^\n]*--force|git tag[^\n]*-f/u)
  })

  it("runs every mandatory check before publishing the candidate", () => {
    const { source } = readWorkflow("release.yml")
    const checks = ["bun run typecheck", "bun run test", "bun run build", "bun run verify:pack"]
    const publish = source.indexOf("scripts/release.ts publish")
    expect(publish).toBeGreaterThan(0)
    for (const check of checks) {
      const position = source.indexOf(check)
      expect(position).toBeGreaterThan(0)
      expect(position).toBeLessThan(publish)
    }
  })

  it("requires an exact version and trusted main checkout for promotion", () => {
    const { source, workflow } = readWorkflow("promote.yml")
    expect(workflow.on.workflow_dispatch.inputs.version.required).toBe(true)
    const job = workflow.jobs.promote
    expect(source).toContain('test "$GITHUB_REF" = "refs/heads/main"')
    expect(job.steps[1].with).toMatchObject({ ref: "main", "fetch-depth": 0 })
    expect(source).toContain("scripts/release.ts promote")
    expect(source).toContain("--prerelease=false")
    expect(source).not.toMatch(/npm publish|bun run build|bun run verify:pack/u)
  })

  it("verifies and publishes the exact packed tarball", () => {
    const { source } = readWorkflow("release.yml")
    expect(source).toContain("TASKFEED_PACK_TARBALL")
    expect(source).toContain("pack.outputs.tarball")
  })

  it("publishes only the next dist-tag from the candidate workflow", () => {
    const { source } = readWorkflow("release.yml")
    expect(source).toContain("scripts/release.ts publish")
    expect(source).not.toMatch(/npm publish[^\n]*--tag latest|--tag latest/u)
    expect(source).toContain("gh release create \"$tag\" --verify-tag --prerelease")
  })
})
