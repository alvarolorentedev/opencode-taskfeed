import type { DecisionComment, Gate, Job, PullRequestInfo } from "./types.js"

export type DecisionErrorCode =
  | "malformed"
  | "unauthorized"
  | "stale"
  | "edited"
  | "artifact_changed"
  | "duplicate"
  | "invalid_state"
  | "forbidden"
  | "missing_remote_artifact"

/** GitHub REST timestamps have second precision; any difference is treated as an edit. */
const EDIT_TOLERANCE_MS = 0

export class DecisionError extends Error {
  constructor(
    readonly code: DecisionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "DecisionError"
  }
}

export type ParsedCommand =
  | { kind: "approve"; gateID: string; revision: number; feedback: string }
  | { kind: "request_changes"; gateID: string; revision: number; feedback: string }
  | { kind: "outcome"; gateID: string; revision: number; outcome: string; feedback: string }

const COMMAND = /^\/taskfeed\s+(approve|request-changes|outcome)\s+(\S+)\s+(\d+)(?:\s+(\S+))?\s*$/iu
const OUTCOME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/u

export interface DecisionContext {
  readonly job: Job
  readonly gate: Gate
  readonly comment: DecisionComment
  readonly authorizedUsers: readonly string[]
  readonly currentHeadSHA: string | undefined
  readonly currentPullRequest: PullRequestInfo | undefined
  readonly currentContentHash?: string
  readonly processedCommentIDs?: readonly number[]
}

export function parseApprovalComment(
  input: Pick<DecisionComment, "body" | "author" | "createdAt">,
): ParsedCommand | undefined {
  const normalized = input.body.replace(/\r\n/gu, "\n").trim()
  if (normalized.length === 0 || normalized.length > 16_384) return undefined
  const lines = normalized.split("\n")
  const first = lines[0]?.trim() ?? ""
  const match = COMMAND.exec(first)
  if (!match) return undefined
  const verb = match[1]!.toLowerCase()
  const gateID = match[2]!
  const revision = Number(match[3])
  if (!Number.isSafeInteger(revision) || revision < 0) return undefined
  const feedback = lines.slice(1).join("\n").trim().slice(0, 8_000)
  if (verb === "approve") return { kind: "approve", gateID, revision, feedback }
  if (verb === "request-changes") {
    if (!feedback) return undefined
    return { kind: "request_changes", gateID, revision, feedback }
  }
  const outcome = match[4]
  if (!outcome || !OUTCOME.test(outcome)) return undefined
  return { kind: "outcome", gateID, revision, outcome, feedback }
}

export function decisionFromCommand(
  command: ParsedCommand,
  gate: Gate,
): { kind: "approved" | "changes_requested" | "outcome"; outcome?: string; feedback: string } | undefined {
  if (command.kind === "approve") {
    if (gate.kind === "native_review") return { kind: "approved", feedback: command.feedback }
    if (gate.outcomes?.includes("approved")) return { kind: "approved", outcome: "approved", feedback: command.feedback }
    return undefined
  }
  if (command.kind === "request_changes") {
    if (gate.kind === "native_review") return { kind: "changes_requested", feedback: command.feedback }
    if (gate.outcomes?.includes("changes_requested")) {
      return { kind: "changes_requested", outcome: "changes_requested", feedback: command.feedback }
    }
    return undefined
  }
  if (!gate.outcomes?.includes(command.outcome)) return undefined
  return { kind: "outcome", outcome: command.outcome, feedback: command.feedback }
}

