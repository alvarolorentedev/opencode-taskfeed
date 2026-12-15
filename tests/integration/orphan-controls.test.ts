import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createJob, type Artifact, type Intake, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { ORPHAN_RECOVERY_CODE } from "../../src/core/controls.js"
import type { OrphanAssessment } from "../../src/core/ports.js"
import type { Scheduler } from "../../src/core/scheduler.js"
import type { OpenCodePluginContext } from "../../src/executors/native/bridge.js"
import { TaskfeedService } from "../../src/runtime/service.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { MemoryKV, MemoryLogger } from "../helpers/memory.js"

const roots: string[] = []
const services: TaskfeedService[] = []
const previousState = process.env.XDG_STATE_HOME
afterEach(async () => {
  if (previousState === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = previousState
  await Promise.all(services.splice(0).map((service) => service.stop().catch(() => undefined)))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const sha = "a".repeat(40)
const artifact: Artifact = { number: 9, sha, url: "https://example.test/pull/9", branch: "taskfeed/issue-1", base: "main" }

type FakeExecutor = {
  mode: "agent" | "workflow"
  assessOrphan: (input: unknown) => Promise<OrphanAssessment>
}

function fakeExecutor(mode: FakeExecutor["mode"], assessment: OrphanAssessment | (() => Promise<OrphanAssessment>)): FakeExecutor {
  return {
    mode,
    async assessOrphan() { return typeof assessment === "function" ? await assessment() : assessment },
  }
}

interface Internals {
  db: ProjectDatabase
  scheduler?: Scheduler
  nextConfig: number
  config?: unknown
  native: FakeExecutor
  flowgraph: FakeExecutor
  tick(): Promise<void>
}

async function fixture(options: { id?: string; canonical?: string; concurrency?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-controls-"))
  roots.push(root)
  const canonical = options.canonical ?? path.join(root, "repo")
  await mkdir(canonical, { recursive: true })
  const worktree = path.join(root, "worktree")
  await mkdir(worktree, { recursive: true })
  process.env.XDG_STATE_HOME = root
  const ctx = {
    rpc: () => ({}),
    options: { globalConcurrency: options.concurrency ?? 2 },
    location: { directory: canonical, project: { id: options.id ?? "project-id", directory: canonical, canonical } },
    storage: new MemoryKV(),
    worktree: { list: async () => [{ directory: canonical }] },
  } as unknown as OpenCodePluginContext
  const service = await TaskfeedService.create({ ctx, logger: new MemoryLogger() })
  services.push(service)
  const internals = service as unknown as Internals
  internals.db.lease()
  internals.config = { status: "missing", path: path.join(canonical, ".taskfeed.yaml"), canonicalDirectory: canonical }
  internals.nextConfig = Date.now() + 60_000
  internals.scheduler = {
    tick: vi.fn(async () => {}), refresh: vi.fn(), control: vi.fn(() => false), requestEarlyPoll: vi.fn(),
  } as unknown as Scheduler
  const workspace = { directory: worktree, branch: "taskfeed/issue-1", baseBranch: "main",
    baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 }
  const intake = (number = 1, auth = `comment:${number}`): Intake => ({
    issue: { key: `github:1#${number}`, repository: "owner/repo", number, title: "Task", url: `https://example.test/issues/${number}` },
    authorization: { id: auth, actor: "owner", at: 1, command: { actorID: "10", bodyHash: "hash" } }, priority: 1,
  })
  const seed = (options: {
    id?: string; number?: number; selection?: Job["selection"]; publication?: boolean; health?: Job["health"] | null;
    handle?: Job["handle"]; artifact?: Artifact; feedback?: Job["feedback"]; candidate?: string;
    ownership?: Job["ownership"];
  } = {}) => {
    const id = options.id ?? "job-1"
    const base = createJob(intake(options.number ?? 1, `comment:${id}`), {
      id, project: internals.db.project, now: 1,
      selection: options.selection ?? { type: "agent", name: "build" }, publication: options.publication ?? true,
    })
    if (!internals.db.insert(base)) throw new Error("could not insert fixture job")
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: `request-${id}`, prompt: "Implement", dispatched: true },
      handle: options.handle ?? { sessionID: `session-${id}` },
      ...(options.ownership ? { ownership: options.ownership } : {}),
      health: options.health === null ? undefined : options.health ?? { kind: "unknown", code: "unknown", message: "waiting for provider" },
      ...(options.artifact ? { artifact: options.artifact, candidate: options.candidate ?? options.artifact.sha } : {}),
      ...(options.feedback ? { feedback: options.feedback } : {}),
    })
    if (!internals.db.save(base, executing, 5)) throw new Error("could not reserve fixture job")
    return executing
  }
  const seedSettled = (options: { id?: string; number?: number; publication?: boolean } = {}) => {
    const id = options.id ?? "settled"
    const base = createJob(intake(options.number ?? 1, `comment:${id}`), {
      id, project: internals.db.project, now: 1,
      selection: { type: "agent", name: "build" }, publication: options.publication ?? true,
    })
    if (!internals.db.insert(base)) throw new Error("could not insert settled job")
    const review = change(base, 2, { phase: "review", artifact })
    if (!internals.db.save(base, review)) throw new Error("could not seed review")
    const done = change(review, 3, { phase: "done", outcome: "merged", mergeCommit: sha })
    if (!internals.db.save(review, done)) throw new Error("could not seed done job")
    return done
  }
  return { service, internals, workspace, worktree, seed, seedSettled, canonical, root }
}

describe("operator orphan recovery through the local service", () => {
  it("requires confirmation for a missing native session, releases only that reservation, and preserves workspace and retry path", async () => {
    const f = await fixture()
    const other = f.seed({ id: "other", number: 2, health: { kind: "waiting", code: "waiting", message: "running" } })
    const job = f.seed({ id: "orphan", number: 1 })
    f.internals.native = fakeExecutor("agent", {
      kind: "inactive", message: "session not found", evidence: "getSession(session-orphan) not found; checked 0 sessions",
    })
    await writeFile(path.join(f.worktree, "keep.txt"), "preserved")

    const assessment = await f.service.assessOrphan({ jobID: "orphan" })
    expect(assessment).toMatchObject({ jobID: "orphan", revision: job.revision, outcome: "inactive" })
    expect(assessment.warning).toBeUndefined()

    const operation = await f.service.recoverOrphan({
      jobID: "orphan", expectedRevision: assessment.revision, mode: "confirm",
    })
    expect(operation.outcome).toBe("succeeded")
    const recovered = f.internals.db.get("orphan")!
    expect(recovered).toMatchObject({
      phase: "done", outcome: "failed", reserved: false,
      workspace: f.workspace, authorization: job.authorization, attempt: 1,
      operationGeneration: job.operationGeneration + 1,
      health: { kind: "blocked", code: ORPHAN_RECOVERY_CODE },
    })
    expect(recovered.request).toBeUndefined()
    expect(recovered.handle).toBeUndefined()
    expect(recovered.recoveries).toEqual([{
      attempt: 1, requestID: "request-orphan", handle: { sessionID: "session-orphan" },
      mode: "confirmed", evidence: "getSession(session-orphan) not found; checked 0 sessions", at: expect.any(Number),
    }])
    expect(f.internals.db.get("other")).toEqual(other)
    expect(f.internals.db.capacity()).toMatchObject({ used: 1 })
    expect(await readFile(path.join(f.worktree, "keep.txt"), "utf8")).toBe("preserved")
    // Stale scheduler/command state cannot overwrite the retired job or its generation fence.
    const stale = change(job, 2, { health: { kind: "unknown" as const, code: "unknown", message: "stale" } })
    expect(f.internals.db.save(job, stale)).toBe(false)
    const view = (await f.service.snapshot()).jobs.find((item) => item.jobID === "orphan")!
    expect(view).toMatchObject({ canRecoverOrphan: false, canDelete: true })
  })

  it("requires explicit attestation with a bounded reason and duplicate warning for unproven Flowgraph absence", async () => {
    const f = await fixture()
    const job = f.seed({ id: "flow-orphan", number: 1, selection: { type: "workflow", name: "development" },
      handle: { runID: "run-flow-orphan", nativeID: "run-flow-orphan" },
      ownership: { harness: "opencode", adapter: "workflow", executionID: "exec_flow-orphan_1",
        requestID: "request-flow-orphan", attempt: 1, at: 2 } })
    f.internals.flowgraph = fakeExecutor("workflow", {
      kind: "attestation_required", message: "Flowgraph returned 0-run inventory",
      evidence: "0-run inventory; checked 0 associated harness session(s)",
    })
    const assessment = await f.service.assessOrphan({ jobID: job.id })
    expect(assessment.revision).toBe(job.revision)
    expect(assessment.outcome).toBe("attestation_required")
    expect(assessment.warning).toContain("duplicate execution")

    const confirm = await f.service.recoverOrphan({ jobID: job.id, expectedRevision: job.revision, mode: "confirm" })
    expect(confirm.outcome).toBe("refused")
    expect(confirm.message).toContain("attestation")
    expect(f.internals.db.get(job.id)).toEqual(job)

    const missingReason = await f.service.recoverOrphan({ jobID: job.id, expectedRevision: job.revision, mode: "attest" })
    expect(missingReason.outcome).toBe("refused")

    const attested = await f.service.recoverOrphan({
      jobID: job.id, expectedRevision: job.revision, mode: "attest", reason: "operator confirmed the old host stopped",
    })
    expect(attested.outcome).toBe("succeeded")
    const recovered = f.internals.db.get(job.id)!
    expect(recovered.recoveries?.[0]).toMatchObject({
      mode: "attested", reason: "operator confirmed the old host stopped", evidence: "0-run inventory; checked 0 associated harness session(s)",
    })
    expect(recovered.health?.message).toContain("operator confirmed the old host stopped")
    expect(recovered.health?.message).toContain("attestation")
  })

  it("refuses active, unavailable and ineligible recoveries without releasing capacity", async () => {
    const f = await fixture()
    const active = f.seed({ id: "active-orphan", number: 1 })
    f.internals.native = fakeExecutor("agent", { kind: "refused_active", message: "session still active" })
    expect(await f.service.assessOrphan({ jobID: active.id })).toMatchObject({ outcome: "refused_active" })
    expect((await f.service.recoverOrphan({ jobID: active.id, expectedRevision: active.revision, mode: "confirm" })).outcome).toBe("refused")
    expect((await f.service.recoverOrphan({ jobID: active.id, expectedRevision: active.revision, mode: "attest", reason: "trying" })).outcome).toBe("refused")
    expect(f.internals.db.get(active.id)?.reserved).toBe(true)

    f.internals.native = fakeExecutor("agent", { kind: "refused_unavailable", message: "provider API timed out" })
    expect(await f.service.assessOrphan({ jobID: active.id })).toMatchObject({ outcome: "refused_unavailable" })
    expect((await f.service.recoverOrphan({ jobID: active.id, expectedRevision: active.revision, mode: "confirm" })).outcome).toBe("refused")

    const healthy = f.seed({ id: "healthy", number: 2, health: null })
    expect(await f.service.assessOrphan({ jobID: healthy.id })).toMatchObject({ outcome: "ineligible" })
    expect((await f.service.recoverOrphan({ jobID: healthy.id, expectedRevision: healthy.revision, mode: "confirm" })).outcome).toBe("refused")
    expect(f.internals.db.capacity().used).toBe(2)
  })

  it("preserves an existing PR, candidate and authorized rework and refuses a stale revision race with the scheduler", async () => {
    const f = await fixture()
    const feedback = { id: "pr-comment:30", source: "comment" as const, actor: "reviewer", actorID: "20",
      at: 5, bodyHash: "hash", sha, text: "Fix the regression", instructions: "Fix it" }
    const job = f.seed({ id: "rework-orphan", number: 1, artifact, feedback, candidate: sha })
    let release!: (assessment: OrphanAssessment) => void
    let started!: () => void
    const waiting = new Promise<void>((resolve) => { started = resolve })
    const gate = new Promise<OrphanAssessment>((resolve) => { release = resolve })
    f.internals.native = fakeExecutor("agent", async () => {
      started()
      return await gate
    })
    const pending = f.service.recoverOrphan({
      jobID: job.id, expectedRevision: job.revision, mode: "confirm",
    })
    await waiting
    const concurrent = f.internals.db.get(job.id)!
    const updated = change(concurrent, Date.now(), { health: { kind: "unknown", code: "unknown", message: "scheduler re-observed" } })
    expect(f.internals.db.save(concurrent, updated)).toBe(true)
    release({ kind: "inactive", message: "session missing", evidence: "getSession not found" })
    const refused = await pending
    expect(refused.outcome).toBe("refused")
    expect(refused.message).toContain("changed")
    expect(f.internals.db.get(job.id)?.reserved).toBe(true)

    const retried = await f.service.recoverOrphan({
      jobID: job.id, expectedRevision: updated.revision, mode: "confirm",
    })
    expect(retried.outcome).toBe("succeeded")
    const recovered = f.internals.db.get(job.id)!
    expect(recovered).toMatchObject({
      phase: "review", artifact, candidate: sha, feedback, reserved: false,
      workspace: f.workspace, health: { kind: "blocked", code: ORPHAN_RECOVERY_CODE },
    })
    expect(recovered.request).toBeUndefined()
    expect(recovered.handle).toBeUndefined()
    expect(f.internals.db.capacity().used).toBe(0)
  })
})

describe("permanent job deletion through the local service", () => {
  it("deletes only a settled job after destructive confirmation, keeps Archive distinct, and is idempotent under races", async () => {
    const f = await fixture()
    const settled = f.seedSettled({ id: "done-job", number: 1 })
    const active = f.seed({ id: "active-job", number: 2 })
    const archived = f.seedSettled({ id: "archived-job", number: 3 })

    await expect(f.service.deleteJob({ jobID: archived.id, expectedRevision: archived.revision, confirm: false }))
      .rejects.toThrow(/confirmation/u)
    const archive = await f.service.archiveJob(archived.id)
    expect(archive.outcome).toBe("succeeded")
    expect(f.internals.db.get(archived.id)?.archived).toBe(true)
    expect((await f.service.snapshot()).jobs.map((job) => job.jobID)).not.toContain(archived.id)

    expect(await f.service.deleteJob({ jobID: active.id, expectedRevision: active.revision, confirm: true }))
      .toMatchObject({ outcome: "refused" })
    expect(f.internals.db.get(active.id)?.reserved).toBe(true)
    expect(await f.service.deleteJob({ jobID: settled.id, expectedRevision: settled.revision - 1, confirm: true }))
      .toMatchObject({ outcome: "refused" })

    const [first, second] = await Promise.all([
      f.service.deleteJob({ jobID: settled.id, expectedRevision: settled.revision, confirm: true }),
      f.service.deleteJob({ jobID: settled.id, expectedRevision: settled.revision, confirm: true }),
    ])
    expect([first.outcome, second.outcome]).toEqual(["succeeded", "succeeded"])
    expect(f.internals.db.get(settled.id)).toBeUndefined()
    expect(f.internals.db.isTombstoned(settled.id)).toBe(true)
    expect((await f.service.snapshot()).jobs.map((job) => job.jobID)).toEqual(["active-job"])
    expect(f.internals.db.capacity().used).toBe(1)
    expect(await f.service.deleteJob({ jobID: settled.id, expectedRevision: settled.revision, confirm: true }))
      .toMatchObject({ outcome: "succeeded" })
    await expect(f.service.deleteJob({ jobID: "unknown", expectedRevision: 1, confirm: true })).rejects.toThrow(/not found/u)
  })

  it("isolates deletion by project identity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-multiproject-"))
    roots.push(root)
    process.env.XDG_STATE_HOME = root
    const make = async (id: string) => {
      const canonical = path.join(root, id)
      await mkdir(canonical, { recursive: true })
      return await fixture({ id, canonical })
    }
    const a = await make("a")
    const b = await make("b")
    const jobA = a.seedSettled({ id: "same-id", number: 1 })
    const jobB = b.seedSettled({ id: "same-id", number: 1 })
    expect(jobA.id).toBe(jobB.id)
    const deleted = await a.service.deleteJob({ jobID: jobA.id, expectedRevision: jobA.revision, confirm: true })
    expect(deleted.outcome).toBe("succeeded")
    expect(a.internals.db.get("same-id")).toBeUndefined()
    expect(b.internals.db.get("same-id")).toEqual(jobB)
    expect((await b.service.snapshot()).jobs.map((job) => job.jobID)).toEqual(["same-id"])
  })
})
