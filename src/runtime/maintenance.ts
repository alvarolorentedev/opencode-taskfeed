
import type { CapacityPort, Executor } from "../core/ports.js"
import type { Job, MaintenanceFinding, MaintenanceReport, ResetReport } from "../core/types.js"
import type { ReadyBackends } from "./backends.js"
import type { ProjectStore } from "../storage/jobs.js"
import { errorMessage } from "./provider-utils.js"
import type { RemovalVerification } from "./job-removal.js"

export interface MaintenanceContext {
  projectKey: string
  store: ProjectStore
  capacity: CapacityPort
  loadBackend: () => Promise<ReadyBackends | undefined>
  verifyJobInactive: (job: Job, backend: ReadyBackends | undefined, strict: boolean) => Promise<RemovalVerification>
  executorFor: (backend: ReadyBackends, job: Pick<Job, "execution">) => Executor
  issueProblem: (job: Job, backend: ReadyBackends, warnings: string[]) => Promise<string | undefined>
}

export async function buildMaintenanceReport(input: MaintenanceContext & { now: number }): Promise<MaintenanceReport> {
  const now = input.now
  const findings: MaintenanceFinding[] = []
  const warnings: string[] = []
  const jobs = await input.store.list()
  const jobIDs = new Set(jobs.map((job) => job.jobID))
  const backend = await input.loadBackend()
  const slots = (await input.capacity.snapshot().catch((error) => {
    warnings.push(`Could not inspect capacity reservations: ${errorMessage(error)}`)
    return undefined
  }))?.slots.filter((slot) => slot.projectKey === input.projectKey) ?? []
  const slotByJob = new Map(slots.map((slot) => [slot.jobID, slot]))

  for (const job of jobs) {
    const problems: string[] = []
    let sessionMissing = false
    let active = false
    const verification = await input.verifyJobInactive(job, backend, false)
    if (verification.active) {
      active = true
      problems.push(verification.reason)
    }
    if (job.execution.type === "agent" && job.executionRef?.sessionID && backend) {
      try {
        const observation = await input.executorFor(backend, job).inspect({
          jobID: job.jobID,
          sessionID: job.executionRef.sessionID,
          promptMessageID: job.executionRef.promptMessageID,
          workspaceDirectory: job.workspace?.directory,
        })
        if (observation.state === "blocked" && observation.error?.code === "session_missing") {
          sessionMissing = true
          problems.push("Native session is missing")
        } else if (
          observation.state === "running" ||
          observation.state === "starting" ||
          observation.state === "paused" ||
          observation.state === "awaiting_approval" ||
          (observation.state === "blocked" && observation.error?.code === "permission_pending")
        ) {
          active = true
          problems.push(`Native execution may be active (${observation.state})`)
        }
      } catch (error) {
        warnings.push(`Could not inspect native session for #${job.task.issueNumber}: ${errorMessage(error)}`)
      }
    } else if (job.executionRef && job.execution.type === "workflow" && backend) {
      try {
        const observation = await input.executorFor(backend, job).inspect({
          jobID: job.jobID,
          runID: job.executionRef.runID,
          workspaceDirectory: job.workspace?.directory,
        })
        if (observation.state === "blocked" && observation.error?.code === "run_missing") {
          problems.push("Flowgraph run reference is missing")
        } else if (
          observation.state === "running" ||
          observation.state === "starting" ||
          observation.state === "paused" ||
          observation.state === "awaiting_approval"
        ) {
          active = true
          problems.push(`Flowgraph run may be active (${observation.state})`)
        }
      } catch (error) {
        warnings.push(`Could not inspect Flowgraph run for #${job.task.issueNumber}: ${errorMessage(error)}`)
      }
    }
    if (!job.workspace) {
      if (job.executionRef || job.capacity) problems.push("Worktree reference is missing")
    } else if (backend) {
      try {
        const state = await backend.workspace.state(job.workspace)
        if (!state.exists) problems.push("Worktree is missing")
      } catch (error) {
        warnings.push(`Could not inspect worktree for #${job.task.issueNumber}: ${errorMessage(error)}`)
      }
    }
    if (backend) {
      const issue = await input.issueProblem(job, backend, warnings)
      if (issue) problems.push(issue)
    }
    const slot = slotByJob.get(job.jobID)
    if (job.capacity && !slot) problems.push("Job references a capacity reservation that no longer exists")
    if (!job.capacity && slot) problems.push("An unreferenced capacity reservation exists for this job")
    if (problems.length > 0) {
      findings.push({
        kind: "job",
        id: job.jobID,
        jobID: job.jobID,
        title: `#${job.task.issueNumber} ${job.status}`,
        detail: problems.join("; "),
        active,
        requiresOverride: job.status === "blocked" || job.capacity !== null || sessionMissing || (!job.capacity && slot !== undefined),
        capacity: job.capacity,
      })
    }
  }

  for (const slot of slots) {
    if (jobIDs.has(slot.jobID)) continue
    findings.push({
      kind: "capacity",
      id: slot.jobID,
      jobID: slot.jobID,
      title: `Capacity reservation ${slot.jobID}`,
      detail: `No job record owns this ${slot.state} capacity reservation`,
      active: false,
      requiresOverride: true,
      capacity: { token: slot.token, generation: slot.generation, state: slot.state },
    })
  }
  for (const entry of await input.store.indexEntries()) {
    if (jobIDs.has(entry.jobID)) continue
    findings.push({
      kind: "index",
      id: entry.key,
      jobID: entry.jobID,
      title: "Dangling issue index",
      detail: `Index points to missing job ${entry.jobID}`,
      active: false,
      requiresOverride: false,
      capacity: null,
    })
  }
  for (const control of await input.store.controls()) {
    if (control.jobID && jobIDs.has(control.jobID)) continue
    findings.push({
      kind: "control",
      id: control.id,
      jobID: control.jobID ?? null,
      title: `Pending ${control.action} request`,
      detail: control.jobID ? `Request targets missing job ${control.jobID}` : "Request has no job target",
      active: false,
      requiresOverride: false,
      capacity: null,
    })
  }
  return { projectKey: input.projectKey, checkedAt: now, findings, warnings }
}

