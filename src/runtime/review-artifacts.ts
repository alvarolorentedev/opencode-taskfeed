import { DecisionError } from "../core/approval.js"
import type { Gate, Job, PullRequestInfo } from "../core/types.js"
import type { ReadyBackends } from "./backends.js"

export type ArtifactState = { kind: "commit"; pull: PullRequestInfo }

export function matchesReviewPull(job: Job, gate: Gate, pull: PullRequestInfo): boolean {
  const branch = job.workspace?.branch
  const base = job.publication?.baseBranch ?? job.workspace?.baseBranch
  return Boolean(branch && pull.headRef === branch &&
    (base === undefined || pull.baseRef === undefined || pull.baseRef === base) &&
    (pull.baseRepository === undefined || pull.baseRepository?.toLowerCase() === job.task.repository.toLowerCase()) &&
    pull.number === gate.pullRequestNumber && pull.url === gate.pullRequestURL &&
    (pull.headRepository === undefined || pull.headRepository?.toLowerCase() === job.task.repository.toLowerCase()))
}

export async function currentArtifact(job: Job, gate: Gate, backend: ReadyBackends): Promise<ArtifactState> {
  if (!gate.pullRequestNumber) {
    throw new DecisionError("missing_remote_artifact", "The gate has no GitHub pull request number.")
  }
  const pull = await backend.source.getPullRequest(job.task.repository, gate.pullRequestNumber)
  if (!pull) throw new DecisionError("artifact_changed", "The reviewed GitHub pull request no longer exists.")
  if (!matchesReviewPull(job, gate, pull) || pull.state !== "open" || pull.headSHA !== gate.remoteHeadSHA) {
    throw new DecisionError(
      "artifact_changed",
      `Pull request #${pull.number} or its reviewed commit changed (${pull.state}). Publish the reviewed commit again to request a fresh review.`,
    )
  }
  return { kind: "commit", pull }
}
