import { DecisionError } from "../core/approval.js"
import type { ConversationTarget, PublicationIdentity, PublicationInput } from "../core/ports.js"
import type { Gate, Job, PullRequestInfo } from "../core/types.js"
import type { ReadyBackends } from "./backends.js"

export type ArtifactState = { kind: "commit"; pull: PullRequestInfo }

export function matchesReviewPull(job: Job, gate: Pick<Gate, "pullRequestNumber" | "pullRequestURL">, pull: PullRequestInfo): boolean {
  const branch = job.workspace?.branch
  const base = job.publication?.baseBranch ?? job.workspace?.baseBranch
  return Boolean(branch && pull.headRef === branch &&
    (base === undefined || pull.baseRef === base) &&
    pull.baseRepository?.toLowerCase() === job.task.repository.toLowerCase() &&
    pull.number === gate.pullRequestNumber && pull.url === gate.pullRequestURL &&
    pull.headRepository?.toLowerCase() === job.task.repository.toLowerCase())
}

type JobConversation = ConversationTarget & { pullRequestURL?: string }

export function jobConversation(job: Job): JobConversation {
  const { repository, issueNumber } = job.task
  const recorded = [job.publication, job.gate].filter((value) => value?.pullRequestNumber !== undefined || value?.pullRequestURL !== undefined)
  if (recorded.length === 0) return { repository, conversationNumber: issueNumber }

  const pull = recorded[0]!
  const number = pull.pullRequestNumber
  if (number === undefined || !Number.isSafeInteger(number) || number < 1 ||
      pull.pullRequestURL !== `https://github.com/${repository}/pull/${number}` ||
      recorded.some((value) => value?.pullRequestNumber !== number || value.pullRequestURL !== pull.pullRequestURL)) {
    throw new DecisionError("missing_remote_artifact", "The recorded pull request association is inconsistent.")
  }
  return { repository, conversationNumber: number, pullRequestURL: pull.pullRequestURL }
}

export function publicationIdentity(job: Job, workspace: NonNullable<Job["workspace"]>, headSHA: string): PublicationIdentity {
  const target = jobConversation(job)
  const previous = job.publication?.headSHA ?? job.gate?.remoteHeadSHA
  if (target.pullRequestURL && !previous) throw new Error("The associated pull request has no verified head")
  return {
    jobID: job.jobID, repository: target.repository, branch: workspace.branch,
    baseBranch: job.publication?.baseBranch ?? workspace.baseBranch, headSHA,
    ...(target.pullRequestURL && previous ? {
      existingPullRequest: { number: target.conversationNumber, url: target.pullRequestURL, headSHA: previous },
    } : {}),
  }
}

export function publicationInput(job: Job, workspace: NonNullable<Job["workspace"]>, headSHA: string): PublicationInput {
  return {
    ...publicationIdentity(job, workspace, headSHA),
    issueNumber: job.task.issueNumber, issueURL: job.task.issueURL, title: job.task.title,
    baseSHA: workspace.baseSHA, workspace, summary: job.completion?.summary ?? "", evidence: job.completion?.evidence ?? [],
  }
}

export async function verifyConversation(job: Job, target: JobConversation, backend: ReadyBackends): Promise<PullRequestInfo | undefined> {
  if (!target.pullRequestURL) return
  const pull = await backend.source.getPullRequest(target.repository, target.conversationNumber, { fresh: true })
  if (!pull || !matchesReviewPull(job, {
    pullRequestNumber: target.conversationNumber, pullRequestURL: target.pullRequestURL,
  }, pull)) {
    throw new DecisionError("artifact_changed", "The recorded pull request no longer matches the job.")
  }
  return pull
}

export async function currentArtifact(job: Job, gate: Gate, backend: ReadyBackends): Promise<ArtifactState> {
  if (!gate.pullRequestNumber) {
    throw new DecisionError("missing_remote_artifact", "The gate has no GitHub pull request number.")
  }
  const pull = await backend.source.getPullRequest(job.task.repository, gate.pullRequestNumber, { fresh: true })
  if (!pull) throw new DecisionError("artifact_changed", "The reviewed GitHub pull request no longer exists.")
  if (!matchesReviewPull(job, gate, pull) || pull.state !== "open" || pull.headSHA !== gate.remoteHeadSHA) {
    throw new DecisionError(
      "artifact_changed",
      `Pull request #${pull.number} or its reviewed commit changed (${pull.state}). Publish the reviewed commit again to request a fresh review.`,
    )
  }
  return { kind: "commit", pull }
}
