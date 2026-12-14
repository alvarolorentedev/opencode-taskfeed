import type { OpenCodePluginContext } from "../executors/native/bridge.js"
import { JobId } from "../core/job.js"
import type { JobView, TaskfeedSnapshot } from "../ui/contracts.js"
import { blockerDetails, retryBudget } from "../ui/job-text.js"
import { SERVER_STATUS_COMMAND } from "../commands.js"
import { redact } from "../util/redact.js"
import type { TaskfeedService } from "./service.js"

const commands = {
  [SERVER_STATUS_COMMAND]: "Show Taskfeed project status or the status of an issue",
  "taskfeed-on": "Resume Taskfeed scheduling (legacy enable alias)",
  "taskfeed-off": "Pause Taskfeed scheduling (legacy disable alias)",
  "taskfeed-pause": "Pause Taskfeed scheduling",
  "taskfeed-resume": "Resume Taskfeed scheduling",
  "taskfeed-refresh": "Refresh the Taskfeed queue",
  "taskfeed-adopt-candidate": "Adopt an exact replacement commit for a blocked publication job",
  "taskfeed-retry": "Retry a Taskfeed job by GitHub issue number",
  "taskfeed-cancel": "Cancel a Taskfeed job by GitHub issue number",
  "taskfeed-enqueue": "Enqueue an authorized GitHub issue by number",
  "taskfeed-recover-orphan": "Inspect and explicitly recover an ambiguous orphaned execution by issue number",
  "taskfeed-delete": "Permanently delete a settled local Taskfeed job by issue number",
} as const

type Name = keyof typeof commands
const jobActions = {
  "taskfeed-retry": "retry",
  "taskfeed-cancel": "cancel",
} as const

export function jobStatus(job: JobView): string {
  return [
    `#${job.task.issueNumber} ${job.status} (execution ${job.attempts}) · priority ${job.priority}`,
    retryBudget(job),
    ...blockerDetails(job, Boolean(job.sessionID || job.runID)),
    job.publication?.mergeCommitSHA && `Merged commit: ${job.publication.mergeCommitSHA}`,
    job.queueReason,
    job.pullRequestURL,
  ].filter(Boolean).join(" · ")
}

function githubStatus(snapshot: TaskfeedSnapshot): string | undefined {
  const remote = snapshot.scheduler.remote
  const repository = snapshot.config.repository
  if (!remote || !repository) return undefined
  const operations = Object.entries(remote.diagnostics.repositories[repository] ?? {})
  const known = operations.reduce((total, [, value]) => total + value.knownRequests, 0)
  const top = operations
    .sort((left, right) => right[1].knownRequests - left[1].knownRequests)
    .slice(0, 3)
    .map(([name, value]) => `${name}: ${value.knownRequests} known`)
  const resource = (name: "core" | "graphql") => {
    const item = remote.diagnostics.resources[name]
    if (!item) return `${name} unknown`
    const allowance = item.remaining === undefined ? "unknown" : `${item.remaining}/${item.limit ?? "?"}`
    return `${name} ${allowance}${item.resetAt === undefined ? "" : ` reset ${new Date(item.resetAt).toISOString()}`}`
  }
  const deferred = Object.values(remote.diagnostics.resources).reduce((sum, item) => sum + item.deferredOperations, 0)
  const cooldown = remote.retryAt === undefined ? "available" : `deferred until ${new Date(remote.retryAt).toISOString()}`
  return [
    `GitHub ${repository}: ${cooldown} · ${known} known requests across ${operations.length} operations`,
    `GitHub allowance: ${resource("core")} · ${resource("graphql")} · ${deferred} deferred attempts`,
    top.length === 0 ? undefined : `GitHub top operations: ${top.join(" · ")}`,
    remote.diagnostics.recentFailures.length === 0 ? undefined : `Recent GitHub failures: ${remote.diagnostics.recentFailures.slice(-3).map((failure) => `${failure.kind} ${failure.resource} until ${new Date(failure.retryAt).toISOString()}`).join(" · ")}`,
  ].filter(Boolean).join("\n")
}

