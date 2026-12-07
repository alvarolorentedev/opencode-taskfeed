import type { ExecutionEvidence, Gate, Job, JobView, StageProgress } from "./types.js"
import { approvalCommand, changesCommand, outcomeCommand } from "./approval.js"

function quote(value: string, max = 6_000): string {
  return value.trim().slice(0, max) || "No summary was supplied."
}

function evidenceLines(evidence: readonly ExecutionEvidence[]): string {
  if (evidence.length === 0) return "- No structured evidence supplied."
  return evidence
    .slice(0, 20)
    .map((item) => `- **${item.kind}**: ${item.value.slice(0, 1_000)}`)
    .join("\n")
}

export function gateMarker(gateID: string): string {
  return `<!-- taskfeed:gate:${gateID} -->`
}

export function resultMarker(jobID: string): string {
  return `<!-- taskfeed:result:${jobID} -->`
}

export function artifactMarker(gateID: string): string {
  return `<!-- taskfeed:artifact:${gateID} -->`
}

export function contentArtifactBody(input: {
  job: Job
  gate: Gate
  content: string
}): string {
  const { job, gate } = input
  return [
    `## Taskfeed content review for #${job.task.issueNumber}`,
    "",
    `**${job.task.title}**`,
    "",
    `- Gate: \`${gate.id}\``,
    `- Revision: \`${gate.revision}\``,
    ...(gate.runID ? [`- Run: \`${gate.runID}\``] : []),
    "",
    "<taskfeed-artifact>",
    input.content,
    "</taskfeed-artifact>",
  ].join("\n")
}

export function extractContentArtifact(body: string): string | undefined {
  const match = /<taskfeed-artifact>\n([\s\S]*?)\n<\/taskfeed-artifact>/u.exec(body)
  return match?.[1]
}

export function gateComment(input: {
  job: Job
  gate: Gate
  summary: string
  evidence: readonly ExecutionEvidence[]
}): string {
  const { job, gate } = input
  const commands =
    gate.kind === "native_review"
      ? [
          "```text",
          approvalCommand(gate.id, gate.revision),
          "```",
          "",
          "Request a rework:",
          "```text",
          changesCommand(gate.id, gate.revision),
          "```",
        ]
      : workflowCommands(gate)
  return [
    `## Taskfeed review requested for #${job.task.issueNumber}`,
    "",
    `**${job.task.title}**`,
    "",
    `- Execution: ${job.execution.type} \`${job.execution.name}\``,
    ...(job.workspace ? [`- Branch: \`${job.workspace.branch}\``] : []),
    ...(gate.artifact?.type === "content"
      ? [
          `- Content review artifact: ${gate.artifact.url ?? "publishing"}`,
          `- Content digest: \`${gate.artifact.contentHash}\``,
        ]
      : gate.pullRequestURL
        ? [`- Pull request: ${gate.pullRequestURL}`]
        : ["- Remote review artifact: **unavailable**"]),
    ...(gate.remoteHeadSHA
      ? [`- Reviewed commit: \`${gate.remoteHeadSHA}\``]
      : gate.commitSHA
        ? [`- Worktree commit: \`${gate.commitSHA}\``]
        : []),
    "",
    "### Summary",
    "",
    quote(input.summary),
    "",
    "### Evidence",
    "",
    evidenceLines(input.evidence),
    "",
    "### Decision",
    "",
    ...commands,
    "",
    "Only configured Taskfeed approvers can decide this gate. Stale revisions, edited/replayed commands and unauthorized users are rejected.",
    "Taskfeed does not merge or deploy.",
  ].join("\n")
}

function workflowCommands(gate: Gate): string[] {
  const outcomes = gate.outcomes ?? []
  const lines: string[] = []
  if (outcomes.includes("approved")) {
    lines.push("```text", approvalCommand(gate.id, gate.revision), "```", "")
  }
  if (outcomes.includes("changes_requested")) {
    lines.push("Request changes:", "```text", changesCommand(gate.id, gate.revision), "```", "")
  }
  if (lines.length === 0) {
    lines.push(
      "This Flowgraph gate has no standard approved/changes_requested outcome. Use one of its declared outcomes:",
      "```text",
      outcomes.map((outcome) => outcomeCommand(gate.id, gate.revision, outcome)).join("\n") || "(none declared)",
      "```",
      "",
    )
  }
  return lines
}