export function validateDecision(context: DecisionContext): {
  command: ParsedCommand
  decision: {
    kind: "approved" | "changes_requested" | "outcome"
    outcome?: string
    feedback: string
  }
} {
  const { job, gate, comment } = context
  const command = parseApprovalComment(comment)
  if (!command) throw new DecisionError("malformed", "The command is not a valid Taskfeed approval command.")
  const created = Date.parse(comment.createdAt)
  const updated = Date.parse(comment.updatedAt)
  if (!Number.isFinite(created) || !Number.isFinite(updated)) {
    throw new DecisionError("edited", "The comment timestamps are invalid, so Taskfeed cannot prove it is unedited.")
  }
  if (updated < created || updated - created > EDIT_TOLERANCE_MS) {
    throw new DecisionError("edited", "The approval comment was edited; edited comments are never accepted.")
  }
  if (!context.authorizedUsers.map((value) => value.toLowerCase()).includes(comment.author.toLowerCase())) {
    throw new DecisionError("unauthorized", "The commenter is not authorized to decide this gate.")
  }
  if (context.processedCommentIDs?.includes(comment.id)) {
    throw new DecisionError("duplicate", "This comment has already been processed.")
  }
  if (job.status !== "awaiting_approval" || !job.gate || job.gate.id !== gate.id) {
    throw new DecisionError("invalid_state", "The job is not waiting on this approval gate.")
  }
  if (gate.status !== "open") throw new DecisionError("duplicate", "This gate has already been decided.")
  if (gate.id !== command.gateID) throw new DecisionError("stale", "The gate ID does not match the pending gate.")
  if (command.revision !== gate.revision) throw new DecisionError("stale", "The approval revision is stale.")
  if (created < gate.createdAt - 1_000) {
    throw new DecisionError("stale", "The approval comment predates the gate.")
  }
  if (gate.decisionCommentID !== undefined) {
    throw new DecisionError("duplicate", "A decision has already been recorded for this gate.")
  }
  if (gate.artifact?.type === "content") {
    if (!gate.artifact.commentID || !gate.artifact.url || !gate.artifact.contentHash) {
      throw new DecisionError("missing_remote_artifact", "The content review artifact has no GitHub representation.")
    }
    if (!context.currentContentHash || context.currentContentHash !== gate.artifact.contentHash) {
      throw new DecisionError("artifact_changed", "The published review content no longer matches the approved artifact.")
    }
  } else {
    if (!gate.pullRequestNumber || !gate.pullRequestURL || !gate.remoteHeadSHA || !gate.commitSHA) {
      throw new DecisionError(
        "missing_remote_artifact",
        "This gate has no remotely accessible pull request and reviewed commit, so it cannot be approved externally.",
      )
    }
    const pull = context.currentPullRequest
    if (!pull) {
      throw new DecisionError(
        "artifact_changed",
        "Taskfeed could not verify the current GitHub pull request, so the decision is not accepted.",
      )
    }
    if (pull.number !== gate.pullRequestNumber || pull.url !== gate.pullRequestURL) {
      throw new DecisionError("artifact_changed", "The review gate no longer points at the current pull request.")
    }
    if (pull.state !== "open") {
      throw new DecisionError("artifact_changed", "The reviewed pull request is no longer open.")
    }
    if (pull.draft !== true) {
      throw new DecisionError("artifact_changed", "The reviewed pull request is not a draft; Taskfeed will not continue.")
    }
    if (gate.commitSHA !== gate.remoteHeadSHA) {
      throw new DecisionError("artifact_changed", "The recorded local and remote reviewed commits disagree.")
    }
    if (!context.currentHeadSHA || context.currentHeadSHA !== gate.commitSHA) {
      throw new DecisionError("artifact_changed", "The worktree HEAD no longer matches the reviewed commit.")
    }
    if (pull.headSHA !== gate.remoteHeadSHA) {
      throw new DecisionError("artifact_changed", "The GitHub pull request head no longer matches the reviewed commit.")
    }
  }
  const decision = decisionFromCommand(command, gate)
  if (!decision) {
    const available = gate.outcomes?.length ? ` Declared outcomes: ${gate.outcomes.join(", ")}.` : ""
    throw new DecisionError(
      "forbidden",
      command.kind === "outcome"
        ? `The declared workflow outcome "${command.outcome}" is not available.${available}`
        : `This workflow gate does not declare the requested outcome.${available}`,
    )
  }
  return { command, decision }
}

export function approvalCommand(gateID: string, revision: number): string {
  return `/taskfeed approve ${gateID} ${revision}`
}

export function changesCommand(gateID: string, revision: number): string {
  return `/taskfeed request-changes ${gateID} ${revision}\n\nFeedback explaining the required changes.`
}

export function outcomeCommand(gateID: string, revision: number, outcome: string): string {
  return `/taskfeed outcome ${gateID} ${revision} ${outcome}`
}