function automationStatus(scheduler: TaskfeedSnapshot["scheduler"]): string {
  if (!scheduler.enabled) return `disabled in .taskfeed.yaml${scheduler.paused ? ", paused" : ""}`
  return scheduler.paused ? "paused" : "enabled"
}

function projectStatus(snapshot: TaskfeedSnapshot): string {
  const scheduler = snapshot.scheduler
  return [
    `Taskfeed ${snapshot.plugin.version} · ${snapshot.config.repository ?? snapshot.project.canonical}`,
    `Automation ${automationStatus(scheduler)} · Scheduler ${scheduler.leader ? "owner" : "standby"}`,
    `Capacity ${scheduler.running}/${scheduler.concurrency} · Global ${scheduler.globalUsed}/${scheduler.globalLimit}`,
    githubStatus(snapshot),
    snapshot.config.error ?? scheduler.lastError,
    ...snapshot.jobs.slice(0, 20).map(jobStatus),
    ...(snapshot.jobs.length > 20 ? [`Showing 20 of ${snapshot.jobs.length} jobs. Use /taskfeed-status <issue-number> for a specific job.`] : []),
  ].filter(Boolean).join("\n")
}

const RECOVER_USAGE = "Usage /taskfeed-recover-orphan <issue-number> | /taskfeed-recover-orphan --confirm <job-id> | /taskfeed-recover-orphan --attest <job-id> <reason>"
const DELETE_USAGE = "Usage /taskfeed-delete <issue-number> | /taskfeed-delete --confirm <job-id>"

function orphanJob(service: TaskfeedService, snapshot: TaskfeedSnapshot, jobID: string): JobView | undefined {
  return snapshot.jobs.find((job) => job.jobID === jobID)
}

async function recoverOrphanCommand(service: TaskfeedService, argument: string): Promise<string> {
  const confirmMatch = /^--confirm (\S+)$/u.exec(argument)
  const attestMatch = /^--attest (\S+) ([\s\S]+)$/u.exec(argument)
  if (argument.startsWith("--")) {
    const jobID = confirmMatch?.[1] ?? attestMatch?.[1]
    const parsedID = jobID ? JobId.safeParse(jobID) : undefined
    if (!parsedID?.success || (!confirmMatch && !attestMatch)) return RECOVER_USAGE
    const reason = attestMatch?.[2]?.trim()
    if (attestMatch && !reason) return RECOVER_USAGE
    await service.requireCommandOwner()
    const operation = await service.recoverOrphan({
      jobID: parsedID.data, mode: attestMatch ? "attest" : "confirm",
      ...(reason ? { reason } : {}),
    })
    const after = operation.snapshot.jobs.find((item) => item.jobID === parsedID.data)
    return [`Taskfeed ${operation.outcome}. ${operation.message ?? "Request recorded"}`.trim(),
      after ? jobStatus(after) : undefined].filter(Boolean).join("\n")
  }
  const issue = /^[1-9]\d*$/u.test(argument) ? Number(argument) : undefined
  if (!issue || !Number.isSafeInteger(issue)) return RECOVER_USAGE
  const snapshot = await service.snapshotStrict()
  if (!snapshot.config.repository) return snapshot.config.error ?? "Taskfeed has no configured repository"
  const jobs = snapshot.jobs.filter((job) => job.task.repository === snapshot.config.repository && job.task.issueNumber === issue)
  if (jobs.length > 1) return `Taskfeed refused. Issue #${issue} matches multiple jobs.`
  const job = jobs[0]
  if (!job) return `Taskfeed has no job for #${issue} in ${snapshot.config.repository}`
  if (!job.canRecoverOrphan) {
    return `Taskfeed refused. Only executing jobs with an ambiguous or unresolved execution reservation can use orphan recovery. ${jobStatus(job)}`
  }
  const assessment = await service.assessOrphan({ jobID: job.jobID })
  const next = assessment.outcome === "inactive"
    ? `No change applied. To retire this attempt, run /taskfeed-recover-orphan --confirm ${job.jobID}`
    : assessment.outcome === "attestation_required"
      ? `No change applied. Explicit attestation requires a non-empty reason. Run /taskfeed-recover-orphan --attest ${job.jobID} <reason>`
      : "No change applied."
  return [
    `Taskfeed orphan recovery preflight for ${snapshot.config.repository}#${issue} job ${job.jobID} (revision ${job.revision}).`,
    jobStatus(job),
    `Assessment: ${assessment.outcome}. ${assessment.message}`,
    assessment.evidence ? `Evidence: ${assessment.evidence}` : undefined,
    assessment.warning,
    next,
  ].filter(Boolean).join("\n")
}

