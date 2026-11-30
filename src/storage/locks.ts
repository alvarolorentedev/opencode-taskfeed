import { open, lstat, mkdir, readFile, readdir, rm, writeFile, type FileHandle } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"

export function globalRoot(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user"
  const runtime = process.env.XDG_RUNTIME_DIR
  return runtime
    ? path.join(runtime, "opencode-taskfeed")
    : path.join(os.tmpdir(), `opencode-taskfeed-${uid}`)
}

async function ensureRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstatSafe(root)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Taskfeed lock root is not a directory: ${root}`)
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`Taskfeed lock root is owned by another user: ${root}`)
  }
}

export interface LockHandle {
  readonly token: string
  readonly generation: number
  readonly path: string
  heartbeat(): Promise<boolean>
  isHeld(): Promise<boolean>
  release(): Promise<boolean>
}

export interface LockOwner {
  token: string
  generation: number
  pid: number
  hostname: string
  acquiredAt: number
}

interface LockOptions {
  staleMs?: number
  waitMs?: number
  retryMs?: number
  breakerStaleMs?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function code(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}

async function lstatSafe(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return undefined
    throw error
  }
}

async function readOwner(directory: string): Promise<LockOwner | undefined> {
  try {
    const source = await readFile(path.join(directory, "owner.json"), "utf8")
    const value = JSON.parse(source) as Partial<LockOwner>
    if (
      typeof value.token !== "string" ||
      typeof value.pid !== "number" ||
      typeof value.acquiredAt !== "number"
    ) {
      return undefined
    }
    return {
      token: value.token,
      generation: typeof value.generation === "number" ? value.generation : 1,
      pid: value.pid,
      hostname: typeof value.hostname === "string" ? value.hostname : "unknown",
      acquiredAt: value.acquiredAt,
    }
  } catch {
    return undefined
  }
}

async function ageMs(file: string): Promise<number | undefined> {
  const info = await lstatSafe(file)
  return info ? Date.now() - info.mtimeMs : undefined
}

export async function readLockOwner(path: string): Promise<LockOwner | undefined> {
  return await readOwner(path)
}

export async function isLockOwnerCurrent(lockPath: string, token: string, staleMs = 30_000): Promise<boolean> {
  const owner = await readOwner(lockPath)
  if (!owner || owner.token !== token) return false
  const age = await ageMs(path.join(lockPath, "owner.json"))
  return age !== undefined && age <= staleMs
}

/**
 * Cross-process mutex implemented with an atomic directory create. Ownership
 * metadata is written before the lock is considered live; a fresh directory is
 * never reclaimed. Heartbeats use an open file descriptor so a former owner
 * can never refresh a replacement owner's lease. Stale takeover and release
 * are serialized by a short-lived breaker directory.
 */
export class FileMutex {
  constructor(
    readonly path: string,
    private readonly options: LockOptions = {},
  ) {}

  private get staleMs(): number {
    return this.options.staleMs ?? 30_000
  }

  private get breakerStaleMs(): number {
    return this.options.breakerStaleMs ?? Math.max(5_000, Math.min(this.staleMs, 10_000))
  }

  private async isStale(): Promise<boolean> {
    const owner = await readOwner(this.path)
    const age = owner ? await ageMs(path.join(this.path, "owner.json")) : await ageMs(this.path)
    return age !== undefined && age > this.staleMs
  }

  private async tryBreaker(): Promise<boolean> {
    const breaker = `${this.path}.breaker`
    try {
      await mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 })
      await mkdir(breaker, { mode: 0o700 })
      return true
    } catch (error) {
      if (code(error) !== "EEXIST") throw error
      const age = await ageMs(breaker)
      if (age !== undefined && age > this.breakerStaleMs) {
        await rm(breaker, { recursive: true, force: true }).catch(() => undefined)
        try {
          await mkdir(breaker, { mode: 0o700 })
          return true
        } catch (retry) {
          if (code(retry) === "EEXIST") return false
          throw retry
        }
      }
      return false
    }
  }

  private async withBreaker<T>(work: () => Promise<T>): Promise<T | undefined> {
    const deadline = Date.now() + Math.min(1_000, Math.max(100, this.options.waitMs ?? 1_000))
    for (;;) {
      if (await this.tryBreaker()) {
        const breaker = `${this.path}.breaker`
        const marker = path.join(breaker, `owner-${randomUUID()}`)
        await writeFile(marker, "held", { mode: 0o600 }).catch(() => undefined)
        try {
          return await work()
        } finally {
          // A stale former holder must never delete a replacement breaker.
          const owned = await readFile(marker, "utf8").then((value) => value === "held").catch(() => false)
          if (owned) await rm(breaker, { recursive: true, force: true }).catch(() => undefined)
        }
      }
      if (Date.now() >= deadline) return undefined
      await sleep(10)
    }
  }

  private async install(generation: number): Promise<LockHandle | undefined> {
    const token = randomUUID()
    const owner: LockOwner = {
      token,
      generation,
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: Date.now(),
    }
    try {
      await mkdir(this.path, { mode: 0o700 })
    } catch (error) {
      if (code(error) === "EEXIST") return undefined
      throw error
    }
    try {
      await writeFile(path.join(this.path, "owner.json"), JSON.stringify(owner), { mode: 0o600 })
    } catch (error) {
      await rm(this.path, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    return await this.handle(token, generation)
  }

  async tryAcquire(): Promise<LockHandle | undefined> {
    await mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 })
    const generation = Math.max(Date.now(), 1)
    const fresh = await this.install(generation)
    if (fresh) return fresh
    if (!(await this.isStale())) return undefined
    return (
      (await this.withBreaker(async () => {
        if (!(await this.isStale())) return undefined
        const previous = await readOwner(this.path)
        const nextGeneration = Math.max(Date.now(), (previous?.generation ?? 0) + 1)
        await rm(this.path, { recursive: true, force: true })
        return await this.install(nextGeneration)
      })) ?? undefined
    )
  }

  async acquire(): Promise<LockHandle | undefined> {
    const timeout = this.options.waitMs ?? 5_000
    const retry = this.options.retryMs ?? 25
    const deadline = Date.now() + timeout
    for (;;) {
      const handle = await this.tryAcquire()
      if (handle) return handle
      if (Date.now() >= deadline) return undefined
      await sleep(retry)
    }
  }

  private async handle(token: string, generation: number): Promise<LockHandle> {
    const mutex = this
    const directory = this.path
    const ownerFile = path.join(directory, "owner.json")
    let descriptor: FileHandle | undefined = await open(ownerFile, "r").catch(() => undefined)
    const close = async () => {
      const current = descriptor
      descriptor = undefined
      await current?.close().catch(() => undefined)
    }
    return {
      token,
      generation,
      path: directory,
      async isHeld() {
        const owner = await readOwner(directory)
        return owner?.token === token && owner.generation === generation
      },
      async heartbeat() {
        const owner = await readOwner(directory)
        if (owner?.token !== token || owner.generation !== generation) {
          await close()
          return false
        }
        if (!descriptor) return false
        try {
          const now = new Date()
          await descriptor.utimes(now, now)
          return (await readOwner(directory))?.token === token
        } catch {
          await close()
          return false
        }
      },
      async release() {
        try {
          const released = await mutex.withBreaker(async () => {
            const owner = await readOwner(directory)
            if (owner?.token !== token || owner.generation !== generation) return false
            await rm(directory, { recursive: true, force: true })
            return true
          })
          return released ?? false
        } finally {
          await close()
        }
      },
    }
  }
}

export class FileLease {
  private handle?: LockHandle
  private readonly mutex: FileMutex

  constructor(
    readonly path: string,
    private readonly staleMs = 30_000,
  ) {
    this.mutex = new FileMutex(path, { staleMs, waitMs: 0 })
  }

  get token(): string | undefined {
    return this.handle?.token
  }

  get generation(): number | undefined {
    return this.handle?.generation
  }

  async acquire(): Promise<boolean> {
    if (this.handle) {
      if (await this.handle.isHeld()) return true
      await this.handle.release().catch(() => undefined)
      this.handle = undefined
    }
    const handle = await this.mutex.tryAcquire()
    this.handle = handle
    return handle !== undefined
  }

  async isLeader(): Promise<boolean> {
    if (!this.handle) return false
    return await this.handle.isHeld()
  }

  async heartbeat(): Promise<boolean> {
    if (!this.handle) return false
    const held = await this.handle.heartbeat()
    if (!held) this.handle = undefined
    return held
  }

  async release(): Promise<void> {
    const handle = this.handle
    this.handle = undefined
    await handle?.release()
  }
}

export async function taskfeedRoot(): Promise<string> {
  const root = globalRoot()
  await ensureRoot(root)
  return root
}

export async function projectLockPath(projectKey: string, name: string): Promise<string> {
  const root = await taskfeedRoot()
  return path.join(root, name, `${projectKey.slice(0, 40)}.lock`)
}

export async function ensurePrivateDirectory(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstatSafe(directory)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Unsafe Taskfeed directory: ${directory}`)
  }
  return directory
}

export async function listJsonFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith(".json")).map((name) => path.join(directory, name))
  } catch (error) {
    if (code(error) === "ENOENT") return []
    throw error
  }
}
