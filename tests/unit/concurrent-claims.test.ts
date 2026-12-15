import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterEach, describe, expect, it } from "vitest"
import { createJob, type Intake, type Job } from "../../src/core/job.js"
import { SupersededClaimError } from "../../src/core/ports.js"
import { Scheduler, type SchedulePolicy } from "../../src/core/scheduler.js"
import { fixtureChange as change } from "../helpers/job.js"
import { FlowgraphExecutor } from "../../src/executors/flowgraph/executor.js"
import { NativeExecutor } from "../../src/executors/native/executor.js"
import type { NativeBridge } from "../../src/executors/native/bridge.js"
import { ProjectDatabase, WorkerCall } from "../../src/storage/database.js"
import { MemoryLogger } from "../helpers/memory.js"

const roots: string[] = []
const open: Array<() => void> = []
afterEach(() => {
  for (const close of open.splice(0).reverse()) close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function intake(number = 1): Intake {
  return {
    issue: { key: `fixture:issue#${number}`, repository: "fixture/repo", number, title: "Claim",
      url: `https://example.test/issues/${number}` },
    authorization: { id: `evt-${number}`, actor: "maintainer", at: 1 }, priority: 1,
  }
}

function queued(project: string, id: string, number = 1, selection: Job["selection"] = { type: "agent", name: "build" }) {
  return createJob(intake(number), { id, project, now: 1, selection, publication: false })
}

describe("per-job claims and shared runtime coordination", () => {
  it("rejects expired renewal and stale saves while allowing an atomic takeover claim", async () => {
    const db = new ProjectDatabase("p", 2, ":memory:")
    open.push(() => db.close(true))
    expect(db.lease()).toBe(true)
    const base = queued("p", "job")
    expect(db.insert(base)).toBe(true)
    const claim1 = db.claimJob("job", base.revision, { ttlMs: 30 })
    expect(claim1).toBeDefined()
    expect(db.claimJob("job", base.revision, { ttlMs: 30 })).toBeUndefined()
    await sleep(60)
    expect(db.renewClaim(claim1!, 30)).toBe(false)
    const next = change(base, 2, { health: { kind: "waiting", code: "claimed", message: "winner" } })
    expect(db.save(base, next, undefined, claim1)).toBe(false)
    expect(() => db.assertCurrent(base, claim1)).toThrow(SupersededClaimError)
    const claim2 = db.claimJob("job", base.revision, { ttlMs: 1000 })
    expect(claim2).toBeDefined()
    expect(claim2!.token).not.toBe(claim1!.token)
    expect(db.save(base, next, undefined, claim2)).toBe(true)
    db.releaseClaim(claim1!)
    expect(db.renewClaim(claim2!, 1000)).toBe(true)
    expect(db.get("job")?.revision).toBe(next.revision)
  })

  it("atomically reserves capacity slots on queued claims across projects and global limits", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-claims-"))
    roots.push(root)
    const filename = path.join(root, "v4.sqlite")
    const first = new ProjectDatabase("p1", 1, filename)
    const second = new ProjectDatabase("p2", 1, filename)
    open.push(() => first.close(true), () => second.close(true))
    expect(first.lease()).toBe(true)
    expect(second.lease()).toBe(true)
    const a = queued("p1", "a", 1)
    const b = queued("p2", "b", 2)
    expect(first.insert(a)).toBe(true)
    // Seed p2 as its own leader connection.
    expect(second.insert(b)).toBe(true)
    const claimA = first.claimJob("a", a.revision, { ttlMs: 1000, slot: true, projectLimit: 1 })
    expect(claimA).toBeDefined()
    expect(second.capacity().used).toBe(1)
    expect(second.claimJob("b", b.revision, { ttlMs: 1000, slot: true, projectLimit: 1 })).toBeUndefined()
    expect(second.get("b")).toMatchObject({ phase: "queued", revision: b.revision, reserved: false })
    first.releaseClaim(claimA!)
    expect(second.claimJob("b", b.revision, { ttlMs: 1000, slot: true, projectLimit: 1 })).toBeDefined()
  })

  it("fences shared observation writes to the source leader and reads it from another connection", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-observation-"))
    roots.push(root)
    const filename = path.join(root, "v4.sqlite")
    const leader = new ProjectDatabase("p", 1, filename)
    const worker = new ProjectDatabase("p", 1, filename)
    open.push(() => leader.close(true), () => worker.close(true))
    expect(worker.writeSharedObservation('{"issues":[],"pulls":[],"waiting":[]}')).toBe(false)
    expect(leader.lease()).toBe(true)
    expect(leader.writeSharedObservation('{"issues":[["k","open"]],"pulls":[],"waiting":[]}')).toBe(true)
    expect(worker.readSharedObservation()).toBe('{"issues":[["k","open"]],"pulls":[],"waiting":[]}')
  })

  it("authorizes Flowgraph read calls from a live non-leader runtime and mutations only with a current job claim", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-worker-call-"))
    roots.push(root)
    const filename = path.join(root, "v4.sqlite")
    const directory = path.join(root, "worktree")
    const worker = new ProjectDatabase("p", 1, filename)
    const leader = new ProjectDatabase("p", 1, filename)
    open.push(() => worker.close(true), () => leader.close(true))
    expect(leader.lease()).toBe(true)
    const read = WorkerCall.parse({
      id: "00000000-0000-4000-8000-000000000011", project: "p", owner: worker.owner,
      directory, expires: Date.now() + 10_000, method: "listWorkflows", input: {},
    })
    worker.enqueue(read)
    worker.claim(directory)
    expect(() => worker.verifyWorker(read)).toThrow(/stale/u)
    worker.heartbeatRuntime("opencode", "worker")
    expect(worker.verifyWorker(read)).toBeUndefined()

    const job = queued("p", "job")
    expect(leader.insert(job)).toBe(true)
    const executing = change(job, 2, {
      phase: "executing", attempt: 1, started: 2,
      workspace: { directory, branch: "taskfeed/issue-1", baseSHA: "a".repeat(40), strategy: "git", createdAt: 1 },
      request: { id: "tf:job:1:run", prompt: "Implement", dispatched: true },
      ownership: { harness: "opencode", adapter: "workflow", executionID: "exec_job_1", requestID: "tf:job:1:run", attempt: 1, at: 2 },
    })
    expect(leader.save(job, executing, 1)).toBe(true)
    const mutation = WorkerCall.parse({
      id: "00000000-0000-4000-8000-000000000012", project: "p", owner: worker.owner, directory,
      expires: Date.now() + 10_000, method: "startRun", input: {}, job: "job", revision: executing.revision,
    })
    worker.enqueue(mutation)
    worker.claim(directory)
    expect(() => worker.verifyWorker(mutation)).toThrow(/stale/u)
    const claim = worker.claimJob("job", executing.revision, { ttlMs: 1000, slot: false })
    expect(claim).toBeDefined()
    expect(leader.claimOwnedBy("job", worker.owner)).toBe(true)
    expect(worker.verifyWorker(mutation)?.id).toBe("job")
    worker.releaseClaim(claim!)
    expect(() => worker.verifyWorker(mutation)).toThrow(/stale/u)
  })

  it("skips an incompatible host before claim or workspace preparation and runs when a compatible host claims", async () => {
    const db = new ProjectDatabase("p", 2, ":memory:")
    open.push(() => db.close(true))
    expect(db.lease()).toBe(true)
    const job = queued("p", "job", 1, { type: "agent", name: "missing" })
    expect(db.insert(job)).toBe(true)
    let now = 10
    let prepares = 0
    let admits = 0
    const policy: SchedulePolicy = {
      enabled: true, concurrency: 1, publication: false, deliveryMode: "manual",
      selection: { type: "agent", name: "missing" }, conflictAgent: "build", attempts: 2, pollMs: 1,
    }
    const make = (available: boolean) => new Scheduler({
      store: db, project: "p", id: () => "unused", clock: () => now, policy: () => policy,
      report: (error) => error instanceof Error ? error.message : String(error),
      ownership: () => ({ harness: "opencode", instance: available ? "compatible" : "incompatible" }),
      source: {
        observe: async () => ({ ready: [], issues: new Map([[job.issue.key, "open"]]), pulls: new Map(), waiting: new Map(), controls: [] }),
        authorize: async (candidate) => candidate, authorizeStart: async () => true, requirements: async () => "Implement",
      },
      workspace: {
        prepare: async () => { prepares++; return { directory: "/simulated/worktree/job", branch: "taskfeed/issue-1",
          baseBranch: "main", baseSHA: "b".repeat(40), strategy: "simulated", createdAt: 1 } },
        candidate: async () => ({ sha: "a".repeat(40), unchanged: false, dirty: false }),
      },
      execution: () => ({
        requestID: (current, attempt = current.attempt) => `request-${attempt}`,
        preflight: async () => available ? { ok: true as const } : { ok: false as const, message: "missing agent" },
        admit: async (_current, verify, save) => { await verify(); admits++; const handle = { sessionID: "ses_1" }; save(handle); return handle },
        observe: async () => ({ kind: "active" as const }), cancel: async () => {},
      }),
      delivery: {
        publish: async () => { throw new Error("unused") }, feedback: async () => undefined,
        authorizeFeedback: async () => true, completion: async () => undefined,
        authorizeCompletion: async () => false, merge: async () => ({ kind: "rejected" as const, message: "unused" }),
        openReviewWindow: async () => 1, notifyReview: async () => 1, findReviewNotice: async () => undefined,
      } as never,
    })
    const incompatible = make(false)
    now += 10_000
    await incompatible.tick()
    expect(db.get("job")).toMatchObject({ phase: "queued", revision: job.revision })
    expect(db.get("job")?.health).toBeUndefined()
    expect(db.get("job")?.workspace).toBeUndefined()
    expect(prepares).toBe(0)
    expect(admits).toBe(0)
    expect(db.capacity().used).toBe(0)
    expect(db.claimOwnedBy("job", db.owner)).toBe(false)

    const compatible = make(true)
    now += 10_000
    await compatible.tick()
    expect(db.get("job")).toMatchObject({ phase: "executing", reserved: true })
    expect(prepares).toBe(1)
    expect(admits).toBe(1)
    expect(db.capacity().used).toBe(1)
  })

  it("cancels a reserved but undispatched execution without requiring host capability preflight", async () => {
    const db = new ProjectDatabase("p", 1, ":memory:")
    open.push(() => db.close(true))
    expect(db.lease()).toBe(true)
    const base = queued("p", "job")
    expect(db.insert(base)).toBe(true)
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2,
      workspace: { directory: "/simulated/worktree/job", branch: "taskfeed/issue-1",
        baseSHA: "b".repeat(40), strategy: "simulated", createdAt: 1 },
      request: { id: "request-1", prompt: "Implement", dispatched: false },
      ownership: { harness: "opencode", adapter: "agent", executionID: "exec_job_1",
        requestID: "request-1", attempt: 1, at: 2 },
      health: { kind: "waiting", code: "running", message: "running" },
    })
    expect(db.save(base, executing, 1)).toBe(true)
    const cancelled = change(executing, 3, { cancellation: true })
    expect(db.save(executing, cancelled)).toBe(true)
    let preflights = 0
    let admits = 0
    let observes = 0
    let cancels = 0
    const policy: SchedulePolicy = {
      enabled: true, concurrency: 1, publication: false, deliveryMode: "manual",
      selection: { type: "agent", name: "build" }, conflictAgent: "build", attempts: 2, pollMs: 1,
    }
    const scheduler = new Scheduler({
      store: db, project: "p", id: () => "unused", clock: () => 10, policy: () => policy,
      report: (error) => error instanceof Error ? error.message : String(error),
      ownership: () => ({ harness: "opencode" }),
      source: {
        observe: async () => ({ ready: [], issues: new Map(), pulls: new Map(), waiting: new Map(), controls: [] }),
        authorize: async (candidate) => candidate, authorizeStart: async () => true, requirements: async () => "Implement",
      },
      workspace: {
        prepare: async () => { throw new Error("must not prepare") },
        candidate: async () => { throw new Error("must not inspect candidate") },
      },
      execution: () => ({
        requestID: (current, attempt = current.attempt) => `request-${attempt}`,
        preflight: async () => { preflights++; return { ok: false as const, message: "agent unavailable" } },
        admit: async () => { admits++; throw new Error("must not admit") },
        observe: async () => { observes++; return { kind: "unknown" as const } },
        cancel: async () => { cancels++ },
      }),
      delivery: {
        publish: async () => { throw new Error("unused") }, feedback: async () => undefined,
        authorizeFeedback: async () => true, completion: async () => undefined,
        authorizeCompletion: async () => false, merge: async () => ({ kind: "rejected" as const, message: "unused" }),
        openReviewWindow: async () => 1, notifyReview: async () => 1, findReviewNotice: async () => undefined,
      } as never,
    })
    await scheduler.tick()
    expect(preflights).toBe(0)
    expect(admits).toBe(0)
    expect(observes).toBe(0)
    expect(cancels).toBe(0)
    expect(db.get("job")).toMatchObject({ phase: "done", outcome: "cancelled" })
    expect(db.capacity().used).toBe(0)
    expect(db.claimOwnedBy("job", db.owner)).toBe(false)
  })
})