export function resultComment(input: {
  job: Job
  summary: string
  evidence: readonly ExecutionEvidence[]
}): string {
  const { job } = input
  return [
    `## Taskfeed ${job.status === "cancelled" ? "stopped" : "completed"} #${job.task.issueNumber}`,
    "",
    `**${job.task.title}**`,
    "",
    ...(job.gate?.pullRequestURL ? [`- Pull request: ${job.gate.pullRequestURL}`] : []),
    ...(job.gate?.remoteHeadSHA
      ? [`- Reviewed commit: \`${job.gate.remoteHeadSHA}\``]
      : job.gate?.commitSHA
        ? [`- Worktree commit: \`${job.gate.commitSHA}\``]
        : []),
    ...(job.workspace ? [`- Branch: \`${job.workspace.branch}\``] : []),
    "",
    "### Result",
    "",
    quote(input.summary),
    "",
    "### Evidence",
    "",
    evidenceLines(input.evidence),
    "",
    "Taskfeed does not merge or deploy. Any merge remains a human decision.",
  ].join("\n")
}

function iso(at: number): string {
  return new Date(at).toISOString()
}

function stallProgress(job: {
  stageProgress?: StageProgress
  progress?: JobView["progress"]
}): Pick<StageProgress, "stage" | "attempt" | "at" | "stalledAt" | "thresholdSeconds"> | undefined {
  if (job.stageProgress) {
    return {
      stage: job.stageProgress.stage,
      attempt: job.stageProgress.attempt,
      at: job.stageProgress.at,
      stalledAt: job.stageProgress.stalledAt,
      thresholdSeconds: job.stageProgress.thresholdSeconds,
    }
  }
  const progress = job.progress
  if (!progress) return undefined
  return {
    stage: progress.stage,
    attempt: progress.attempt,
    at: progress.lastProgressAt,
    stalledAt: progress.stalledAt ?? undefined,
    thresholdSeconds: progress.thresholdSeconds ?? undefined,
  }
}

export function blockerDetails(
  job: Pick<Job, "blocker" | "capacity" | "status"> & { lastError?: string | null; stageProgress?: StageProgress; progress?: JobView["progress"] },
  hasExecution: boolean,
): string[] {
  const blocker = job.blocker
  if (!blocker && job.status !== "blocked" && job.status !== "failed") return []
  const details = [
    `[${blocker?.code ?? job.status}] ${blocker?.message ?? job.lastError ?? "Execution needs attention."}`,
    job.capacity
      ? `Capacity reservation: ${job.capacity.state}; execution may still be active.`
      : hasExecution
        ? "Capacity reservation: none. An execution reference is retained for inspection."
        : "Capacity reservation: none. No execution reference was recorded.",
    `Next action: ${blocker?.action ?? "Inspect the saved outcome with /taskfeed-recover, then resume if inactivity is confirmed."}`,
  ]
  // Absolute timestamps keep the single blocker comment idempotent across ticks.
  const stall = blocker?.code === "stage_stalled" ? stallProgress(job) : undefined
  if (stall) {
    details.push(
      `Stage: ${stall.stage} (attempt ${stall.attempt})`,
      `Last meaningful progress: ${iso(stall.at)}`,
      ...(stall.stalledAt === undefined ? [] : [`Stalled since: ${iso(stall.stalledAt)}`]),
      ...(stall.thresholdSeconds === undefined ? [] : [`Stall threshold: ${stall.thresholdSeconds}s`]),
    )
  }
  return details
}

export function blockerComment(job: Job): string {
  const details = blockerDetails(job, job.executionRef !== null)
  const validation = job.blockerValidation?.result
  if (validation) {
    details.push(`Independent validation: ${validation.action}. ${validation.reason}`)
    if (validation.evidence.length > 0) {
      details.push(`Validation evidence: ${validation.evidence.join(" | ")}`)
    }
  }
  const literal = (value: string) => value.slice(0, 2_000).replace(/[&<>@]/gu, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "@": "&#64;" })[char]!,
  ).split(/\r?\n/u).join("\n> ")
  return [
    `## Taskfeed blocked #${job.task.issueNumber} (attempt ${job.attempts})`,
    "",
    ...details.flatMap((detail) => [`> ${literal(detail)}`, ""]),
  ].join("\n")
}
