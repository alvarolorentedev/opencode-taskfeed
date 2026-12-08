import type { OpenCodePluginContext } from "../executors/native/bridge.js"
import type { JobView, TaskfeedSnapshot } from "../core/types.js"
import { blockerDetails } from "../core/comments.js"
import { SERVER_STATUS_COMMAND } from "../commands.js"
import { redact } from "../util/redact.js"
import { Refusal } from "./job-controls.js"
import type { TaskfeedService } from "./service.js"

const commands = {
  [SERVER_STATUS_COMMAND]: "Show Taskfeed project status or the status of an issue",
  "taskfeed-on": "Enable Taskfeed automation",
  "taskfeed-off": "Disable Taskfeed automation",
  "taskfeed-pause": "Pause Taskfeed scheduling",
  "taskfeed-resume": "Resume Taskfeed scheduling",
  "taskfeed-refresh": "Refresh the Taskfeed queue",
  "taskfeed-resume-job": "Continue the current Taskfeed obligation for an issue",
  "taskfeed-continue": "Continue the current Taskfeed obligation for an issue",
  "taskfeed-adopt-candidate": "Adopt an exact replacement commit for a finished Taskfeed job",
  "taskfeed-recover": "Reconcile a Taskfeed job by GitHub issue number",
  "taskfeed-retry": "Retry a Taskfeed job by GitHub issue number",
  "taskfeed-cancel": "Cancel a Taskfeed job by GitHub issue number",
  "taskfeed-enqueue": "Enqueue an authorized GitHub issue by number",
} as const

type Name = keyof typeof commands
const jobActions = {
  "taskfeed-resume-job": "resume_job",
  "taskfeed-continue": "resume_job",
  "taskfeed-recover": "recover",
  "taskfeed-retry": "retry",
  "taskfeed-cancel": "cancel",
} as const

function jobStatus(job: JobView): string {
  return [
    `#${job.task.issueNumber} ${job.status} (attempt ${job.attempts}) · priority ${job.priority}`,
    ...blockerDetails(job, Boolean(job.sessionID || job.runID)),
    job.externalOutcome?.message,
    job.integrationStatus && `Independent review: ${job.integrationStatus}`,
    job.publication?.mergeCommitSHA && `Merged commit: ${job.publication.mergeCommitSHA}`,
    job.gate?.noticeFailure && (job.gate.noticeFailure.retryAt
      ? `Review notice retry at ${new Date(job.gate.noticeFailure.retryAt).toISOString()}`
      : `Review notice requires retry after ${job.gate.noticeFailure.attempts} attempt(s): ${job.gate.noticeFailure.error}`),
    job.queueReason,
    job.publication?.baseAdvanced && "The remote base advanced beyond this candidate. The original task branch was preserved.",
    job.pullRequestURL,
  ].filter(Boolean).join(" · ")
}

function githubStatus(snapshot: TaskfeedSnapshot): string | undefined {
  const remote = snapshot.scheduler.remote
  const repository = snapshot.config.repository
  if (!remote || !repository) return undefined
  const operations = Object.entries(remote.diagnostics.repositories[repository] ?? {})
  const counts = operations.reduce((total, [, value]) => ({
    cli: total.cli + value.cliInvocations,
    known: total.known + value.knownRequests,
    estimated: total.estimated + value.estimatedRequests,
    unmeasured: total.unmeasured + value.unmeasuredApiInvocations,
  }), { cli: 0, known: 0, estimated: 0, unmeasured: 0 })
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
    `GitHub ${repository}: ${cooldown} · ${counts.known} known requests, ${counts.estimated} estimated, ${counts.unmeasured} unmeasured API invocations across ${counts.cli} CLI calls`,
    `GitHub allowance: ${resource("core")} · ${resource("graphql")} · ${deferred} deferred attempts`,
    top.length === 0 ? undefined : `GitHub top operations: ${top.join(" · ")}`,
    remote.diagnostics.recentFailures.length === 0 ? undefined : `Recent GitHub failures: ${remote.diagnostics.recentFailures.slice(-3).map((failure) => `${failure.kind} ${failure.resource} until ${new Date(failure.retryAt).toISOString()}`).join(" · ")}`,
  ].filter(Boolean).join("\n")
}

