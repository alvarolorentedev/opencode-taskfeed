import { lstatSync, mkdirSync, openSync, closeSync, constants } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import { type Job, JobContextSchema, JobDocumentSchema, StoredJob } from "../core/job.js"
import { executionIDFor, legacyExecutionOwnership, legacyRequestID } from "../core/ownership.js"
import { LegacyJobSchema, migrateLegacyJob } from "./legacy-job.js"
import { canDeleteJob, consumedReceiptIDs } from "../core/controls.js"
import { SupersededClaimError, type JobClaim } from "../core/ports.js"
import type { SchedulerStore } from "../core/scheduler.js"

// Config owns scheduler.enabled; only runtime pause/resume and cutover are persisted here.
const Settings = z.object({ paused: z.boolean().default(false), cutover: z.number().optional() })
export const WorkerCall = z.object({
  id: z.string().uuid(), project: z.string(), owner: z.string().uuid(), directory: z.string(),
  expires: z.number(), method: z.enum(["capabilities", "listWorkflows", "listRuns", "findRun", "getRun", "getRunStep", "startRun", "cancelRun"]),
  input: z.unknown().optional(), job: z.string().optional(), revision: z.number().optional(),
})
export type WorkerCall = z.infer<typeof WorkerCall>
export type WorkerResult = { output: unknown } | { error: string; rejected: boolean; transient?: boolean }
const leaseMs = 20_000
const runtimeMs = 5_000
const claimMs = 20_000

export const PROJECT_TABLES = [
  "jobs", "leases", "settings", "worker_calls", "job_tombstones", "consumed_receipts", "job_claims",
] as const
export type ProjectKeyTableCounts = Record<(typeof PROJECT_TABLES)[number], number>
export interface ProjectKeyMigration {
  readonly checkout: string
  readonly legacyKeys: readonly string[]
}
export interface ProjectKeyConflictDetails {
  readonly checkout: string
  readonly targetKey: string
  readonly target: ProjectKeyTableCounts
  readonly legacy: readonly { readonly key: string; readonly counts: ProjectKeyTableCounts }[]
  readonly filename: string
}
export class ProjectKeyMigrationError extends Error {
  readonly code = "project_key_conflict" as const
  constructor(message: string, readonly details: ProjectKeyConflictDetails) {
    super(message)
    this.name = "ProjectKeyMigrationError"
  }
}

function formatCounts(counts: ProjectKeyTableCounts) {
  return PROJECT_TABLES.map((table) => `${table}=${counts[table]}`).join(", ")
}

