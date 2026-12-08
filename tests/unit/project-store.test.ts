import { describe, expect, it } from "vitest"
import { ControlRequestSchema } from "../../src/core/types.js"
import { createJob } from "../../src/core/state.js"
import { ProjectStore, StateCorruptionError, type KVPort } from "../../src/storage/jobs.js"
import { MemoryKV } from "../helpers/memory.js"
import type { FileMutex } from "../../src/storage/locks.js"

describe("ProjectStore", () => {
  it("finds execution state that needs restart reconciliation without treating queued work as active", async () => {
    const kv = new MemoryKV()
    const store = new ProjectStore({ kv, projectKey: "project-recovery" })
    expect(await store.hasRecoverableState()).toBe(false)
    await store.enqueueControl({ id: "pending", action: "dispatch", jobID: "job", at: 1, requestedBy: "test" })
    expect(await store.hasRecoverableState()).toBe(true)
    await store.removeControl("pending")
    expect(await store.hasRecoverableState()).toBe(false)
  })

  it("scans project keys across storage pages", async () => {
    const kv = new MemoryKV()
    const store = new ProjectStore({ kv, projectKey: "project-pages" })
    for (let index = 0; index < 205; index++) {
      await kv.set(`project-pages/record/${String(index).padStart(3, "0")}`, index)
    }

    const keys = await store.projectKeys()

    expect(keys).toHaveLength(205)
    expect(keys[0]).toBe("project-pages/record/000")
    expect(keys.at(-1)).toBe("project-pages/record/204")
  })

  it("reports corrupt control state found on a later page", async () => {
    const kv = new MemoryKV()
    const store = new ProjectStore({ kv, projectKey: "project-corruption" })
    for (let index = 0; index < 100; index++) {
      await kv.set(
        `project-corruption/control/${String(index).padStart(3, "0")}`,
        ControlRequestSchema.parse({ id: String(index), action: "dispatch", at: index, requestedBy: "test" }),
      )
    }
    await kv.set("project-corruption/control/100", { id: "malformed" } as never)

    await expect(store.controls()).rejects.toBeInstanceOf(StateCorruptionError)
  })

  it("does not rewrite a job when a mutation returns the unchanged record", async () => {
    let writes = 0
    class CountingKV extends MemoryKV {
      override async set(key: string, value: Parameters<KVPort["set"]>[1]): Promise<void> {
        writes++
        await super.set(key, value)
      }
    }
    const kv = new CountingKV()
    const store = new ProjectStore({ kv, projectKey: "project-noop" })
    const job = createJob({
      projectKey: "project-noop",
      issue: {
        repository: "owner/repo",
        number: 12,
        title: "Fix timeout",
        url: "https://github.com/owner/repo/issues/12",
        body: "",
        labels: ["agent-ready"],
        updatedAt: new Date(1).toISOString(),
        comments: [],
        linkedPullRequests: [],
        bodyHash: "hash",
        enqueuedBy: "alice",
        enqueuedAt: 1,
      },
      execution: { type: "agent", name: "build" },
      idempotencyKey: "github:owner/repo#12",
      statusLabels: { running: "agent-running", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
      now: 1,
      jobID: "job_noop",
    })
    await kv.set(`project-noop/jobs/${job.jobID}`, job as never)
    expect(await store.get(job.jobID)).toEqual(job)
    await store.mutate(job.jobID, (value) => ({ ...value, launch: "admitting", launchAttempt: 1,
      completion: { headSHA: "a".repeat(40), summary: "Saved", evidence: [] } }))
    const wire = await kv.get(`project-noop/jobs/${job.jobID}`)
    expect(wire).toMatchObject({ schemaVersion: 2, launch: { phase: "admitting", attempt: 1 },
      delivery: { candidate: { headSHA: "a".repeat(40) } } })
    expect(await store.get(job.jobID)).toMatchObject({ attempts: 0, launchAttempt: 1, completion: { summary: "Saved" } })
    const before = writes

    const unchanged = await store.mutate(job.jobID, (current) => current)

    expect(unchanged.jobID).toBe(job.jobID)
    expect(writes).toBe(before)
  })

  it("releases a storage lock after a write throws", async () => {
    class ThrowOnceKV extends MemoryKV {
      private shouldThrow = true

      override async set(key: string, value: Parameters<KVPort["set"]>[1]): Promise<void> {
        if (this.shouldThrow) {
          this.shouldThrow = false
          throw new Error("simulated write failure")
        }
        await super.set(key, value)
      }
    }

    let releases = 0
    const lock = {
      acquire: async () => ({ release: async () => void releases++ }),
    } as unknown as FileMutex
    const store = new ProjectStore({ kv: new ThrowOnceKV(), projectKey: "project-lock", lock })

    await expect(
      store.enqueueControl({ id: "control-1", action: "dispatch", jobID: "job-1", at: 1, requestedBy: "test" }),
    ).rejects.toThrow("simulated write failure")
    await store.updateSettings((settings) => ({ ...settings, paused: true }), "test")

    expect(releases).toBe(2)
  })
})
