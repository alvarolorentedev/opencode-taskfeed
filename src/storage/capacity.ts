import { readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { FileMutex, ensurePrivateDirectory, listJsonFiles } from "./locks.js"
import { stableHash } from "../util/ids.js"

export interface CapacitySlot {
  readonly version: 1
  readonly jobID: string
  readonly projectKey: string
  readonly token: string
  readonly generation: number
  readonly state: "active" | "ambiguous"
  readonly acquiredAt: number
  readonly heartbeatAt: number
  readonly pid: number
  readonly hostname: string
}

export interface CapacitySnapshot {
  readonly limit: number
  readonly used: number
  readonly ambiguous: number
  readonly slots: readonly CapacitySlot[]
}

interface SlotFence {
  readonly projectKey: string
  readonly jobID: string
  readonly token: string
  readonly generation?: number
}

async function readSlot(file: string): Promise<CapacitySlot | undefined> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as Partial<CapacitySlot>
    if (
      value.version !== 1 ||
      typeof value.jobID !== "string" ||
      typeof value.projectKey !== "string" ||
      typeof value.token !== "string" ||
      (value.state !== "active" && value.state !== "ambiguous") ||
      typeof value.heartbeatAt !== "number"
    ) {
      return undefined
    }
    return {
      ...(value as CapacitySlot),
      generation: typeof value.generation === "number" ? value.generation : 1,
    }
  } catch {
    return undefined
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temp = `${file}.tmp-${randomUUID()}`
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 })
  await rename(temp, file)
}

function matches(slot: CapacitySlot, fence: SlotFence): boolean {
  return (
    slot.projectKey === fence.projectKey &&
    slot.jobID === fence.jobID &&
    slot.token === fence.token &&
    (fence.generation === undefined || slot.generation === fence.generation)
  )
}

/**
 * Server-boundary execution capacity. Slots are file-backed so independent
 * plugin instances and multiple project leaders share one budget. Every
 * mutation is serialized by the capacity mutex and fenced by token+generation,
 * so a former owner can never overwrite a newer adoption. Ambiguous slots are
 * never timed out into release.
 */
export class CapacityManager {
  private readonly mutex: FileMutex
  readonly slotsDirectory: string

  constructor(
    readonly limit: number,
    root = path.join(globalRootSafe(), "capacity"),
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("global capacity must be a positive integer")
    this.slotsDirectory = path.join(root, "slots")
    this.mutex = new FileMutex(path.join(root, "mutex.lock"), { staleMs: 30_000, waitMs: 10_000 })
  }

  private async ensure(): Promise<void> {
    await ensurePrivateDirectory(this.slotsDirectory)
  }

  private fileFor(projectKey: string, jobID: string): string {
    return path.join(this.slotsDirectory, `${stableHash(`${projectKey}\0${jobID}`, 40)}.json`)
  }

  private async listUnlocked(): Promise<readonly CapacitySlot[]> {
    const files = await listJsonFiles(this.slotsDirectory)
    const slots: CapacitySlot[] = []
    for (const file of files) {
      const slot = await readSlot(file)
      if (slot) slots.push(slot)
    }
    return slots.sort((a, b) => a.acquiredAt - b.acquiredAt)
  }

  async list(): Promise<readonly CapacitySlot[]> {
    await this.ensure()
    return await this.listUnlocked()
  }

  async snapshot(): Promise<CapacitySnapshot> {
    const slots = await this.list()
    return {
      limit: this.limit,
      used: slots.length,
      ambiguous: slots.filter((slot) => slot.state === "ambiguous").length,
      slots,
    }
  }

  async acquire(input: {
    projectKey: string
    jobID: string
    state?: "active" | "ambiguous"
    recover?: boolean
  }): Promise<CapacitySlot | undefined> {
    await this.ensure()
    const lock = await this.mutex.acquire()
    if (!lock) return undefined
    try {
      const slotFile = this.fileFor(input.projectKey, input.jobID)
      const existing = await readSlot(slotFile)
      if (existing) {
        if (input.recover !== true) return undefined
        const adopted: CapacitySlot = {
          ...existing,
          token: randomUUID(),
          generation: existing.generation + 1,
          state: input.state ?? existing.state,
          heartbeatAt: Date.now(),
          pid: process.pid,
          hostname: os.hostname(),
        }
        await writeJsonAtomic(slotFile, adopted)
        return adopted
      }
      const slots = await this.listUnlocked()
      if (slots.length >= this.limit && input.recover !== true) return undefined
      const slot: CapacitySlot = {
        version: 1,
        jobID: input.jobID,
        projectKey: input.projectKey,
        token: randomUUID(),
        generation: 1,
        state: input.state ?? "active",
        acquiredAt: Date.now(),
        heartbeatAt: Date.now(),
        pid: process.pid,
        hostname: os.hostname(),
      }
      await writeJsonAtomic(slotFile, slot)
      return slot
    } finally {
      await lock.release()
    }
  }

  async heartbeat(slot: SlotFence): Promise<boolean> {
    const lock = await this.mutex.acquire()
    if (!lock) return false
    try {
      const slotFile = this.fileFor(slot.projectKey, slot.jobID)
      const current = await readSlot(slotFile)
      if (!current || !matches(current, slot)) return false
      await writeJsonAtomic(slotFile, { ...current, heartbeatAt: Date.now() })
      return true
    } finally {
      await lock.release()
    }
  }

  async markAmbiguous(slot: SlotFence): Promise<CapacitySlot | undefined> {
    const lock = await this.mutex.acquire()
    if (!lock) return undefined
    try {
      const slotFile = this.fileFor(slot.projectKey, slot.jobID)
      const current = await readSlot(slotFile)
      if (!current || !matches(current, slot)) return undefined
      const next: CapacitySlot = { ...current, state: "ambiguous", heartbeatAt: Date.now() }
      await writeJsonAtomic(slotFile, next)
      return next
    } finally {
      await lock.release()
    }
  }

  async release(slot: SlotFence): Promise<boolean> {
    const lock = await this.mutex.acquire()
    if (!lock) return false
    try {
      const file = this.fileFor(slot.projectKey, slot.jobID)
      const current = await readSlot(file)
      if (!current || !matches(current, slot)) return false
      await rm(file, { force: true })
      return true
    } finally {
      await lock.release()
    }
  }

  async releaseJob(projectKey: string, jobID: string): Promise<boolean> {
    const lock = await this.mutex.acquire()
    if (!lock) return false
    try {
      const file = this.fileFor(projectKey, jobID)
      const current = await readSlot(file)
      if (!current) return false
      await rm(file, { force: true })
      return true
    } finally {
      await lock.release()
    }
  }
}

function globalRootSafe(): string {
  // Lazily avoids importing the mutable root helper into test constructors.
  const uid = typeof process.getuid === "function" ? process.getuid() : "user"
  return process.env.XDG_RUNTIME_DIR
    ? path.join(process.env.XDG_RUNTIME_DIR, "opencode-taskfeed")
    : path.join(os.tmpdir(), `opencode-taskfeed-${uid}`)
}
