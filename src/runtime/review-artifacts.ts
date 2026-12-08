import { DecisionError } from "../core/approval.js"
import type { Gate, Job, PullRequestInfo } from "../core/types.js"
import { extractContentArtifact } from "../core/comments.js"
import { stableHash } from "../util/ids.js"
import type { ReadyBackends } from "./backends.js"

export type ArtifactState =
  | { kind: "content"; contentHash: string }
  | { kind: "commit"; pull: PullRequestInfo }

export function matchesReviewPull(job: Job, gate: Gate, pull: PullRequestInfo): boolean {
  const identity = gate.artifact?.type === "commit" ? gate.artifact : undefined
  const branch = identity?.headRef ?? job.workspace?.branch
  const base = job.publication?.baseBranch ?? job.workspace?.baseBranch
  return Boolean(branch && pull.headRef === branch &&
    (base === undefined || pull.baseRef === undefined || pull.baseRef === base) &&
    (pull.baseRepository === undefined || pull.baseRepository?.toLowerCase() === job.task.repository.toLowerCase()) &&
    pull.number === gate.pullRequestNumber && pull.url === gate.pullRequestURL &&
    (pull.headRepository === undefined || pull.headRepository?.toLowerCase() === job.task.repository.toLowerCase()) &&
    (!identity || (identity.repository === job.task.repository && identity.pullRequestNumber === pull.number &&
      identity.url === pull.url && identity.headSHA === gate.remoteHeadSHA)))
}

export async function currentArtifact(job: Job, gate: Gate, backend: ReadyBackends): Promise<ArtifactState> {
  if (gate.artifact?.type === "content") {
    if (!gate.artifact.commentID) {
      throw new DecisionError("missing_remote_artifact", "The content review artifact has not been published.")
    }
    const comment = await backend.source.getComment(job.task.repository, job.task.issueNumber, gate.artifact.commentID)
    const content = comment ? extractContentArtifact(comment.body) : undefined
    if (content === undefined) {
      throw new DecisionError("artifact_changed", "The published content review artifact was deleted or changed.")
    }
    const contentHash = stableHash(content, 64)
    if (contentHash !== gate.artifact.contentHash) {
      throw new DecisionError("artifact_changed", "The published content review artifact no longer matches its digest.")
    }
    return { kind: "content", contentHash }
  }
  if (!gate.pullRequestNumber) {
    throw new DecisionError("missing_remote_artifact", "The gate has no GitHub pull request number.")
  }
  const pull = await backend.source.getPullRequest(job.task.repository, gate.pullRequestNumber)
  if (!pull) throw new DecisionError("artifact_changed", "The reviewed GitHub pull request no longer exists.")
  if (!matchesReviewPull(job, gate, pull) || pull.state !== "open" ||
      pull.headSHA !== gate.remoteHeadSHA || gate.commitSHA !== gate.remoteHeadSHA) {
    throw new DecisionError("artifact_changed", `Pull request #${pull.number} or its reviewed commit changed (${pull.state}). Publish the reviewed commit again to request a fresh review.`)
  }
  return { kind: "commit", pull }
}
