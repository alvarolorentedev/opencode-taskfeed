import type { Schema } from "effect"
import { FileMutex } from "./locks.js"
import { ControlRequestSchema, JobSchema, SettingsSchema, type ControlRequest, type Job, type Settings } from "../core/types.js"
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
    return `${this.projectKey}/scheduler-generation`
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
    const parsed = JobSchema.safeParse(value)
    if (!parsed.success) throw new StateCorruptionError(this.jobKey(jobID), "Stored Taskfeed job is invalid")
    return parsed.data
  }

  async list(): Promise<Job[]> {
    const jobs: Job[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.kv.scan({ prefix: this.prefix("jobs"), ...(after === undefined ? {} : { after }), limit: 100 })
      for (const entry of page.entries) {
        const parsed = JobSchema.safeParse(entry.value)
        if (!parsed.success) throw new StateCorruptionError(entry.key, "Stored Taskfeed job is invalid")
        jobs.push(parsed.data)
      }
      if (page.next === undefined) break
      after = page.next
    }
    return jobs.sort((a, b) => a.createdAt - b.createdAt || a.taskKey.localeCompare(b.taskKey))
  }

  async findByTaskKey(taskKey: string): Promise<Job | undefined> {
    const value = await this.kv.get(this.indexKey(taskKey))
    if (typeof value !== "string") return undefined
    return await this.get(value)
  }

  async create(job: Job): Promise<Job> {
    const lock = await this.mutex.acquire()
    if (!lock) throw new Error("Taskfeed state lock is unavailable")
    try {
      const existing = await this.findByTaskKey(job.taskKey)
      if (existing) return existing
      await this.saveUnlocked(job)
      return job
    } finally {
      await lock.release()
    }
  }

  async mutate(jobID: string, mutation: (job: Job) => Job): Promise<Job> {
    const lock = await this.mutex.acquire()
    if (!lock) throw new Error("Taskfeed state lock is unavailable")
    try {
      const current = await this.get(jobID)
      if (!current) throw new Error(`Taskfeed job ${jobID} not found`)
      const next = JobSchema.parse(mutation(current))
      await this.saveUnlocked(next)
      return next
    } finally {
      await lock.release()
    }
  }

  async replace(job: Job): Promise<Job> {
    const lock = await this.mutex.acquire()
    if (!lock) throw new Error("Taskfeed state lock is unavailable")
    try {
      const parsed = JobSchema.parse(job)
      await this.saveUnlocked(parsed)
      return parsed
    } finally {
      await lock.release()
    }
  }

  private async saveUnlocked(job: Job): Promise<void> {
    await this.kv.set(this.jobKey(job.jobID), job as never)
    await this.kv.set(this.indexKey(job.taskKey), job.jobID as never)
  }

  async settings(): Promise<Settings> {
    const value = await this.kv.get(this.settingsKey())
    if (value === undefined) return { paused: false, updatedAt: 0, updatedBy: "default" }
    const parsed = SettingsSchema.safeParse(value)
    if (!parsed.success) throw new StateCorruptionError(this.settingsKey(), "Stored Taskfeed settings are invalid")
    return parsed.data
  }

  async enqueueControl(request: ControlRequest): Promise<ControlRequest> {
    const lock = await this.mutex.acquire()
    if (!lock) throw new Error("Taskfeed state lock is unavailable")
    try {
      const parsed = ControlRequestSchema.parse(request)
      await this.kv.set(this.controlKey(parsed.id), parsed as never)
      return parsed
    } finally {
      await lock.release()
    }
  }

  async controls(): Promise<ControlRequest[]> {
    const values: ControlRequest[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.kv.scan({
        prefix: `${this.projectKey}/control/`,
        ...(after === undefined ? {} : { after }),
        limit: 100,
      })
      for (const entry of page.entries) {
        const parsed = ControlRequestSchema.safeParse(entry.value)
        if (!parsed.success) throw new StateCorruptionError(entry.key, "Stored Taskfeed control request is invalid")
        values.push(parsed.data)
      }
      if (page.next === undefined) break
      after = page.next
    }
    return values.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  }

  async removeControl(id: string): Promise<void> {
    await this.kv.remove(this.controlKey(id))
  }

  async updateSettings(mutation: (settings: Settings) => Settings, updatedBy: string): Promise<Settings> {
    const lock = await this.mutex.acquire()
    if (!lock) throw new Error("Taskfeed state lock is unavailable")
    try {
      const current = await this.settings()
      const next = SettingsSchema.parse({
        ...mutation(current),
        updatedAt: this.now(),
        updatedBy,
      })
      await this.kv.set(this.settingsKey(), next as never)
      return next
    } finally {
      await lock.release()
    }
  }
}

export class MemoryKV implements KVPort {
  private readonly values = new Map<string, Schema.Json>()

  async get(key: string): Promise<Schema.Json | undefined> {
    const value = this.values.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }

  async set(key: string, value: Schema.Json): Promise<void> {
    this.values.set(key, structuredClone(value))
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: readonly { key: string; value: Schema.Json }[]
    next?: string
  }> {
    const entries = [...this.values.entries()]
      .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, options.limit ?? 100)
      .map(([key, value]) => ({ key, value: structuredClone(value) }))
    const last = entries.at(-1)?.key
    return { entries, ...(entries.length === (options.limit ?? 100) && last !== undefined ? { next: last } : {}) }
  }
}