async function deleteJobCommand(service: TaskfeedService, argument: string): Promise<string> {
  const confirmMatch = /^--confirm (\S+)$/u.exec(argument)
  if (argument.startsWith("--")) {
    const parsedID = confirmMatch?.[1] ? JobId.safeParse(confirmMatch[1]) : undefined
    if (!parsedID?.success) return DELETE_USAGE
    await service.requireCommandOwner()
    const snapshot = await service.snapshotStrict()
    const job = orphanJob(service, snapshot, parsedID.data)
    const operation = await service.deleteJob({
      jobID: parsedID.data, confirm: true,
      ...(job ? { expectedRevision: job.revision } : {}),
    })
    return `Taskfeed ${operation.outcome}. ${operation.message ?? "Request recorded"}`
  }
  const issue = /^[1-9]\d*$/u.test(argument) ? Number(argument) : undefined
  if (!issue || !Number.isSafeInteger(issue)) return DELETE_USAGE
  const snapshot = await service.snapshotStrict()
  if (!snapshot.config.repository) return snapshot.config.error ?? "Taskfeed has no configured repository"
  const jobs = snapshot.jobs.filter((job) => job.task.repository === snapshot.config.repository && job.task.issueNumber === issue)
  if (jobs.length > 1) return `Taskfeed refused. Issue #${issue} matches multiple jobs.`
  const job = jobs[0]
  if (!job) return `Taskfeed has no job for #${issue} in ${snapshot.config.repository}`
  if (!job.canDelete) {
    return `Taskfeed refused. Only settled jobs with no unresolved execution, publication, delivery or other in-flight operation can be deleted. ${jobStatus(job)}`
  }
  return [
    `Taskfeed permanent delete preflight for ${snapshot.config.repository}#${issue}.`,
    `Job: ${job.jobID} · revision ${job.revision} · ${jobStatus(job)}`,
    "Permanent deletion removes only this local Taskfeed job and its disposable operational records. GitHub issues/PRs, branches, commits and worktrees are never changed or removed.",
    "Archive remains a separate local history control.",
    `No change applied. To permanently delete this job, run /taskfeed-delete --confirm ${job.jobID}`,
  ].join("\n")
}

