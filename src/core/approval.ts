import type { DecisionComment, Gate, Job, PendingDecision } from "./types.js"

export type DecisionErrorCode =
  | "malformed"
  | "unauthorized"
  | "stale"
  | "duplicate"
  | "invalid_state"
  | "forbidden"
  | "missing_remote_artifact"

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
  const created = Date.parse(comment.createdAt)
  if (!Number.isFinite(created) || created < gate.createdAt - 1_000) {
    throw new DecisionError("stale", "The approval comment predates the gate.")
  }
  if (gate.decisionCommentID !== undefined) {
    throw new DecisionError("duplicate", "A decision has already been recorded for this gate.")
  }
  if (gate.kind === "native_review" && (!gate.pullRequestURL || !gate.remoteHeadSHA)) {
    throw new DecisionError(
      "missing_remote_artifact",
      "This gate has no remotely accessible pull request and commit, so it cannot be approved externally.",
    )
  }
  if (gate.remoteHeadSHA) {
    if (!context.currentHeadSHA || context.currentHeadSHA !== gate.remoteHeadSHA) {
      throw new DecisionError("stale", "The worktree HEAD no longer matches the remotely reviewed commit.")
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
