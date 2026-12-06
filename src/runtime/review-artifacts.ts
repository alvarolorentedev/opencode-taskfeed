import { DecisionError } from "../core/approval.js"
import type { Gate, Job, PullRequestInfo } from "../core/types.js"
import { extractContentArtifact } from "../core/comments.js"
import { stableHash } from "../util/ids.js"
import type { ReadyBackends } from "./backends.js"

export type ArtifactState =
  | { kind: "content"; contentHash: string }
  | { kind: "commit"; localHeadSHA: string; pull: PullRequestInfo }

export function reviewedCommitMatches(
  gate: Gate,
  artifact: Extract<ArtifactState, { kind: "commit" }>,
): boolean {
  return (
    artifact.pull.state === "open" &&
    artifact.pull.draft === true &&
    (gate.artifact?.type !== "commit" || gate.artifact.headRef === undefined || artifact.pull.headRef === gate.artifact.headRef) &&
    artifact.pull.headSHA === gate.remoteHeadSHA &&
    artifact.localHeadSHA === gate.commitSHA &&
    gate.commitSHA === gate.remoteHeadSHA
  )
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
  const local = job.workspace ? await backend.workspace.state(job.workspace) : undefined
  if (!local?.exists || !local.clean || !local.headSHA) {
    throw new DecisionError("artifact_changed", "The worktree is missing, dirty or has no reviewed commit.")
  }
  const pull = await backend.source.getPullRequest(job.task.repository, gate.pullRequestNumber)
  if (!pull) throw new DecisionError("artifact_changed", "The reviewed GitHub pull request no longer exists.")
  if (!job.workspace || pull.headRef !== job.workspace.branch) {
    throw new DecisionError("artifact_changed", "The reviewed GitHub pull request no longer matches the assigned worktree branch.")
  }
  const artifact = { kind: "commit" as const, localHeadSHA: local.headSHA, pull }
  if (pull.number !== gate.pullRequestNumber || pull.url !== gate.pullRequestURL || !reviewedCommitMatches(gate, artifact)) {
    throw new DecisionError("artifact_changed", `Draft PR #${pull.number} or its reviewed commit changed (${pull.state}${pull.draft ? ", draft" : ""}). Restore the draft and retry publication to request a fresh review.`)
  }
  return artifact
}
