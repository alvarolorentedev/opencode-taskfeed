import { readFile, mkdir, lstat, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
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
  const info = await lstat(root)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Taskfeed lock root is not a directory: ${root}`)
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`Taskfeed lock root is owned by another user: ${root}`)
  }
}

export interface LockHandle {
  readonly token: string
  readonly path: string
  heartbeat(): Promise<boolean>
  isHeld(): Promise<boolean>
  release(): Promise<boolean>
}

interface LockOwner {
  token: string
  pid: number
  hostname: string
  acquiredAt: number
}

interface LockOptions {
  staleMs?: number
  waitMs?: number
  retryMs?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function readOwner(directory: string): Promise<LockOwner | undefined> {
  try {
    const source = await readFile(path.join(directory, "owner.json"), "utf8")
    const value = JSON.parse(source) as Partial<LockOwner>
    if (typeof value.token !== "string" || typeof value.pid !== "number") return undefined
    return value as LockOwner
  } catch {
    return undefined
  }
}

async function ageMs(file: string): Promise<number | undefined> {
  try {
    const info = await stat(file)
    return Date.now() - info.mtimeMs
  } catch {
    return undefined
  }
}

/**
 * Cross-process mutex implemented with an atomic directory create. A stale
 * lock is renamed before removal so two contenders cannot both delete a live
 * owner's directory.
 */
export class FileMutex {
  constructor(
    readonly path: string,
    private readonly options: LockOptions = {},
  ) {}

  async tryAcquire(): Promise<LockHandle | undefined> {
    const staleMs = this.options.staleMs ?? 30_000
    const token = randomUUID()
    try {
      await mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 })
      await mkdir(this.path, { mode: 0o700 })
      const owner: LockOwner = {
        token,
        pid: process.pid,
        hostname: os.hostname(),
        acquiredAt: Date.now(),
      }
      await writeFile(path.join(this.path, "owner.json"), JSON.stringify(owner), { mode: 0o600 })
      return this.handle(token)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }

    const ownerAge = await ageMs(path.join(this.path, "owner.json"))
    const directoryAge = ownerAge ?? (await ageMs(this.path))
    if (directoryAge === undefined) return undefined
    if (directoryAge < staleMs) return undefined

    const stale = `${this.path}.stale-${randomUUID()}`
    try {
      await rename(this.path, stale)
      await rm(stale, { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    return await this.tryAcquire()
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

  private handle(token: string): LockHandle {
    const directory = this.path
    return {
      token,
      path: directory,
      async isHeld() {
        const owner = await readOwner(directory)
        return owner?.token === token
      },
      async heartbeat() {
        const owner = await readOwner(directory)
        if (owner?.token !== token) return false
        const now = new Date()
        await utimes(path.join(directory, "owner.json"), now, now).catch(() => undefined)
        return true
      },
      async release() {
        const owner = await readOwner(directory)
        if (owner?.token !== token) return false
        await rm(directory, { recursive: true, force: true })
        return true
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

  async acquire(): Promise<boolean> {
    if (this.handle && (await this.handle.isHeld())) return true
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
  const info = await lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Unsafe Taskfeed directory: ${directory}`)
  return directory
}

export async function listJsonFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith(".json")).map((name) => path.join(directory, name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}
