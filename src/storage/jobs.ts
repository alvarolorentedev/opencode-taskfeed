import type { Schema } from "effect"
import { FileMutex } from "./locks.js"
import {
  ControlRequestSchema,
  JobRemovalSchema,
  JobSchema,
  SettingsSchema,
  type ControlRequest,
  type ControlRequestInput,
  type Job,
  type JobRemoval,
  type Settings,
} from "../core/types.js"
import { storedJob, StoredJobReader } from "./job-record.js"
import { stableHash } from "../util/ids.js"

export interface KVPort {
  get(key: string): Promise<Schema.Json | undefined>
  set(key: string, value: Schema.Json): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: readonly { key: string; value: Schema.Json }[]
    next?: string
  }>
}

export class StateCorruptionError extends Error {
  constructor(readonly key: string, message: string) {
    super(message)
    this.name = "StateCorruptionError"
  }
}

export interface ProjectStoreOptions {
  readonly kv: KVPort
  readonly projectKey: string
  readonly lock?: FileMutex
  readonly now?: () => number
}

export function projectKeyFor(projectID: string, canonicalDirectory: string): string {
  return stableHash(`${projectID}\0${canonicalDirectory}`, 40)
}

export function schedulerGenerationKey(projectKey: string): string {
  return `${projectKey}/scheduler-generation`
}

export class ProjectStore {
  readonly projectKey: string
  private readonly kv: KVPort
  private readonly mutex: FileMutex
  private readonly now: () => number

