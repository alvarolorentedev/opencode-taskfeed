import { appendFileSync, existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { executionSelection, type Intake, type Job } from "../../src/core/job.js"
import type { Delivery } from "../../src/core/ports.js"
import type { PullObservation } from "../../src/core/review.js"
import type { ExecutionProvider, Observation, SchedulePolicy, TaskSource, WorkspacePort } from "../../src/core/scheduler-types.js"
import { Scheduler } from "../../src/core/scheduler.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const config = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as {
  filename: string; project: string; globalLimit: number; concurrency: number; claimMs?: number;
  events: string; coordinator?: boolean; tickMs?: number; pollMs?: number; selection?: Job["selection"];
  host: { harness: string; instance: string; role?: "worker" | "both" };
  capabilities?: { agents?: string[]; workflows?: { name: string; valid: boolean; errors?: string[] }[]; unavailable?: boolean };
  behavior?: { crashJob?: string; crashMode?: "before-verify" | "after-verify"; unknownJobs?: string[];
    failureJobs?: string[]; finishDir?: string };
  source?: {
    issues?: { key: string; state: "open" | "closed" }[]; ready?: Intake[];
    pulls?: { jobID: string; value: PullObservation }[]; waiting?: { key: string; message: string }[];
    controls?: Observation["controls"][number][];
  };
}

const events = config.events
function event(type: string, fields: Record<string, unknown> = {}) {
  appendFileSync(events, `${JSON.stringify({ type, host: config.host.instance, at: Date.now(), ...fields })}\n`)
}

const db = new ProjectDatabase(config.project, config.globalLimit, config.filename)
const host = config.host
function pulse() {
  db.heartbeatRuntime(host.harness, host.instance)
  if (config.coordinator) db.lease()
}
pulse()
const pulseTimer = setInterval(pulse, 25)
pulseTimer.unref?.()

const policy: SchedulePolicy = {
  enabled: true, concurrency: config.concurrency, publication: false, deliveryMode: "manual",
  selection: config.selection ?? { type: "agent", name: "build" }, attempts: 2, pollMs: config.pollMs ?? 60_000,
}
const acked = new Set<string>()
const issues = new Map((config.source?.issues ?? []).map((item) => [item.key, item.state] as const))
const pulls = new Map((config.source?.pulls ?? []).map((item) => [item.jobID, item.value] as const))
const waiting = new Map((config.source?.waiting ?? []).map((item) => [item.key, item.message] as const))
const ready = config.source?.ready ?? []
const controls = config.source?.controls ?? []

const source: TaskSource = {
  async observe(jobs): Promise<Observation> {
    event("poll")
    const allIssues = new Map<string, "open" | "closed">()
    for (const job of jobs) allIssues.set(job.issue.key, issues.get(job.issue.key) ?? "open")
    for (const [key, state] of issues) allIssues.set(key, state)
    const readyNow = ready.filter((candidate) => !jobs.some((job) => job.issue.key === candidate.issue.key)
      && !acked.has(candidate.authorization.id))
    const controlsNow = controls.filter((control) => !acked.has(control.id))
    return {
      ready: readyNow, issues: allIssues, pulls: new Map(pulls), waiting: new Map(waiting), controls: controlsNow,
      acknowledgeCommand: (id: string) => {
        if (!acked.has(id)) { acked.add(id); event("ack", { id }) }
      },
    }
  },
  async authorize(candidate) { return candidate },
  async authorizeStart() { return true },
  async authorizeControl() { return true },
  async requirements() { return "Implement the issue" },
}

const workspace: WorkspacePort = {
  async prepare(job) {
    event("prepare", { jobID: job.id })
    return {
      directory: `/simulated/worktree/${job.id}`, branch: `taskfeed/issue-${job.issue.number}`,
      baseBranch: "main", baseSHA: "b".repeat(40), strategy: "simulated", createdAt: Date.now(),
    }
  },
  async candidate() { return { sha: "a".repeat(40), unchanged: false, dirty: false } },
}

