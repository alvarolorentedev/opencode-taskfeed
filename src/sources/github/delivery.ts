import { z } from "zod"
import type { DeliveryArtifact, DeliveryPort } from "../../core/ports.js"
import { FileMutex, projectLockPath } from "../../storage/locks.js"
import { stableHash } from "../../util/ids.js"
import { GitHubClient, GitHubError, repositoryPath } from "./client.js"

const SHA = z.string().regex(/^[0-9a-f]{40}$/u)
const Repository = z.object({ full_name: z.string() })
const Ref = z.object({ ref: z.string(), sha: SHA, repo: Repository })
const Pull = z.object({
  number: z.number().int().positive(), state: z.enum(["open", "closed"]), draft: z.boolean(),
  head: Ref, base: Ref, merged: z.boolean(), merged_at: z.iso.datetime().nullable(),
  merge_commit_sha: SHA.nullable(), mergeable_state: z.string(),
})
const Protection = z.object({
  enforce_admins: z.object({ enabled: z.literal(true) }),
  required_status_checks: z.object({ strict: z.literal(true), contexts: z.array(z.string()) }).refine((value) => value.contexts.length > 0),
})
const Merge = z.object({ merged: z.boolean(), sha: SHA.nullable(), message: z.string() })

export class GitHubDelivery implements DeliveryPort {
  constructor(private readonly client: GitHubClient, private readonly repository: string) {}

  private endpoint(artifact: DeliveryArtifact): string {
    if (artifact.repository.toLowerCase() !== this.repository.toLowerCase() ||
        !Number.isSafeInteger(artifact.number) || artifact.number < 1) {
      throw new Error("Delivery artifact is outside the configured repository")
    }
    return `${repositoryPath(this.repository)}/pulls/${artifact.number}`
  }

  async inspect(artifact: DeliveryArtifact) {
    const pull = Pull.parse(await this.client.api(this.endpoint(artifact)))
    if (pull.number !== artifact.number || pull.head.sha !== artifact.headSHA || pull.head.ref !== artifact.branch ||
        pull.base.ref !== artifact.baseBranch || [pull.base, pull.head].some((ref) =>
          ref.repo.full_name.toLowerCase() !== this.repository.toLowerCase())) {
      return { kind: "stale" as const }
    }
    if (pull.merged && pull.state === "closed" && pull.merge_commit_sha && pull.merged_at) {
      return { kind: "merged" as const, sha: pull.merge_commit_sha, at: Date.parse(pull.merged_at) }
    }
    if (pull.state === "closed") return { kind: "closed" as const }
    if (pull.draft) return { kind: "draft" as const }
    if (pull.mergeable_state === "behind") return { kind: "behind" as const, baseSHA: pull.base.sha }
    if (pull.mergeable_state === "dirty") return { kind: "conflict" as const }
    if (pull.mergeable_state === "clean") return { kind: "ready" as const }
    return { kind: "waiting" as const }
  }

  async protectedTarget(baseBranch: string): Promise<boolean> {
    const endpoint = `${repositoryPath(this.repository)}/branches/${encodeURIComponent(baseBranch)}/protection`
    try {
      return Protection.safeParse(await this.client.api(endpoint)).success
    } catch (error) {
      if (error instanceof GitHubError && !error.retryable) return false
      throw error
    }
  }

  async merge(artifact: DeliveryArtifact, authorize: () => Promise<void>): Promise<void> {
    const key = stableHash(`${this.repository.toLowerCase()}\0${artifact.baseBranch}`, 40)
    const lock = new FileMutex(await projectLockPath(key, "delivery"), { waitMs: 2000, staleMs: 120_000 })
    const claim = await lock.acquire()
    if (!claim) return
    try {
      if (!await this.protectedTarget(artifact.baseBranch) || (await this.inspect(artifact)).kind !== "ready") return
      await authorize()
      if (!await claim.isHeld()) return
      const result = Merge.parse(await this.client.api(`${this.endpoint(artifact)}/merge`, {
        method: "PUT", body: { sha: artifact.headSHA },
      }))
      if (!result.merged || !result.sha) throw new Error("GitHub declined to merge the exact reviewed candidate")
    } finally {
      await claim.release()
    }
  }
}
