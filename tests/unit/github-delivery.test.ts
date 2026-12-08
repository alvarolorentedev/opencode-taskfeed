import { describe, expect, it, vi } from "vitest"
import { GitHubDelivery } from "../../src/sources/github/delivery.js"
import type { GitHubClient } from "../../src/sources/github/client.js"

const artifact = { repository: "owner/repo", number: 12, branch: "taskfeed/issue-12", baseBranch: "main", headSHA: "a".repeat(40) }
const repo = { full_name: artifact.repository }
const pull = {
  number: artifact.number, state: "open", draft: false, merged: false, merged_at: null,
  mergeable_state: "clean", merge_commit_sha: null,
  head: { ref: artifact.branch, sha: artifact.headSHA, repo }, base: { ref: "main", sha: "b".repeat(40), repo },
}
const protection = { enforce_admins: { enabled: true }, required_status_checks: { strict: true, contexts: ["ci"] } }

const fixture = (remote = pull, rules: unknown = protection) => {
  const api = vi.fn(async (path: string, options?: { method?: string; body?: unknown }) => {
    if (path.endsWith("/protection")) return rules
    if (options?.method === "PUT") return { merged: true, sha: "c".repeat(40), message: "merged" }
    return remote
  })
  return { api, delivery: new GitHubDelivery({ api } as unknown as GitHubClient, artifact.repository) }
}

describe("GitHub delivery authority", () => {
  it("revalidates canonical authorization and sends the expected SHA under strict protection", async () => {
    const { api, delivery } = fixture()
    const authorize = vi.fn(async () => { expect(api.mock.calls).toHaveLength(2) })
    await delivery.merge(artifact, authorize)
    expect(authorize).toHaveBeenCalledOnce()
    expect(api.mock.calls.at(-1)).toEqual(["repos/owner/repo/pulls/12/merge", { method: "PUT", body: { sha: artifact.headSHA } }])
  })

  it("withholds merge after authorization revocation", async () => {
    const { api, delivery } = fixture()
    await expect(delivery.merge(artifact, async () => { throw new Error("revoked") })).rejects.toThrow("revoked")
    expect(api.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(false)
  })

  it.each([
    ["draft", { ...pull, draft: true }],
    ["stale head", { ...pull, head: { ...pull.head, sha: "d".repeat(40) } }],
    ["unchecked", { ...pull, mergeable_state: "blocked" }],
    ["changed target", { ...pull, base: { ...pull.base, ref: "other" } }],
  ])("rejects %s before merge", async (_label, remote) => {
    const { api, delivery } = fixture(remote)
    await delivery.merge(artifact, async () => { throw new Error("must not authorize") })
    expect(api.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(false)
  })

  it("requires administrator enforcement and at least one strict check", async () => {
    for (const rules of [undefined, { ...protection, enforce_admins: { enabled: false } }, {
      ...protection, required_status_checks: { strict: true, contexts: [] },
    }]) {
      const { api, delivery } = fixture(pull, rules ?? {})
      await delivery.merge(artifact, async () => { throw new Error("must not authorize") })
      expect(api).toHaveBeenCalledOnce()
    }
  })
})