export async function buildResetPreflight(
  input: Pick<MaintenanceContext, "projectKey" | "store" | "capacity" | "loadBackend" | "verifyJobInactive"> & {
    dryRun: boolean
  },
): Promise<ResetReport> {
  const backend = await input.loadBackend()
  const settings = await input.store.settings()
  const config = backend?.config.config
  const automationEnabled = settings.enabledOverride ?? config?.scheduler.enabled ?? false
  const blocked: string[] = []
  const warnings: string[] = []
  if (automationEnabled) blocked.push("Disable Taskfeed automation before resetting")
  if (config?.scheduler.enabled) {
    blocked.push("Set scheduler.enabled: false in .taskfeed/config.yaml before resetting; reset clears runtime overrides")
  }
  const jobs = await input.store.list()
  for (const job of jobs) {
    const verification = await input.verifyJobInactive(job, backend, true)
    if (verification.active) {
      blocked.push(`#${job.task.issueNumber} is active: ${verification.reason}`)
    } else if (!verification.verifiedInactive) {
      blocked.push(`#${job.task.issueNumber} inactivity is unverified: ${verification.reason}`)
    }
  }
  const slots = (await input.capacity.snapshot()).slots.filter(
    (slot) => slot.projectKey === input.projectKey,
  )
  const jobByID = new Map(jobs.map((job) => [job.jobID, job]))
  for (const slot of slots) {
    const job = jobByID.get(slot.jobID)
    if (!job) {
      blocked.push(`Capacity reservation ${slot.jobID} has no job record; inactivity cannot be verified`)
    } else if (!job.capacity) {
      blocked.push(`Capacity reservation ${slot.jobID} is not referenced by its job; inactivity cannot be verified`)
    }
  }
  const controls = await input.store.controls()
  const indexes = (await input.store.indexEntries()).map((entry) => entry.key)
  const tombstones = (await input.store.removals()).map((removal) => removal.taskKey)
  return {
    projectKey: input.projectKey,
    dryRun: input.dryRun,
    executed: false,
    automationEnabled,
    blocked,
    jobs: jobs.map((job) => ({
      jobID: job.jobID,
      taskKey: job.taskKey,
      issueNumber: job.task.issueNumber,
      status: job.status,
      sessionID: job.executionRef?.sessionID ?? job.executionRef?.rootSessionID ?? null,
      workspaceDirectory: job.workspace?.directory ?? null,
      capacity: job.capacity,
    })),
    controls: controls.map((control) => ({
      id: control.id,
      action: control.action,
      jobID: control.jobID ?? null,
    })),
    indexes,
    tombstones,
    capacity: slots.map((slot) => ({ jobID: slot.jobID, state: slot.state, generation: slot.generation })),
    settings: await input.store.hasSettings(),
    warnings,
  }
}
