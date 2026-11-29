import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CapacityManager } from "../../src/storage/capacity.js"
import { FileLease, FileMutex } from "../../src/storage/locks.js"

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
    expect(await second.tryAcquire()).toBeDefined()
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

  it("recovers an existing obligation even when the global budget is full", async () => {
    const dir = await temp()
    const capacity = new CapacityManager(1, path.join(dir, "capacity"))
    await capacity.acquire({ projectKey: "a", jobID: "job-a" })
    const recovered = await capacity.acquire({ projectKey: "b", jobID: "job-b", recover: true })
    expect(recovered).toBeDefined()
    expect((await capacity.snapshot()).used).toBe(2)
  })
})
