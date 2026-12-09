import type { ExecutionEvidence, Gate, Job } from "./types.js"
import { approvalCommand, changesCommand } from "./approval.js"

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

export function gateComment(input: {
  job: Job
  gate: Gate
  summary: string
  evidence: readonly ExecutionEvidence[]
}): string {
  const { job, gate } = input
  return [
    `## Taskfeed review requested for #${job.task.issueNumber}`,
    "",
    `**${job.task.title}**`,
    "",
    `- Execution: ${job.execution.type} \`${job.execution.name}\``,
    ...(job.workspace ? [`- Branch: \`${job.workspace.branch}\``] : []),
    ...(gate.pullRequestURL ? [`- Pull request: ${gate.pullRequestURL}`] : []),
    ...(gate.remoteHeadSHA ? [`- Reviewed commit: \`${gate.remoteHeadSHA}\``] : []),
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
    "```text",
    approvalCommand(gate.id, gate.revision),
    "```",
    "",
    "Request a rework:",
    "```text",
    changesCommand(gate.id, gate.revision),
    "```",
    "",
    "Only configured Taskfeed approvers can decide this gate. Stale revisions, edited/replayed commands and unauthorized users are rejected.",
  ].join("\n")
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
    ...(job.publication?.pullRequestURL ? [`- Pull request: ${job.publication.pullRequestURL}`] : []),
    ...(job.publication?.headSHA ? [`- Candidate commit: \`${job.publication.headSHA}\``] : []),
    ...(job.workspace ? [`- Branch: \`${job.workspace.branch}\``] : []),
    "",
    "### Result",
    "",
    quote(input.summary),
    "",
    "### Evidence",
    "",
    evidenceLines(input.evidence),
  ].join("\n")
}

export function executionOutcomeText(outcome: Job["executionOutcome"]): string | undefined {
  if (!outcome) return undefined
  const context = [
    outcome.status,
    outcome.node === undefined ? undefined : `node ${outcome.node}`,
    outcome.outcome === undefined ? undefined : `outcome ${outcome.outcome}`,
  ].filter(Boolean).join(" · ")
  return `Last provider result: ${context} · ${outcome.reason}`
}

export function blockerDetails(job: Pick<Job, "blocker" | "capacity" | "status"> & { lastError?: string | null }, hasExecution: boolean): string[] {
  const blocker = job.blocker
  if (!blocker && job.status !== "blocked" && job.status !== "failed") return []
  return [
    `[${blocker?.code ?? job.status}] ${blocker?.message ?? job.lastError ?? "Execution needs attention."}`,
    job.capacity
      ? `Capacity reservation: ${job.capacity.state}; execution may still be active.`
      : hasExecution
        ? "Capacity reservation: none. An execution reference is retained for inspection."
        : "Capacity reservation: none. No execution reference was recorded.",
    `Next action: ${blocker?.action ?? "Inspect the saved outcome with /taskfeed-recover, then resume if inactivity is confirmed."}`,
  ]
}

export function blockerComment(job: Job): string {
  const details = blockerDetails(job, job.executionRef !== null)
  const literal = (value: string) => value.slice(0, 2_000).replace(/[&<>@]/gu, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "@": "&#64;" })[char]!,
  ).split(/\r?\n/u).join("\n> ")
  return [
    `## Taskfeed blocked #${job.task.issueNumber} (attempt ${job.attempts})`,
    "",
    ...details.flatMap((detail) => [`> ${literal(detail)}`, ""]),
  ].join("\n")
}