function parseProjectDocument(body: unknown, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(body))
  } catch {
    throw new Error(`Taskfeed could not parse ${label} while migrating its project key`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Taskfeed found an invalid ${label} while migrating its project key`)
  }
  return parsed as Record<string, unknown>
}

function secureFile(filename: string) {
  const parent = path.dirname(filename)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const directory = lstatSync(parent)
  const uid = process.getuid?.()
  if (!directory.isDirectory() || (uid !== undefined && directory.uid !== uid) || (directory.mode & 0o077)) {
    throw new Error("Taskfeed requires a private local state directory")
  }
  closeSync(openSync(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600))
  const file = lstatSync(filename)
  if (!file.isFile() || (uid !== undefined && file.uid !== uid) || (file.mode & 0o077)) {
    throw new Error("Taskfeed state must be a private regular file")
  }
}

export function stateDirectory() {
  const home = process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state")
  if (!path.isAbsolute(home)) throw new Error("XDG_STATE_HOME must be absolute")
  return path.join(home, "opencode-taskfeed")
}

function parseJob(body: string): Job {
  const doc = JobDocumentSchema.parse(JSON.parse(body) as unknown)
  return new StoredJob(doc.value, doc.context)
}

function serialize(job: Job): string {
  return JSON.stringify(JobDocumentSchema.parse({ version: 1, value: job.value, context: job.context }))
}

export class ProjectDatabase implements SchedulerStore {
  readonly owner = randomUUID()
  private readonly db: DatabaseSync

  constructor(
    readonly project: string,
    readonly globalLimit: number,
    filename = path.join(stateDirectory(), "v4.sqlite"),
    migration?: ProjectKeyMigration,
  ) {
    if (filename !== ":memory:") secureFile(filename)
    this.db = new DatabaseSync(filename)
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, project TEXT NOT NULL, issue TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_project ON jobs(project);
      CREATE TABLE IF NOT EXISTS leases (project TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL, global_limit INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS remote_state (host TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (project TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS worker_calls (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, directory TEXT NOT NULL, expires INTEGER NOT NULL,
        body TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, result TEXT
      );
      CREATE TABLE IF NOT EXISTS job_tombstones (
        project TEXT NOT NULL, job_id TEXT NOT NULL, issue_key TEXT NOT NULL, revision INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project, job_id)
      );
      CREATE TABLE IF NOT EXISTS consumed_receipts (
        project TEXT NOT NULL, receipt_id TEXT NOT NULL, deleted_at INTEGER NOT NULL,
        PRIMARY KEY(project, receipt_id)
      );
      CREATE TABLE IF NOT EXISTS runtimes (
        owner TEXT PRIMARY KEY, harness TEXT NOT NULL, instance TEXT, expires INTEGER NOT NULL, global_limit INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_claims (
        project TEXT NOT NULL, job_id TEXT NOT NULL, owner TEXT NOT NULL, token TEXT NOT NULL,
        expires INTEGER NOT NULL, slot INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project, job_id)
      );
    `)
    try {
      const legacyKeys = (migration?.legacyKeys ?? []).filter((key, index, all) =>
        key.length > 0 && key !== this.project && all.indexOf(key) === index)
      if (migration && legacyKeys.length > 0) {
        this.assertProjectKeyMigration(this.inspectProjectKey(legacyKeys), migration, filename)
      }
      this.migrateJobs()
      this.migrateOperations()
      this.migrateLifecycle()
      this.migrateOwnership()
      if (migration && legacyKeys.length > 0) {
        this.migrateProjectKey(legacyKeys, migration, filename)
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private tableCounts(project: string): ProjectKeyTableCounts {
    const counts = {} as ProjectKeyTableCounts
    for (const table of PROJECT_TABLES) {
      const row = this.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE project=?`).get(project)!
      counts[table] = Number(row.count)
    }
    return counts
  }

  private inspectProjectKey(legacyKeys: readonly string[]) {
    return {
      target: this.tableCounts(this.project),
      legacy: legacyKeys.map((key) => ({ key, counts: this.tableCounts(key) }))
        .filter((entry) => Object.values(entry.counts).some((count) => count > 0)),
    }
  }

  private assertProjectKeyMigration(
    state: { target: ProjectKeyTableCounts; legacy: readonly { key: string; counts: ProjectKeyTableCounts }[] },
    migration: ProjectKeyMigration,
    filename: string,
  ) {
    const targetHasRows = Object.values(state.target).some((count) => count > 0)
    if (!(targetHasRows && state.legacy.length > 0) && state.legacy.length <= 1) return
    const legacy = state.legacy.map((entry) => `${entry.key} (${formatCounts(entry.counts)})`).join("; ")
    throw new ProjectKeyMigrationError(
      `Taskfeed refused to migrate project state for checkout ${migration.checkout}: duplicate state exists under ` +
      `canonical key ${this.project} (${formatCounts(state.target)}) and legacy key(s) ${legacy}. ` +
      `No project rows were changed. Back up ${filename === ":memory:" ? "the in-memory database" : filename}, ` +
      "inspect the listed tables, and remove or reconcile the duplicate project state before reopening this checkout.",
      {
        checkout: migration.checkout,
        targetKey: this.project,
        target: state.target,
        legacy: state.legacy,
        filename,
      },
    )
  }

  private migrateProjectKey(legacyKeys: readonly string[], migration: ProjectKeyMigration, filename: string) {
    this.tx(() => {
      const state = this.inspectProjectKey(legacyKeys)
      this.assertProjectKeyMigration(state, migration, filename)
      if (state.legacy.length === 0) return
      const old = state.legacy[0]!.key
      const target = this.project

      const jobs = this.db.prepare("SELECT id, body FROM jobs WHERE project=?").all(old)
      const updateJob = this.db.prepare("UPDATE jobs SET project=?, body=? WHERE project=? AND id=?")
      for (const row of jobs) {
        const record = parseProjectDocument(row.body, `job ${String(row.id)}`)
        const context = record.context
        if (typeof context === "object" && context !== null && !Array.isArray(context)) {
          record.context = { ...(context as Record<string, unknown>), project: target }
        } else if (typeof record.project === "string") {
          record.project = target
        } else {
          throw new Error(`Taskfeed could not locate the project field in job ${String(row.id)} while migrating its project key`)
        }
        updateJob.run(target, JSON.stringify(record), old, String(row.id))
      }

      const workerCalls = this.db.prepare("SELECT id, body FROM worker_calls WHERE project=?").all(old)
      const updateWorker = this.db.prepare("UPDATE worker_calls SET project=?, body=? WHERE project=? AND id=?")
      for (const row of workerCalls) {
        const record = parseProjectDocument(row.body, `worker call ${String(row.id)}`)
        record.project = target
        updateWorker.run(target, JSON.stringify(record), old, String(row.id))
      }

      const tombstones = this.db.prepare("SELECT job_id, body FROM job_tombstones WHERE project=?").all(old)
      const updateTombstone = this.db.prepare("UPDATE job_tombstones SET project=?, body=? WHERE project=? AND job_id=?")
      for (const row of tombstones) {
        const record = parseProjectDocument(row.body, `job tombstone ${String(row.job_id)}`)
        record.project = target
        updateTombstone.run(target, JSON.stringify(record), old, String(row.job_id))
      }

      this.db.prepare("UPDATE leases SET project=? WHERE project=?").run(target, old)
      this.db.prepare("UPDATE settings SET project=? WHERE project=?").run(target, old)
      this.db.prepare("UPDATE consumed_receipts SET project=? WHERE project=?").run(target, old)
      this.db.prepare("UPDATE job_claims SET project=? WHERE project=?").run(target, old)

      for (const table of PROJECT_TABLES) {
        const row = this.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE project=?`).get(old)!
        if (Number(row.count) !== 0) {
          throw new Error(`Project key migration left rows in ${table} under ${old}`)
        }
      }
    })
  }

  private migrateJobs() {
    this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=6").get()) return
      for (const row of this.db.prepare("SELECT id, body FROM jobs").all()) {
        const body = JSON.parse(String(row.body)) as Record<string, unknown>
        if (body.version === 1) continue
        let changed = false
        for (const key of ["iterations", "autonomous", "reviewers", "policy", "publicationIntent", "mergeIntent", "completionAfter"]) {
          if (key in body) { delete body[key]; changed = true }
        }
        if (typeof body.automaticConflicts !== "number") { body.automaticConflicts = 0; changed = true }
        const pending = body.pendingDelivery as Record<string, unknown> | undefined
        if (pending && pending.origin === undefined) {
          const receipts = body.completionReceipts as Array<{ id?: unknown; sha?: unknown }> | undefined
          const receipt = receipts?.find((item) => item.id === pending.receiptID)
          pending.origin = "manual"
          if (typeof receipt?.sha === "string") pending.sha = receipt.sha
          changed = true
        }
        const conflict = body.conflict as Record<string, unknown> | undefined
        if (conflict && conflict.deliveryID === undefined && typeof conflict.completionID === "string") {
          conflict.deliveryID = conflict.completionID
          delete conflict.completionID
          conflict.automatic = false
          conflict.counted = false
          changed = true
        }
        const health = body.health as { code?: unknown } | undefined
        const obsolete = ["feedback_limit", "merge_unconfirmed", "candidate_changed"].includes(String(health?.code)) ||
          (body.phase === "queued" && health?.code === "action_failed")
        if ((body.phase === "publishing" && !body.cancellation) || obsolete) {
          if ("health" in body) { delete body.health; changed = true }
          if ("retry" in body) { delete body.retry; changed = true }
        }
        const migrated = LegacyJobSchema.parse(body)
        if (changed) this.db.prepare("UPDATE jobs SET body=? WHERE id=?").run(JSON.stringify(migrated), String(row.id))
      }
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (6, ?)").run(Date.now())
    })
  }

  private migrateOperations() {
    this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=7").get()) return
      const appliedAt = Date.now()
      for (const row of this.db.prepare("SELECT id, body FROM jobs").all()) {
        const body = JSON.parse(String(row.body)) as Record<string, unknown>
        if (body.version === 1) continue
        let changed = false
        if (typeof body.operationGeneration !== "number" || body.operationGeneration < 1) {
          body.operationGeneration = 1
          changed = true
        }
        if (typeof body.operationStartedAt !== "number") {
          body.operationStartedAt = typeof body.started === "number" ? body.started
            : typeof body.created === "number" ? body.created : appliedAt
          changed = true
        }
        const health = body.health as { code?: unknown } | undefined
        if (typeof body.retryEligibleAt !== "number" && (body.retry ||
            ["execution_failed", "conflict_failed", "workspace_sync", "merge_deferred", "merge_uncertain"].includes(String(health?.code)))) {
          body.retryEligibleAt = appliedAt
          changed = true
        }
        const conflict = body.conflict as Record<string, unknown> | undefined
        if (conflict && conflict.failed === undefined) {
          conflict.failed = health?.code === "conflict_failed"
          changed = true
        }
        if (changed) this.db.prepare("UPDATE jobs SET body=? WHERE id=?").run(JSON.stringify(LegacyJobSchema.parse(body)), String(row.id))
      }
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (7, ?)").run(appliedAt)
    })
  }

  private migrateLifecycle() {
    this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=8").get()) return
      for (const row of this.db.prepare("SELECT id, body FROM jobs").all()) {
        const body = JSON.parse(String(row.body)) as unknown
        if (typeof body === "object" && body !== null && (body as { version?: unknown }).version === 1) {
          JobDocumentSchema.parse(body)
          continue
        }
        const migrated = migrateLegacyJob(body)
        this.db.prepare("UPDATE jobs SET body=? WHERE id=?").run(serialize(migrated), String(row.id))
      }
      this.db.exec(`DROP INDEX IF EXISTS jobs_reservations;
        CREATE INDEX IF NOT EXISTS jobs_executing ON jobs(project)
        WHERE json_extract(body, '$.value.executing') IS NOT NULL`)
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (8, ?)").run(Date.now())
    })
  }

  private migrateOwnership() {
    this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM schema_migrations WHERE version=9").get()) return
      for (const row of this.db.prepare("SELECT id, body FROM jobs").all()) {
        const job = parseJob(String(row.body))
        if (job.ownership) continue
        const legacy = legacyExecutionOwnership(job)
        const requestID = legacyRequestID(job)
        // Legacy rows with no recognizable native identity stay unowned; current config never guesses for them.
        if (!legacy || !requestID) continue
        const context = JobContextSchema.parse({
          ...job.context, ownership: { ...legacy, executionID: executionIDFor(job.id, job.attempt), requestID,
            attempt: job.attempt, at: job.started ?? job.operationStartedAt ?? job.updated },
        })
        const migrated = new StoredJob(job.value, context)
        this.db.prepare("UPDATE jobs SET body=? WHERE id=?").run(serialize(migrated), String(row.id))
      }
      this.db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (9, ?)").run(Date.now())
    })
  }

  private tx<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = run()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  lease(now = Date.now()): boolean {
    const row = this.db.prepare(`INSERT INTO leases VALUES (?, ?, ?, ?)
      ON CONFLICT(project) DO UPDATE SET owner=excluded.owner, expires=excluded.expires, global_limit=excluded.global_limit
      WHERE leases.owner=excluded.owner OR leases.expires<=?`).run(this.project, this.owner, now + leaseMs, this.globalLimit, now)
    return Number(row.changes) === 1
  }

  owns(owner: string = this.owner, now = Date.now()): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM leases WHERE project=? AND owner=? AND expires>?").get(this.project, owner, now))
  }

  ownsLeader(now = Date.now()): boolean { return this.owns(this.owner, now) }

  heartbeatRuntime(harness: string, instance?: string, now = Date.now()) {
    this.db.prepare(`INSERT INTO runtimes(owner, harness, instance, expires, global_limit) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET harness=excluded.harness, instance=excluded.instance,
      expires=excluded.expires, global_limit=excluded.global_limit`)
      .run(this.owner, harness, instance ?? null, now + runtimeMs, this.globalLimit)
  }

  runtimeActive(owner: string, now = Date.now()): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM runtimes WHERE owner=? AND expires>?").get(owner, now))
  }

  hasLeader(now = Date.now()): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM leases WHERE project=? AND expires>?").get(this.project, now))
  }

  close(release = false) {
    if (release) {
      this.db.prepare("DELETE FROM leases WHERE project=? AND owner=?").run(this.project, this.owner)
      this.db.prepare("DELETE FROM runtimes WHERE owner=?").run(this.owner)
      this.db.prepare("DELETE FROM job_claims WHERE owner=?").run(this.owner)
    }
    this.db.close()
  }

  claimJob(jobID: string, expectedRevision: number, options: {
    ttlMs?: number; slot?: boolean; projectLimit?: number; now?: number
  } = {}): JobClaim | undefined {
    const now = options.now ?? Date.now()
    return this.tx(() => {
      if (!this.runtimeActive(this.owner, now) && !this.owns(this.owner, now)) return undefined
      const row = this.db.prepare("SELECT body FROM jobs WHERE project=? AND id=?").get(this.project, jobID)
      if (!row) return undefined
      const job = parseJob(String(row.body))
      if (job.revision !== expectedRevision) return undefined
      const existing = this.db.prepare("SELECT expires FROM job_claims WHERE project=? AND job_id=?").get(this.project, jobID)
      if (existing && Number(existing.expires) > now) return undefined
      if (options.slot && job.phase !== "executing") {
        const capacity = this.rawCapacity(now, jobID)
        if (capacity.used >= capacity.limit ||
            (options.projectLimit !== undefined && capacity.projects >= options.projectLimit)) return undefined
      }
      const token = randomUUID()
      const expires = now + (options.ttlMs ?? claimMs)
      this.db.prepare(`INSERT INTO job_claims(project, job_id, owner, token, expires, slot) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(project, job_id) DO UPDATE SET owner=excluded.owner, token=excluded.token,
        expires=excluded.expires, slot=excluded.slot`).run(this.project, jobID, this.owner, token, expires, options.slot ? 1 : 0)
      return { jobId: jobID, token, expires }
    })
  }

  private validClaim(jobID: string, claim: JobClaim, now: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM job_claims WHERE project=? AND job_id=? AND owner=?
      AND token=? AND expires>?`).get(this.project, jobID, this.owner, claim.token, now))
  }

  renewClaim(claim: JobClaim, ttlMs = claimMs, now = Date.now()): boolean {
    const row = this.db.prepare(`UPDATE job_claims SET expires=? WHERE project=? AND job_id=? AND owner=?
      AND token=? AND expires>?`).run(now + ttlMs, this.project, claim.jobId, this.owner, claim.token, now)
    return Number(row.changes) === 1
  }

  releaseClaim(claim: JobClaim) {
    this.db.prepare("DELETE FROM job_claims WHERE project=? AND job_id=? AND owner=? AND token=?")
      .run(this.project, claim.jobId, this.owner, claim.token)
  }

  claimOwnedBy(jobID: string, owner: string, now = Date.now()): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM job_claims WHERE project=? AND job_id=? AND owner=? AND expires>?")
      .get(this.project, jobID, owner, now))
  }

  jobs(): Job[] {
    return this.db.prepare("SELECT body FROM jobs WHERE project=?").all(this.project)
      .map((row) => parseJob(String(row.body)))
  }

  get(id: string): Job | undefined {
    const row = this.db.prepare("SELECT body FROM jobs WHERE project=? AND id=?").get(this.project, id)
    return row && parseJob(String(row.body))
  }

  seen(issue: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM jobs WHERE issue=?").get(issue))
  }

  insert(job: Job): boolean {
    const body = serialize(job)
    return this.tx(() => {
      if (job.project !== this.project || !this.owns() || this.isTombstoned(job.id)) return false
      const consumed = this.consumedReceipts()
      if (consumedReceiptIDs(job).some((id) => consumed.has(id))) return false
      return Number(this.db.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?) ON CONFLICT(issue) DO NOTHING")
        .run(job.id, this.project, job.issue.key, body).changes) === 1
    })
  }

  save(before: Job, after: Job, limit?: number, claim?: JobClaim): boolean {
    return this.tx(() => {
      const now = Date.now()
      const allowed = claim ? this.validClaim(before.id, claim, now) : this.owns(this.owner, now)
      if (!allowed || before.project !== this.project || after.project !== this.project ||
          before.id !== after.id || before.issue.key !== after.issue.key || after.revision !== before.revision + 1) return false
      if (!before.reserved && after.reserved) {
        const used = this.rawCapacity(now, before.id)
        if (limit === undefined || used.used >= used.limit || used.projects >= limit) return false
      }
      return Number(this.db.prepare(`UPDATE jobs SET body=? WHERE project=? AND id=? AND json_extract(body,'$.context.revision')=?`)
        .run(serialize(after), this.project, before.id, before.revision).changes) === 1
    })
  }

  assertCurrent(job: Job, claim?: JobClaim): void {
    if (!(claim ? this.validClaim(job.id, claim, Date.now()) : this.owns()) || this.get(job.id)?.revision !== job.revision) {
      throw new SupersededClaimError("Taskfeed action no longer owns its job")
    }
  }

  isTombstoned(jobID: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM job_tombstones WHERE project=? AND job_id=?").get(this.project, jobID))
  }

  consumedReceipts(): ReadonlySet<string> {
    return new Set(this.db.prepare("SELECT receipt_id FROM consumed_receipts WHERE project=?").all(this.project)
      .map((row) => String(row.receipt_id)))
  }

  consumeReceipts(receipts: readonly string[], now = Date.now()) {
    this.tx(() => {
      const insert = this.db.prepare("INSERT OR IGNORE INTO consumed_receipts(project, receipt_id, deleted_at) VALUES (?, ?, ?)")
      for (const receipt of receipts) insert.run(this.project, receipt, now)
    })
  }

  issueDeletedAt(issueKey: string): number | undefined {
    const row = this.db.prepare("SELECT max(deleted_at) AS deleted_at FROM job_tombstones WHERE project=? AND issue_key=?")
      .get(this.project, issueKey)
    return row?.deleted_at === null || row?.deleted_at === undefined ? undefined : Number(row.deleted_at)
  }

  deleteJob(input: { jobID: string; expectedRevision?: number; now: number }):
    { ok: true } | { ok: false; code: "not_found" | "conflict" | "refused" | "unavailable"; message: string } {
    return this.tx(() => {
      if (!this.owns()) return { ok: false, code: "unavailable", message: "The canonical Taskfeed scheduler is unavailable" }
      const row = this.db.prepare("SELECT body FROM jobs WHERE project=? AND id=?").get(this.project, input.jobID)
      if (!row) return { ok: false, code: "not_found", message: "Taskfeed job was not found" }
      const job = parseJob(String(row.body))
      if (input.expectedRevision !== undefined && job.revision !== input.expectedRevision) {
        return { ok: false, code: "conflict", message: "The job changed; refresh before deleting it" }
      }
      if (!canDeleteJob(job)) {
        return { ok: false, code: "refused", message: "Only settled jobs with no unresolved execution, publication, delivery or other in-flight operation can be deleted" }
      }
      const active = this.db.prepare(`SELECT count(*) AS count FROM worker_calls
        WHERE project=? AND expires>? AND json_extract(body, '$.job')=?`).get(this.project, input.now, input.jobID)!
      if (Number(active.count) > 0) {
        return { ok: false, code: "refused", message: "A Flowgraph operation for this job is still in flight" }
      }
      const receipts = consumedReceiptIDs(job)
      const tombstone = JSON.stringify({ jobID: job.id, project: this.project, issueKey: job.issue.key,
        revision: job.revision, deletedAt: input.now, consumed: receipts })
      const removed = this.db.prepare("DELETE FROM jobs WHERE project=? AND id=? AND json_extract(body, '$.context.revision')=?")
        .run(this.project, job.id, job.revision)
      if (Number(removed.changes) !== 1) {
        return { ok: false, code: "conflict", message: "The job changed before deletion was applied" }
      }
      this.db.prepare("DELETE FROM worker_calls WHERE project=? AND json_extract(body, '$.job')=?").run(this.project, job.id)
      this.db.prepare("DELETE FROM job_claims WHERE project=? AND job_id=?").run(this.project, job.id)
      this.db.prepare(`INSERT INTO job_tombstones(project, job_id, issue_key, revision, deleted_at, body)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project, job_id) DO UPDATE SET
        issue_key=excluded.issue_key, revision=excluded.revision, deleted_at=excluded.deleted_at, body=excluded.body`)
        .run(this.project, job.id, job.issue.key, job.revision, input.now, tombstone)
      const insertReceipt = this.db.prepare("INSERT OR IGNORE INTO consumed_receipts(project, receipt_id, deleted_at) VALUES (?, ?, ?)")
      for (const receipt of receipts) insertReceipt.run(this.project, receipt, input.now)
      return { ok: true as const }
    })
  }

  private rawCapacity(now = Date.now(), excludeJobID?: string) {
    const row = this.db.prepare(`SELECT count(*) AS used,
      count(*) FILTER (WHERE j.project=?) AS projects,
      count(*) FILTER (WHERE json_extract(j.body, '$.value.executing') IS NOT NULL
        AND json_extract(j.body, '$.context.health.kind')='unknown') AS ambiguous
      FROM jobs j
      WHERE (json_extract(j.body, '$.value.executing') IS NOT NULL OR (
        json_extract(j.body, '$.value.queued') IS NOT NULL AND EXISTS (
          SELECT 1 FROM job_claims c WHERE c.project=j.project AND c.job_id=j.id AND c.slot=1 AND c.expires>?)))
        AND (? IS NULL OR j.id <> ?)`).get(this.project, now, excludeJobID ?? null, excludeJobID ?? null)!
    const active = this.db.prepare(`SELECT min(global_limit) AS minimum FROM (
      SELECT global_limit FROM leases WHERE expires>?
      UNION ALL SELECT global_limit FROM runtimes WHERE expires>?)`).get(now, now)
    const limit = active?.minimum == null ? this.globalLimit : Math.min(this.globalLimit, Number(active.minimum))
    return { limit, used: Number(row.used), projects: Number(row.projects), ambiguous: Number(row.ambiguous) }
  }

  capacity(now = Date.now()) { return this.rawCapacity(now) }

  available(projectLimit: number): number {
    const { projects, used, limit } = this.capacity()
    return Math.max(0, Math.min(projectLimit - projects, limit - used))
  }

  settings() {
    const row = this.db.prepare("SELECT body FROM settings WHERE project=?").get(this.project)
    return Settings.parse(row ? JSON.parse(String(row.body)) : {})
  }

  setSettings(patch: Partial<z.infer<typeof Settings>>) {
    this.tx(() => {
      if (!this.owns()) throw new Error("The canonical Taskfeed scheduler is unavailable")
      this.db.prepare(`INSERT INTO settings VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET body=excluded.body`)
        .run(this.project, JSON.stringify(Settings.parse({ ...this.settings(), ...patch })))
    })
  }

  readRemoteState(host: string): string | undefined {
    const row = this.db.prepare("SELECT body FROM remote_state WHERE host=?").get(host)
    return row?.body === undefined ? undefined : String(row.body)
  }

  remoteState<T>(host: string, update: (value: string | undefined) => { body: string; result: T }): T {
    return this.tx(() => {
      const changed = update(this.readRemoteState(host))
      this.db.prepare("INSERT INTO remote_state VALUES (?, ?) ON CONFLICT(host) DO UPDATE SET body=excluded.body")
        .run(host, changed.body)
      return changed.result
    })
  }

  private observationKey() { return `taskfeed:observation:${this.project}` }

  writeSharedObservation(body: string, now = Date.now()): boolean {
    return this.tx(() => {
      if (!this.owns(undefined, now)) return false
      this.db.prepare("INSERT INTO remote_state VALUES (?, ?) ON CONFLICT(host) DO UPDATE SET body=excluded.body")
        .run(this.observationKey(), body)
      return true
    })
  }

  readSharedObservation(): string | undefined {
    return this.readRemoteState(this.observationKey())
  }

  enqueue(call: WorkerCall) {
    this.tx(() => {
      if (call.project !== this.project || call.owner !== this.owner) throw new Error("The worker request is stale")
      this.db.prepare("DELETE FROM worker_calls WHERE expires<?").run(Date.now() - 60_000)
      this.db.prepare("INSERT INTO worker_calls (id, project, directory, expires, body) VALUES (?, ?, ?, ?, ?)")
        .run(call.id, call.project, call.directory, call.expires, JSON.stringify(WorkerCall.parse(call)))
    })
  }

  claim(directory: string): WorkerCall | undefined {
    return this.tx(() => {
      const row = this.db.prepare(`SELECT body FROM worker_calls WHERE project=? AND directory=?
        AND claimed=0 AND expires>? ORDER BY expires LIMIT 1`).get(this.project, directory, Date.now())
      if (!row) return undefined
      const call = WorkerCall.parse(JSON.parse(String(row.body)))
      this.db.prepare("UPDATE worker_calls SET claimed=1 WHERE id=?").run(call.id)
      return call
    })
  }

  verifyWorker(call: WorkerCall) {
    const now = Date.now()
    const job = call.job ? this.get(call.job) : undefined
    const row = this.db.prepare("SELECT claimed, result FROM worker_calls WHERE id=? AND project=? AND directory=?")
      .get(call.id, this.project, call.directory)
    const live = this.runtimeActive(call.owner, now) || this.owns(call.owner, now)
    if (!row || row.claimed !== 1 || row.result !== null || call.expires <= now || !live ||
        (call.job && (!job?.reserved || job.workspace?.directory !== call.directory || job.revision !== call.revision ||
         ((call.method === "startRun" || call.method === "cancelRun") &&
          (!this.claimOwnedBy(job.id, call.owner, now) || !job.ownership || job.ownership.adapter !== "workflow" ||
            job.ownership.requestID !== job.request?.id || job.ownership.attempt !== job.attempt)) ||
         (call.method === "startRun" && (job.cancellation || !job.request?.dispatched)) ||
         (call.method === "cancelRun" && !job.cancellation)))) {
      throw new Error("The Flowgraph worker claim is stale")
    }
    return job
  }

  answer(call: WorkerCall, result: WorkerResult) {
    this.db.prepare("UPDATE worker_calls SET result=? WHERE id=? AND project=? AND claimed=1 AND result IS NULL")
      .run(JSON.stringify(result), call.id, this.project)
  }

  response(id: string): WorkerResult | undefined {
    const row = this.db.prepare("SELECT result FROM worker_calls WHERE id=? AND project=?").get(id, this.project)
    if (!row?.result) return undefined
    return JSON.parse(String(row.result)) as WorkerResult
  }

  removeCall(id: string) {
    this.db.prepare("DELETE FROM worker_calls WHERE id=? AND project=? AND claimed=0").run(id, this.project)
  }
}