function projectStatus(snapshot: TaskfeedSnapshot): string {
  const scheduler = snapshot.scheduler
  return [
    `Taskfeed ${snapshot.plugin.version} · ${snapshot.config.repository ?? snapshot.project.canonical}`,
    `Automation ${scheduler.enabled ? "enabled" : "disabled"}${scheduler.paused ? ", paused" : ""} · Scheduler ${scheduler.leader ? "owner" : "standby"}`,
    `Capacity ${scheduler.running}/${scheduler.concurrency} · Global ${scheduler.globalUsed}/${scheduler.globalLimit}`,
    githubStatus(snapshot),
    snapshot.config.error ?? scheduler.lastError,
    ...snapshot.warnings.slice(-5),
    ...snapshot.jobs.slice(0, 20).map(jobStatus),
    ...(snapshot.jobs.length > 20 ? [`Showing 20 of ${snapshot.jobs.length} jobs. Use /taskfeed-status <issue-number> for a specific job.`] : []),
  ].filter(Boolean).join("\n")
}

async function execute(service: TaskfeedService, name: Name, text: string): Promise<string> {
  const argument = text.trim()
  const refreshExecutionPolicy = name === "taskfeed-retry" && /^[1-9]\d*\s+--refresh-policy$/u.test(argument)
  const adoption = name === "taskfeed-adopt-candidate" ? /^([1-9]\d*) ([0-9a-f]{40}) ([0-9a-f]{40})$/u.exec(argument) : undefined
  if (name === "taskfeed-adopt-candidate" && !adoption) return "Usage /taskfeed-adopt-candidate <issue-number> <saved-sha> <replacement-sha>"
  const needsIssue = name === "taskfeed-enqueue" || adoption || Object.hasOwn(jobActions, name)
  const issueNumber = adoption?.[1] ?? (refreshExecutionPolicy ? argument.split(/\s+/u)[0]! : argument)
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
      action, jobID: job.jobID, requestedBy: "server-command",
      ...(refreshExecutionPolicy ? { refreshExecutionPolicy: true } : {}),
    })
    const after = operation.snapshot.jobs.find((item) => item.jobID === job.jobID)
    return [`Taskfeed ${operation.outcome === "pending" ? "queued" : operation.outcome}. ${operation.message ?? "Request queued"}`, after ? jobStatus(after) : undefined].filter(Boolean).join("\n")
  }
  if (argument) return `Usage /${name}`
  if (name === SERVER_STATUS_COMMAND) return projectStatus(await service.snapshotStrict())
  await service.requireCommandOwner()
  if (name === "taskfeed-refresh") {
    const snapshot = await service.refreshNow()
    if (!snapshot.scheduler.enabled || snapshot.scheduler.paused) return "Taskfeed refreshed local state. Discovery is disabled or paused."
    if (!snapshot.scheduler.ready || snapshot.scheduler.lastError || snapshot.scheduler.lastPollAt === null) {
      return `Taskfeed refresh failed. ${snapshot.scheduler.lastError ?? snapshot.config.error ?? "Scheduler is not ready"}`
    }
    return `Taskfeed refreshed. ${projectStatus(snapshot)}`
  }
  const enabled = name === "taskfeed-on"
  const paused = name === "taskfeed-pause"
  const automation = enabled || name === "taskfeed-off"
  const snapshot = automation ? await service.setEnabled(enabled) : await service.setPaused(paused)
  const applied = automation ? snapshot.scheduler.enabled === enabled : snapshot.scheduler.paused === paused
  return `Taskfeed ${applied ? "updated" : "could not confirm the requested setting"}. ${projectStatus(snapshot)}`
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
            result = await execute(service, name as Name, prompt.text ?? "")
          } catch (error) {
            result = `Taskfeed ${error instanceof Refusal ? "refused" : "failed"}. ${error instanceof Error ? error.message : String(error)}`
          }
          await ctx.session.synthetic({ sessionID, text: redact(result), description, delivery, resume: false })
        },
      })
    }
  })
}
