import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { CapacityManager } from "../../src/storage/capacity.js"
import { FileLease, FileMutex } from "../../src/storage/locks.js"

const exec = promisify(execFile)

const dirs: string[] = []
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "taskfeed-test-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("locks and global capacity", () => {
  it("permits one lock owner and releases explicitly", async () => {
    const dir = await temp()
    const first = new FileMutex(path.join(dir, "lock"), { staleMs: 60_000 })
    const second = new FileMutex(path.join(dir, "lock"), { staleMs: 60_000 })
    const held = await first.tryAcquire()
    expect(held).toBeDefined()
    expect(await second.tryAcquire()).toBeUndefined()
    expect(await held!.isHeld()).toBe(true)
    await held!.release()
    const replacement = await second.tryAcquire()
    expect(replacement).toBeDefined()
    await replacement!.release()
  })

  it("elects one lease and lets a stale owner observe loss", async () => {
    const dir = await temp()
    const first = new FileLease(path.join(dir, "leader"), 60_000)
    const second = new FileLease(path.join(dir, "leader"), 60_000)
    expect(await first.acquire()).toBe(true)
    expect(await second.acquire()).toBe(false)
    expect(await first.isLeader()).toBe(true)
    await first.release()
    expect(await second.acquire()).toBe(true)
    expect(await first.isLeader()).toBe(false)
    await second.release()
  })

  it("shares capacity across projects and never releases ambiguous work by timeout", async () => {
    const dir = await temp()
    const capacity = new CapacityManager(1, path.join(dir, "capacity"))
    const first = await capacity.acquire({ projectKey: "a", jobID: "job-a" })
    expect(first).toBeDefined()
    expect(await capacity.acquire({ projectKey: "b", jobID: "job-b" })).toBeUndefined()
    const ambiguous = await capacity.markAmbiguous(first!)
    expect(ambiguous?.state).toBe("ambiguous")
    expect((await capacity.snapshot()).ambiguous).toBe(1)
    expect(await capacity.release(first!)).toBe(true)
    expect(await capacity.acquire({ projectKey: "b", jobID: "job-b" })).toBeDefined()
  })

  it("reads an alpha.1 capacity slot that has no generation field", async () => {
    const dir = await temp()
    const capacity = new CapacityManager(1, path.join(dir, "capacity"))
    const slot = await capacity.acquire({ projectKey: "a", jobID: "job-a" })
    const file = path.join(capacity.slotsDirectory, (await readdir(capacity.slotsDirectory))[0]!)
    const legacy = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    delete legacy.generation
    await writeFile(file, JSON.stringify(legacy))
    expect(await capacity.heartbeat(slot!)).toBe(true)
    expect(await capacity.release(slot!)).toBe(true)
  })

  it("recovers an existing obligation even when the global budget is full", async () => {
    const dir = await temp()
    const capacity = new CapacityManager(1, path.join(dir, "capacity"))
    await capacity.acquire({ projectKey: "a", jobID: "job-a" })
    const recovered = await capacity.acquire({ projectKey: "b", jobID: "job-b", recover: true })
    expect(recovered).toBeDefined()
    expect((await capacity.snapshot()).used).toBe(2)
  })

  it("fences an adopted slot so the former owner cannot heartbeat or release it", async () => {
    const dir = await temp()
    const capacity = new CapacityManager(1, path.join(dir, "capacity"))
    const original = await capacity.acquire({ projectKey: "a", jobID: "job-a" })
    const adopted = await capacity.acquire({ projectKey: "a", jobID: "job-a", recover: true, state: "active" })
    expect(adopted?.token).not.toBe(original?.token)
    expect(adopted?.generation).toBe((original?.generation ?? 0) + 1)
    expect(await capacity.heartbeat(original!)).toBe(false)
    expect(await capacity.release(original!)).toBe(false)
    expect(await capacity.heartbeat(adopted!)).toBe(true)
    expect(await capacity.release(adopted!)).toBe(true)
  })

  it("serializes adoption racing with an old-owner heartbeat", async () => {
    const dir = await temp()
    const capacity = new CapacityManager(1, path.join(dir, "capacity"))
    const original = await capacity.acquire({ projectKey: "a", jobID: "job-a" })
    const [adopted, oldHeartbeat] = await Promise.all([
      capacity.acquire({ projectKey: "a", jobID: "job-a", recover: true }),
      capacity.heartbeat(original!),
    ])
    expect(adopted?.generation).toBe(2)
    const final = (await capacity.snapshot()).slots[0]!
    expect(final.token).toBe(adopted?.token)
    expect(final.generation).toBe(2)
    if (oldHeartbeat) {
      expect(await capacity.heartbeat(original!)).toBe(false)
    }
    expect(await capacity.release(original!)).toBe(false)
    expect(await capacity.release(adopted!)).toBe(true)
  })

  it("does not adopt an existing slot without explicit recovery", async () => {
    const dir = await temp()
    const capacity = new CapacityManager(1, path.join(dir, "capacity"))
    const first = await capacity.acquire({ projectKey: "a", jobID: "job-a" })
    expect(await capacity.acquire({ projectKey: "a", jobID: "job-a" })).toBeUndefined()
    expect((await capacity.snapshot()).slots[0]?.token).toBe(first?.token)
    await capacity.release(first!)
  })

  it("lets only one process acquire a fresh lock", async () => {
    const dir = await temp()
    const lock = path.join(dir, "process.lock")
    const start = path.join(dir, "start")
    await writeFile(start, "")
    const fixture = path.resolve(import.meta.dirname, "../fixtures/lock-child.ts")
    const results = await Promise.all(
      Array.from({ length: 6 }, () => exec("bun", ["run", fixture, lock, start])),
    )
    const tokens = results.map((result) => (JSON.parse(result.stdout) as { token: string | null }).token)
    expect(tokens.filter((token) => token !== null)).toHaveLength(1)
  }, 30_000)

  it("does not let a former owner touch a replacement after stale takeover", async () => {
    const dir = await temp()
    const lock = path.join(dir, "lease")
    const first = new FileMutex(lock, { staleMs: 50 })
    const old = await first.tryAcquire()
    const stale = new Date(Date.now() - 2_000)
    await utimes(path.join(lock, "owner.json"), stale, stale)
    const second = new FileMutex(lock, { staleMs: 50 })
    const replacement = await second.tryAcquire()
    expect(replacement).toBeDefined()
    expect(replacement?.token).not.toBe(old?.token)
    expect(await old!.isHeld()).toBe(false)
    expect(await old!.heartbeat()).toBe(false)
    expect(await old!.release()).toBe(false)
    expect(await replacement!.heartbeat()).toBe(true)
    expect(await replacement!.isHeld()).toBe(true)
    const owner = await stat(path.join(lock, "owner.json"))
    expect(owner.isFile()).toBe(true)
    await replacement!.release()
  })

  it("serializes stale takeover between two contenders", async () => {
    const dir = await temp()
    const lock = path.join(dir, "lease")
    const first = new FileMutex(lock, { staleMs: 1_000 })
    const staleHandle = await first.tryAcquire()
    const stale = new Date(Date.now() - 5_000)
    await utimes(path.join(lock, "owner.json"), stale, stale)
    const contenders = [new FileMutex(lock, { staleMs: 1_000 }), new FileMutex(lock, { staleMs: 1_000 })]
    const handles = await Promise.all(contenders.map((contender) => contender.tryAcquire()))
    expect(handles.filter(Boolean)).toHaveLength(1)
    await Promise.all(handles.filter(Boolean).map((handle) => handle!.release()))
    await staleHandle?.release()
  })

  it("recovers a stale guard and keeps concurrent takeovers fenced", async () => {
    const dir = await temp()
    const lock = path.join(dir, "lease")
    const first = new FileMutex(lock, { staleMs: 1_000 })
    const staleHandle = await first.tryAcquire()
    const stale = new Date(Date.now() - 5_000)
    await utimes(path.join(lock, "owner.json"), stale, stale)
    await mkdir(`${lock}.guard.lock`, { mode: 0o700 })
    const staleGuard = new Date(Date.now() - 20_000)
    await utimes(`${lock}.guard.lock`, staleGuard, staleGuard)
    const contenders = Array.from({ length: 6 }, () => new FileMutex(lock, { staleMs: 1_000 }))
    const [handles] = await Promise.all([
      Promise.all(contenders.map((contender) => contender.tryAcquire())),
      staleHandle!.release(),
    ])
    const winners = handles.filter((handle) => handle !== undefined)
    expect(winners).toHaveLength(1)
    expect(await winners[0]!.isHeld()).toBe(true)
    expect(await winners[0]!.heartbeat()).toBe(true)
    await winners[0]!.release()
  })

  it("keeps a lease leader from reclaiming after a fresh replacement", async () => {
    const dir = await temp()
    const first = new FileLease(path.join(dir, "leader"), 50)
    const second = new FileLease(path.join(dir, "leader"), 50)
    expect(await first.acquire()).toBe(true)
    const stale = new Date(Date.now() - 2_000)
    await utimes(path.join(dir, "leader", "owner.json"), stale, stale)
    expect(await second.acquire()).toBe(true)
    expect(await first.isLeader()).toBe(false)
    expect(await first.heartbeat()).toBe(false)
    await first.release()
    expect(await second.isLeader()).toBe(true)
    await second.release()
  })
})