const behavior = config.behavior ?? {}
const capabilities = config.capabilities ?? {}
const observed = new Set<string>()
const provider: ExecutionProvider = {
  requestID(job, attempt = job.attempt) { return `msg_tf-${job.id}-${attempt}` },
  accepts(job) {
    if (job.ownership && job.ownership.harness !== host.harness) {
      return { ok: false, message: `owned by ${job.ownership.harness}`, kind: job.phase === "executing" ? "unknown" : "blocked" }
    }
    if (job.phase === "executing" && job.ownership?.adapter &&
        job.ownership.adapter !== executionSelection(job).type) {
      return { ok: false, message: `owned by ${job.ownership.adapter}`, kind: "unknown" }
    }
    return { ok: true }
  },
  async preflight(job) {
    event("preflight", { jobID: job.id })
    if (capabilities.unavailable) return { ok: false, message: "required host permission is unavailable" }
    const selection = executionSelection(job)
    if (selection.type === "agent" && capabilities.agents &&
        !capabilities.agents.includes(selection.name)) {
      return { ok: false, message: `configured agent ${selection.name} is unavailable` }
    }
    if (selection.type === "workflow" && capabilities.workflows) {
      const workflow = capabilities.workflows.find((item) => item.name === selection.name)
      if (!workflow) return { ok: false, message: `configured workflow ${selection.name} is unavailable` }
      if (!workflow.valid) return { ok: false, message: `configured workflow ${selection.name} is invalid` }
    }
    return { ok: true }
  },
  async admit(job, verify, saveHandle) {
    event("admit", { jobID: job.id })
    if (behavior.crashJob === job.id && behavior.crashMode === "before-verify") process.exit(42)
    await verify()
    event("dispatched", { jobID: job.id })
    if (behavior.crashJob === job.id && behavior.crashMode === "after-verify") process.exit(43)
    event("side-effect", { jobID: job.id })
    const handle = { sessionID: `ses_${host.instance}_${job.id}`, nativeID: `ses_${host.instance}_${job.id}` }
    saveHandle?.(handle)
    return handle
  },
  async observe(job) {
    if (!observed.has(job.id)) { observed.add(job.id); event("observe", { jobID: job.id }) }
    if (behavior.unknownJobs?.includes(job.id)) {
      return { kind: "unknown", message: "Simulated provider state is unavailable" }
    }
    if (behavior.failureJobs?.includes(job.id)) {
      return { kind: "failure", message: "Simulated execution failure", retryable: false }
    }
    const finishDir = behavior.finishDir ?? path.dirname(events)
    if (existsSync(path.join(finishDir, `finish-${job.id}`))) {
      return { kind: "success", summary: "Completed", handle: job.handle }
    }
    return { kind: "active", handle: job.handle }
  },
  async cancel() {},
}

const delivery: Delivery = {
  async publish(job) {
    return { number: 1, url: "https://example.test/pull/1", sha: job.candidate ?? "a".repeat(40),
      branch: job.workspace?.branch ?? "task", base: "main" }
  },
  async feedback() { return undefined },
  async authorizeFeedback() { return true },
  async completion() { return undefined },
  async authorizeCompletion() { return false },
  async merge() { return { kind: "rejected", message: "not used" } },
  async openReviewWindow() { return Date.now() },
  async notifyReview() { return 1 },
  async findReviewNotice() { return undefined },
}

let sequence = 0
const scheduler = new Scheduler({
  store: db, project: config.project, source, workspace, delivery,
  execution: () => provider,
  ownership: () => ({ harness: host.harness, instance: host.instance }),
  id: () => `${host.instance}-job-${++sequence}`,
  clock: Date.now, policy: () => policy, report: (error) => error instanceof Error ? error.message : String(error),
  role: host.role ?? "both", ...(config.claimMs === undefined ? {} : { claimMs: config.claimMs }),
})

let stopping = false
process.on("SIGTERM", () => { stopping = true })
process.on("SIGINT", () => { stopping = true })
event("started")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
while (!stopping) {
  try { await scheduler.tick() }
  catch (error) { event("error", { message: error instanceof Error ? error.message : String(error) }) }
  await sleep(config.tickMs ?? 20)
}
clearInterval(pulseTimer)
db.close(true)
event("stopped")
process.exit(0)