  constructor(options: ProjectStoreOptions) {
    this.projectKey = options.projectKey
    this.kv = options.kv
    this.mutex = options.lock ?? new FileMutex(`/tmp/opencode-taskfeed-${process.pid}-${options.projectKey}.lock`)
    this.now = options.now ?? Date.now
  }

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    const lock = await this.mutex.acquire()
    if (!lock) throw new Error("Taskfeed state lock is unavailable")
    try {
      return await work()
    } finally {
      await lock.release()
    }
  }

  private async scanPages(prefix: string): Promise<Array<{ key: string; value: Schema.Json }>> {
    const entries: Array<{ key: string; value: Schema.Json }> = []
    let after: string | undefined
    for (;;) {
      const page = await this.kv.scan({ prefix, ...(after === undefined ? {} : { after }), limit: 100 })
      entries.push(...page.entries)
      if (page.next === undefined) return entries
      after = page.next
    }
  }

  private prefix(name: string): string {
    return `${this.projectKey}/${name}/`
  }

  private jobKey(jobID: string): string {
    return `${this.prefix("jobs")}${jobID}`
  }

  private indexKey(taskKey: string): string {
    return `${this.prefix("index")}${stableHash(taskKey, 40)}`
  }

  private settingsKey(): string {
    return `${this.projectKey}/settings`
  }

  private controlKey(id: string): string {
    return `${this.projectKey}/control/${id}`
  }

  private schedulerGenerationKey(): string {
    return schedulerGenerationKey(this.projectKey)
  }

  private removalKey(taskKey: string): string {
    return `${this.prefix("removed")}${stableHash(taskKey, 40)}`
  }

  async setSchedulerGeneration(generation: string): Promise<void> {
    await this.kv.set(this.schedulerGenerationKey(), generation as never)
  }

  async schedulerGeneration(): Promise<string | undefined> {
    const value = await this.kv.get(this.schedulerGenerationKey())
    return typeof value === "string" ? value : undefined
  }

  async clearSchedulerGeneration(generation: string): Promise<void> {
    if ((await this.schedulerGeneration()) !== generation) return
    await this.kv.remove(this.schedulerGenerationKey())
  }

  async get(jobID: string): Promise<Job | undefined> {
    const value = await this.kv.get(this.jobKey(jobID))
    if (value === undefined) return undefined
    const parsed = StoredJobReader.safeParse(value)
    if (!parsed.success) throw new StateCorruptionError(this.jobKey(jobID), "Stored Taskfeed job is invalid")
    return parsed.data
  }

  async list(): Promise<Job[]> {
    const jobs: Job[] = []
    for (const entry of await this.scanPages(this.prefix("jobs"))) {
      const parsed = StoredJobReader.safeParse(entry.value)
      if (!parsed.success) throw new StateCorruptionError(entry.key, "Stored Taskfeed job is invalid")
      jobs.push(parsed.data)
    }
    return jobs.sort((a, b) => a.createdAt - b.createdAt || a.taskKey.localeCompare(b.taskKey))
  }

  /** Existing execution state that needs a location loaded for reconciliation. */
  async hasRecoverableState(): Promise<boolean> {
    const jobs = await this.list()
    if (
      jobs.some(
        (job) =>
          job.capacity !== null ||
          job.executionRef !== null ||
          job.pendingDecision !== null ||
          ["starting", "running", "paused", "awaiting_approval"].includes(job.status),
      )
    ) {
      return true
    }
    return (await this.controls()).some((control) => control.status === "pending")
  }

  async findByTaskKey(taskKey: string): Promise<Job | undefined> {
    const value = await this.kv.get(this.indexKey(taskKey))
    if (typeof value !== "string") return undefined
    return await this.get(value)
  }

  async removals(): Promise<JobRemoval[]> {
    const values: JobRemoval[] = []
    for (const entry of await this.scanPages(this.prefix("removed"))) {
      const parsed = JobRemovalSchema.safeParse(entry.value)
      if (!parsed.success) throw new StateCorruptionError(entry.key, "Stored Taskfeed removal record is invalid")
      values.push(parsed.data)
    }
    return values.sort((a, b) => a.removedAt - b.removedAt || a.taskKey.localeCompare(b.taskKey))
  }

  async removalForJob(jobID: string): Promise<JobRemoval | undefined> {
    return (await this.removals()).find((removal) => removal.jobID === jobID)
  }

  async markRemoved(removal: JobRemoval): Promise<JobRemoval> {
    return await this.withLock(async () => {
      const parsed = JobRemovalSchema.parse(removal)
      await this.kv.set(this.removalKey(parsed.taskKey), parsed as never)
      return parsed
    })
  }

  async clearRemoved(taskKey: string): Promise<void> {
    return await this.withLock(async () => {
      await this.kv.remove(this.removalKey(taskKey))
    })
  }

  async remove(jobID: string): Promise<Job | undefined> {
    return await this.withLock(async () => {
      const job = await this.get(jobID)
      if (!job) return undefined
      await this.kv.remove(this.jobKey(jobID))
      const indexed = await this.findByTaskKey(job.taskKey)
      if (indexed?.jobID === job.jobID) await this.kv.remove(this.indexKey(job.taskKey))
      return job
    })
  }

  async removeIndex(taskKey: string): Promise<void> {
    return await this.withLock(async () => {
      await this.kv.remove(this.indexKey(taskKey))
    })
  }

  async removeIndexKey(key: string): Promise<boolean> {
    if (!key.startsWith(this.prefix("index"))) return false
    return await this.withLock(async () => {
      await this.kv.remove(key)
      return true
    })
  }

  async indexEntries(): Promise<Array<{ key: string; jobID: string }>> {
    const entries: Array<{ key: string; jobID: string }> = []
    for (const entry of await this.scanPages(this.prefix("index"))) {
      if (typeof entry.value === "string") entries.push({ key: entry.key, jobID: entry.value })
    }
    return entries
  }

  async removeControlsForJob(jobID: string): Promise<void> {
    return await this.withLock(async () => {
      for (const control of await this.controls()) {
        if (control.jobID === jobID && !control.remote) await this.kv.remove(this.controlKey(control.id))
      }
    })
  }

  async hasSettings(): Promise<boolean> {
    return (await this.kv.get(this.settingsKey())) !== undefined
  }

  async create(job: Job): Promise<Job> {
    return await this.withLock(async () => {
      const indexed = await this.findByTaskKey(job.taskKey)
      if (indexed) return indexed
      const existing = (await this.list()).find((item) => item.taskKey === job.taskKey)
      if (existing) {
        await this.kv.set(this.indexKey(job.taskKey), existing.jobID as never)
        return existing
      }
      await this.saveUnlocked(job)
      return job
    })
  }

  async mutate(jobID: string, mutation: (job: Job) => Job): Promise<Job> {
    return await this.withLock(async () => {
      const current = await this.get(jobID)
      if (!current) throw new Error(`Taskfeed job ${jobID} not found`)
      const mutated = mutation(current)
      // Callers return the unchanged record to signal a lost race or a no-op.
      if (mutated === current) return current
      const next = JobSchema.parse(mutated)
      await this.saveUnlocked(next)
      return next
    })
  }

  async replace(job: Job): Promise<Job> {
    return await this.withLock(async () => {
      const parsed = JobSchema.parse(job)
      await this.saveUnlocked(parsed)
      return parsed
    })
  }

  private async saveUnlocked(job: Job): Promise<void> {
    await this.kv.set(this.jobKey(job.jobID), storedJob(job) as never)
    await this.kv.set(this.indexKey(job.taskKey), job.jobID as never)
  }

  async settings(): Promise<Settings> {
    const value = await this.kv.get(this.settingsKey())
    if (value === undefined) return { paused: false, updatedAt: 0, updatedBy: "default" }
    const parsed = SettingsSchema.safeParse(value)
    if (!parsed.success) throw new StateCorruptionError(this.settingsKey(), "Stored Taskfeed settings are invalid")
    return parsed.data
  }

  async enqueueControl(request: ControlRequestInput): Promise<ControlRequest> {
    return await this.withLock(async () => {
      const parsed = ControlRequestSchema.parse(request)
      const existing = await this.control(parsed.id)
      if (existing) return existing
      await this.kv.set(this.controlKey(parsed.id), parsed as never)
      return parsed
    })
  }

  async controls(): Promise<ControlRequest[]> {
    const values: ControlRequest[] = []
    for (const entry of await this.scanPages(`${this.projectKey}/control/`)) {
      const parsed = ControlRequestSchema.safeParse(entry.value)
      if (!parsed.success) throw new StateCorruptionError(entry.key, "Stored Taskfeed control request is invalid")
      values.push(parsed.data)
    }
    return values.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  }

  async control(id: string): Promise<ControlRequest | undefined> {
    const value = await this.kv.get(this.controlKey(id))
    return value === undefined ? undefined : ControlRequestSchema.parse(value)
  }

  /** Records the terminal outcome of a control request without deleting it. */
  async completeControl(id: string, status: ControlRequest["status"], message?: string): Promise<ControlRequest | undefined> {
    return await this.withLock(async () => {
      const current = await this.control(id)
      if (!current) return undefined
      const next = ControlRequestSchema.parse({
        ...current,
        status,
        ...(message === undefined ? {} : { message: message.slice(0, 1_000) }),
        updatedAt: this.now(),
      })
      await this.kv.set(this.controlKey(next.id), next as never)
      return next
    })
  }

  async updateControl(id: string, patch: Pick<Partial<ControlRequest>, "startedRevision" | "reported">): Promise<void> {
    await this.withLock(async () => {
      const current = await this.control(id)
      if (current) await this.kv.set(this.controlKey(id), ControlRequestSchema.parse({ ...current, ...patch }) as never)
    })
  }

  async removeControl(id: string): Promise<void> {
    await this.kv.remove(this.controlKey(id))
  }

  /** Drops finished control outcomes older than `before`; pending work is always kept. */
  async pruneControls(before: number): Promise<void> {
    return await this.withLock(async () => {
      for (const control of await this.controls()) {
        if (control.status === "pending" || (control.remote && !control.reported)) continue
        if (control.remote && control.at >= this.now() - 7 * 86_400_000) continue
        if ((control.updatedAt ?? control.at) >= before) continue
        await this.kv.remove(this.controlKey(control.id))
      }
    })
  }

  async updateSettings(mutation: (settings: Settings) => Settings, updatedBy: string): Promise<Settings> {
    return await this.withLock(async () => {
      const current = await this.settings()
      const next = SettingsSchema.parse({
        ...mutation(current),
        updatedAt: this.now(),
        updatedBy,
      })
      await this.kv.set(this.settingsKey(), next as never)
      return next
    })
  }

  async projectKeys(): Promise<string[]> {
    return (await this.scanPages(`${this.projectKey}/`)).map((entry) => entry.key)
  }

  /**
   * Removes every Taskfeed key owned by this project, except the scheduler
   * generation used to fence Flowgraph workers. Capacity slots live outside
   * this prefix and are released separately through fencing.
   */
  async resetProjectState(): Promise<void> {
    return await this.withLock(async () => {
      const generation = this.schedulerGenerationKey()
      for (const key of await this.projectKeys()) {
        if (key === generation) continue
        await this.kv.remove(key)
      }
    })
  }
}
