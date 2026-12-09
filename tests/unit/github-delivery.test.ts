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

const fixture = (remote = pull) => {
  const api = vi.fn(async (path: string, options?: { method?: string; body?: unknown }) => {
    if (options?.method === "PUT") return { merged: true, sha: "c".repeat(40), message: "merged" }
    return remote
  })
  return { api, delivery: new GitHubDelivery({ api } as unknown as GitHubClient, artifact.repository) }
}

describe("GitHub delivery authority", () => {
  it("merges the exact reviewed candidate GitHub reports as ready", async () => {
    const { api, delivery } = fixture()
    const authorize = vi.fn(async () => { expect(api.mock.calls).toHaveLength(1) })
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
    ["behind", { ...pull, mergeable_state: "behind" }],
    ["conflicted", { ...pull, mergeable_state: "dirty" }],
    ["changed target", { ...pull, base: { ...pull.base, ref: "other" } }],
  ])("rejects %s before merge", async (_label, remote) => {
    const { api, delivery } = fixture(remote)
    await delivery.merge(artifact, async () => { throw new Error("must not authorize") })
    expect(api.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(false)
  })

  it("never sends an administrator override with the merge", async () => {
    const { api, delivery } = fixture()
    await delivery.merge(artifact, async () => {})
    const put = api.mock.calls.find(([, options]) => options?.method === "PUT")
    expect(put).toBeDefined()
    expect(JSON.stringify(put?.[1]?.body)).not.toMatch(/admin|override|bypass/iu)
  })
})