describe("host capability preflight", () => {
  it("checks configured native agents through read-only host listing", async () => {
    const bridge = {
      async agents() { return [{ id: "build" }, { id: "review" }] },
    } as unknown as NativeBridge
    const executor = new NativeExecutor(bridge)
    expect(await executor.preflight("build", "/project")).toEqual({ ok: true })
    expect(await executor.preflight("missing", "/project")).toMatchObject({ ok: false, message: expect.stringContaining("missing") })
    const unavailable = new NativeExecutor({
      async agents() { throw new Error("permission denied") },
    } as unknown as NativeBridge)
    expect(await unavailable.preflight("build", "/project")).toMatchObject({
      ok: false, message: expect.stringContaining("permission denied"),
    })
  })

  it("checks configured Flowgraph workflows for existence and validity", async () => {
    const workflows = [
      { id: "development", valid: true, errors: [], warnings: [] },
      { id: "broken", valid: false, errors: [{ path: "nodes", message: "missing entry" }], warnings: [] },
    ]
    const executor = (listWorkflows: () => Promise<unknown>) => new FlowgraphExecutor({
      client: { listWorkflows } as never,
      sessions: { async ensureLocation() {}, async getSession() { return undefined } },
      logger: new MemoryLogger(),
    })
    expect(await executor(async () => ({ workflows, directory: "/project" })).preflight("development", "/project"))
      .toEqual({ ok: true })
    expect(await executor(async () => ({ workflows, directory: "/project" })).preflight("missing", "/project"))
      .toMatchObject({ ok: false, message: expect.stringContaining("missing") })
    expect(await executor(async () => ({ workflows, directory: "/project" })).preflight("broken", "/project"))
      .toMatchObject({ ok: false, message: expect.stringContaining("missing entry") })
    expect(await executor(async () => { throw new Error("permission denied") }).preflight("development", "/project"))
      .toMatchObject({ ok: false, message: expect.stringContaining("permission denied") })
  })
})