export async function executeServerCommand(service: TaskfeedService, name: string, text: string): Promise<string> {
  const argument = text.trim()
  if (name === "taskfeed-recover-orphan") return await recoverOrphanCommand(service, argument)
  if (name === "taskfeed-delete") return await deleteJobCommand(service, argument)
  const adoption = name === "taskfeed-adopt-candidate" ? /^([1-9]\d*) ([0-9a-f]{40}) ([0-9a-f]{40})$/u.exec(argument) : undefined
  if (name === "taskfeed-adopt-candidate" && !adoption) {
    return "Usage /taskfeed-adopt-candidate <issue-number> <saved-sha> <replacement-sha>"
  }
  const needsIssue = name === "taskfeed-enqueue" || Boolean(adoption) || Object.hasOwn(jobActions, name)
  const issueNumber = adoption?.[1] ?? argument
  const issue = /^[1-9]\d*$/u.test(issueNumber) ? Number(issueNumber) : undefined
  if (needsIssue || (name === SERVER_STATUS_COMMAND && argument)) {
    if (!issue || !Number.isSafeInteger(issue)) return `Usage /${name} <issue-number>`
    const snapshot = await service.snapshotStrict()
    if (!snapshot.config.repository) return snapshot.config.error ?? "Taskfeed has no configured repository"
    const jobs = snapshot.jobs.filter((job) => job.task.repository === snapshot.config.repository && job.task.issueNumber === issue)
    if (jobs.length > 1) return `Taskfeed refused. Issue #${issue} matches multiple jobs.`
    const job = jobs[0]
    if (name === "taskfeed-enqueue") {
      if (job && job.status !== "cancelled") return `Taskfeed kept the existing job. ${jobStatus(job)}`
      await service.requireCommandOwner()
      const updated = await service.reEnqueue(issue)
      const admitted = updated.jobs.find((item) => item.task.repository === snapshot.config.repository && item.task.issueNumber === issue)
      return admitted ? `Taskfeed enqueued. ${jobStatus(admitted)}` : "Taskfeed failed to confirm admission"
    }
    if (!job) return `Taskfeed has no job for #${issue} in ${snapshot.config.repository}`
    if (name === SERVER_STATUS_COMMAND) return jobStatus(job)
    await service.requireCommandOwner()
    if (adoption) {
      const updated = await service.adoptCandidate({ jobID: job.jobID, expectedHeadSHA: adoption[2]!, candidateSHA: adoption[3]! })
      const after = updated.jobs.find((item) => item.jobID === job.jobID)
      return after ? jobStatus(after) : "Replacement commit recorded"
    }
    const action = jobActions[name as keyof typeof jobActions]
    const operation = await service.requestControl({
      action, jobID: job.jobID,
    })
    const after = operation.snapshot.jobs.find((item) => item.jobID === job.jobID)
    return [`Taskfeed ${operation.outcome === "pending" ? "queued" : operation.outcome}. ${operation.message ?? "Request queued"}`, after ? jobStatus(after) : undefined].filter(Boolean).join("\n")
  }
  if (argument) return `Usage /${name}`
  if (name === SERVER_STATUS_COMMAND) return projectStatus(await service.snapshotStrict())
  await service.requireCommandOwner()
  if (name === "taskfeed-refresh") {
    const snapshot = await service.refreshNow()
    if (!snapshot.scheduler.enabled) return "Taskfeed refreshed local state. Scheduling is disabled by scheduler.enabled in .taskfeed.yaml."
    if (snapshot.scheduler.paused) return "Taskfeed refreshed local state. Scheduling is paused."
    if (!snapshot.scheduler.ready || snapshot.scheduler.lastError || snapshot.scheduler.lastPollAt === null) {
      return `Taskfeed refresh failed. ${snapshot.scheduler.lastError ?? snapshot.config.error ?? "Scheduler is not ready"}`
    }
    return `Taskfeed refreshed. ${projectStatus(snapshot)}`
  }
  const paused = name === "taskfeed-pause" || name === "taskfeed-off"
  const snapshot = await service.setPaused(paused)
  const applied = snapshot.scheduler.paused === paused
  const disabled = !snapshot.scheduler.enabled && !paused
    ? " Scheduling stays disabled because scheduler.enabled is false in .taskfeed.yaml."
    : ""
  return `Taskfeed ${applied ? "updated" : "could not confirm the requested setting"}.${disabled} ${projectStatus(snapshot)}`
}

export async function registerServerCommands(ctx: OpenCodePluginContext, service: TaskfeedService): Promise<void> {
  await ctx.command.transform((editor) => {
    for (const [name, description] of Object.entries(commands)) {
      editor.add({
        name,
        description,
        execute: async ({ prompt, sessionID, delivery }) => {
          let result: string
          try {
            result = await executeServerCommand(service, name, prompt.text ?? "")
          } catch (error) {
            result = `Taskfeed failed. ${error instanceof Error ? error.message : String(error)}`
          }
          await ctx.session.synthetic({ sessionID, text: redact(result), description, delivery, resume: false })
        },
      })
    }
  })
}
