import { afterEach, describe, expect, it } from "vitest"
import {
  applyJobEvent, createJob, type Artifact, type Intake, type Job, type JobEventInput,
} from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import type { ExecutionObservation, Workspace } from "../../src/core/types.js"
import type { Executor } from "../../src/core/ports.js"
import type { ExecutionProvider, ExecutionStatus, Observation, SchedulePolicy } from "../../src/core/scheduler.js"
import { Scheduler } from "../../src/core/scheduler.js"
import { Provider } from "../../src/executors/provider.js"
import { NativeExecutor } from "../../src/executors/native/executor.js"
import type { NativeBridge, NativeMessage, NativeSession } from "../../src/executors/native/bridge.js"
import { hostExecutionIdentity } from "../../src/runtime/host.js"
import { stableHash } from "../../src/util/ids.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const sha = "a".repeat(40)
const artifact: Artifact = { number: 2, sha, url: "https://example.test/pull/2", branch: "taskfeed/issue-1", base: "main" }
const workspace: Workspace = {
  directory: "/tmp/taskfeed-worktree", branch: "taskfeed/issue-1", baseBranch: "main",
  baseSHA: "b".repeat(40), strategy: "git", createdAt: 1,
}
const intake: Intake = {
  issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Ownership",
    url: "https://example.test/issues/1" },
  authorization: { id: "comment:1", actor: "maintainer", at: 1 }, priority: 1,
}

const open: Array<() => void> = []
afterEach(() => { for (const close of open.splice(0).reverse()) close() })

function apply(job: Job, event: JobEventInput, now = job.updated + 1) {
  const next = applyJobEvent(job, event, now)
  if (!next) throw new Error(`Event ${event.type} was ignored`)
  return next
}

function activeJob(options: {
  ownership?: Job["ownership"]; handle?: Job["handle"] | null; requestID?: string;
  selection?: Job["selection"]; conflict?: Job["conflict"];
} = {}): Job {
  const base = createJob(intake, {
    id: "job-1", project: "p", now: 1, selection: options.selection ?? { type: "agent", name: "build" }, publication: false,
  })
  return change(base, 2, {
    phase: "executing", attempt: 1, started: 2, workspace,
    request: { id: options.requestID ?? "msg_tf-request", prompt: "Implement", dispatched: true },
    ...(options.handle === null ? {} : { handle: options.handle ?? { sessionID: "ses_1" } }),
    ...(options.ownership ? { ownership: options.ownership } : {}),
    ...(options.conflict ? { conflict: options.conflict } : {}),
    health: { kind: "unknown", code: "unknown", message: "waiting" },
  })
}

function ownership(harness = "opencode", adapter: "agent" | "workflow" = "agent", instance = "runtime-a") {
  return { harness, adapter, instance, executionID: "exec_job-1_1", requestID: "msg_tf-request", attempt: 1, at: 2 }
}

function nativeFixture() {
  const sessions = new Map<string, NativeSession>()
  const messages = new Map<string, NativeMessage[]>()
  const created: Array<Record<string, unknown>> = []
  let count = 0
  const bridge: NativeBridge = {
    async createSession(input) {
      created.push(input)
      const id = `ses_${++count}`
      const session: NativeSession = {
        id, location: { directory: input.directory }, time: {},
        metadata: { taskfeed: { managed: true, jobID: input.jobID, attempt: input.attempt,
          ...(input.executionID ? { executionID: input.executionID } : {}) } },
      }
      sessions.set(id, session)
      messages.set(id, [])
      return session
    },
    async ensureLocation() {},
    async prompt(input) {
      const list = messages.get(input.sessionID) ?? []
      list.push({ id: input.requestID, type: "user",
        metadata: { taskfeed: { jobID: input.jobID, attempt: input.attempt, kind: input.kind, ...(input.metadata ?? {}) } } })
      messages.set(input.sessionID, list)
      return { messageID: input.requestID, recovered: false }
    },
    async getSession(id) { return sessions.get(id) },
    async messages(id) { return messages.get(id) ?? [] },
    async permissions() { return [] },
    async interrupt() { return true },
    async findJobSessions(directory, jobID) {
      return [...sessions.values()].filter((session) =>
        session.location.directory === directory &&
        (session.metadata?.taskfeed as { jobID?: string } | undefined)?.jobID === jobID)
    },
    recordIdle() {},
    idleBackground() { return undefined },
  }
  return { bridge, sessions, messages, created, executor: new NativeExecutor(bridge) }
}

function fakeExecutor(mode: "agent" | "workflow", observation: ExecutionObservation = {
  state: "completed", inactive: true, summary: "done",
}) {
  const calls = { start: 0, inspect: 0, cancel: 0, recover: 0, assessOrphan: 0 }
  const executor: Executor = {
    mode,
    async start() { calls.start++; return { sessionID: "ses_new" } },
    async inspect() { calls.inspect++; return observation },
    async cancel() { calls.cancel++; return { confirmed: true } },
    async recover() { calls.recover++; return { kind: "unknown", message: "not found" } },
    async assessOrphan() { calls.assessOrphan++; return { kind: "inactive", message: "gone", evidence: "checked" } },
  }
  return { executor, calls }
}

function schedulerFixture(options: {
  harness: string; instance: string;
  provider: (job: Job, host: { harness: string; instance: string }) => ExecutionProvider;
}) {
  const db = new ProjectDatabase("p", 2, ":memory:")
  db.lease()
  open.push(() => db.close(true))
  let now = 10
  let prepareCount = 0
  const policy: SchedulePolicy = {
    enabled: true, concurrency: 2, publication: false, deliveryMode: "manual",
    selection: { type: "agent", name: "build" }, conflictAgent: "build", attempts: 2, pollMs: 1,
  }
  const observation = (): Observation => ({
    ready: [], issues: new Map([[intake.issue.key, "open"]]), pulls: new Map(), waiting: new Map(), controls: [],
  })
  const create = (harness = options.harness, instance = options.instance) => new Scheduler({
    store: db, project: "p", id: () => "job-1", clock: () => now, policy: () => policy,
    report: (error) => error instanceof Error ? error.message : String(error),
    ownership: () => ({ harness, instance }),
    source: {
      observe: async () => observation(),
      authorize: async (candidate) => candidate,
      authorizeStart: async () => true,
      requirements: async () => "Implement",
    },
    workspace: {
      prepare: async () => { prepareCount++; return workspace },
      candidate: async () => ({ sha, unchanged: false, dirty: false }),
    },
    execution: () => options.provider(db.get("job-1")!, { harness, instance }),
    delivery: {
      publish: async () => artifact, feedback: async () => undefined, authorizeFeedback: async () => true,
      completion: async () => undefined, authorizeCompletion: async () => true,
      merge: async () => ({ kind: "merged" }), openReviewWindow: async () => now,
      notifyReview: async () => 1, findReviewNotice: async () => undefined,
    },
  })
  const scheduler = create()
  return {
    db, scheduler, restart: create, prepareCount: () => prepareCount,
    tick: async (current = scheduler, advance = 10_000) => { now += advance; await current.tick() },
    enqueue: async (current = scheduler) => await current.enqueue({ ...intake }),
  }
}

describe("host-derived harness registration", () => {
  it("derives the harness from the host registration without any Taskfeed config setting", () => {
    expect(hostExecutionIdentity({ app: { name: "Codex" } } as never)).toMatchObject({ harness: "codex" })
    expect(hostExecutionIdentity({ app: { name: "opencode" } } as never)).toMatchObject({ harness: "opencode" })
    expect(hostExecutionIdentity({} as never)).toMatchObject({ harness: "opencode" })
    expect(hostExecutionIdentity({ app: { name: "not a harness" } } as never)).toMatchObject({ harness: "opencode" })
    expect(hostExecutionIdentity({} as never).instance).toBeTruthy()
  })
})

describe("durable execution ownership and routing", () => {
  it("persists harness, adapter, execution, request, attempt and instance before admission, and restart never duplicates the launch", async () => {
    let storedAtAdmission: Job | undefined
    let storedInStore: Job | undefined
    let admits = 0
    let observations = 0
    const status: { value: ExecutionStatus } = { value: { kind: "unknown", message: "provider unavailable" } }
    let f!: ReturnType<typeof schedulerFixture>
    const provider = (): ExecutionProvider => ({
      requestID: (job, attempt = job.attempt) => `msg_tf-${job.id}-${attempt}`,
      admit: async (job, verify) => {
        storedAtAdmission = job
        storedInStore = f.db.get(job.id)
        await verify()
        admits++
        return { sessionID: "ses_1", nativeID: "ses_1" }
      },
      observe: async () => { observations++; return status.value },
      cancel: async () => {},
    })
    f = schedulerFixture({ harness: "opencode", instance: "runtime-a", provider })
    await f.enqueue()
    await f.tick()
    expect(admits).toBe(1)
    const expectedOwnership = {
      harness: "opencode", adapter: "agent", instance: "runtime-a", executionID: "exec_job-1_1",
      requestID: "msg_tf-job-1-1", attempt: 1, at: 10_010,
    }
    expect(storedAtAdmission?.ownership).toEqual(expectedOwnership)
    // The durable owner and request exist in SQLite before any adapter admission side effect.
    expect(storedInStore?.ownership).toEqual(expectedOwnership)
    expect(storedInStore?.request).toMatchObject({ id: "msg_tf-job-1-1", prompt: "Implement" })
    expect(storedInStore?.request?.dispatched).toBe(false)
    expect(storedInStore?.handle).toBeUndefined()

    await f.tick()
    const persisted = f.db.get("job-1")!
    expect(persisted.ownership).toEqual(expectedOwnership)
    expect(persisted.handle).toEqual({ sessionID: "ses_1", nativeID: "ses_1" })
    expect(f.db.capacity().used).toBe(1)

    const restarted = f.restart("opencode", "runtime-b")
    await f.tick(restarted)
    expect(admits).toBe(1)
    expect(observations).toBeGreaterThan(0)
    expect(f.db.get("job-1")?.ownership?.instance).toBe("runtime-a")
    expect(f.db.get("job-1")?.reserved).toBe(true)
    expect(f.db.capacity().used).toBe(1)
    status.value = { kind: "success", summary: "Done" }
    await f.tick(restarted)
    expect(admits).toBe(1)
    expect(f.db.get("job-1")).toMatchObject({ phase: "done", outcome: "local" })
    expect(f.db.capacity().used).toBe(0)
  })

  it("routes observe, cancel, recover and orphan inspection only to the owning compatible adapter", async () => {
    const job = activeJob({ ownership: ownership("opencode") })
    const native = fakeExecutor("agent")
    const wrong = new Provider(native.executor, native.executor as never, undefined, 0, { harness: "codex", instance: "runtime-b" })
    expect(wrong.accepts(job)).toMatchObject({ ok: false, kind: "unknown" })
    expect(await wrong.observe(job)).toMatchObject({ kind: "unknown", handle: { sessionID: "ses_1" } })
    await wrong.cancel(job, async () => undefined)
    expect(await wrong.assessOrphan(job)).toMatchObject({ kind: "refused_unavailable" })
    await expect(wrong.admit(job, async () => undefined, () => undefined)).rejects.toThrow(/belongs to harness "opencode"/u)
    expect(native.calls).toEqual({ start: 0, inspect: 0, cancel: 0, recover: 0, assessOrphan: 0 })

    const sameHarness = new Provider(native.executor, native.executor as never, undefined, 0, { harness: "opencode", instance: "runtime-b" })
    expect(sameHarness.accepts(job)).toEqual({ ok: true })
    expect(await sameHarness.observe(job)).toMatchObject({ kind: "success", summary: "done" })
    await sameHarness.cancel(job, async () => undefined)
    expect(await sameHarness.assessOrphan(job)).toMatchObject({ kind: "inactive" })
    expect(native.calls.inspect).toBe(1)
    expect(native.calls.cancel).toBe(1)
    expect(native.calls.assessOrphan).toBe(1)
  })

  it("keeps same-harness recovery unknown without positive native access and preserves handle and capacity", async () => {
    const job = activeJob({ ownership: ownership("opencode", "agent", "runtime-a") })
    const missing = fakeExecutor("agent", {
      state: "blocked", sessionID: "ses_1", error: { code: "session_missing", message: "Native session no longer exists" },
    })
    const provider = new Provider(missing.executor, missing.executor as never, undefined, 0, { harness: "opencode", instance: "runtime-b" })
    expect(await provider.observe(job)).toMatchObject({ kind: "unknown", handle: { sessionID: "ses_1" } })
    expect(missing.calls).toMatchObject({ recover: 0, start: 0 })
  })

  it("never reinterprets an active job without legacy provenance as OpenCode and defaults legacy OpenCode only with evidence", () => {
    const legacyNative = activeJob({ handle: { sessionID: "ses_legacy" } })
    const legacyWorkflow = activeJob({
      selection: { type: "workflow", name: "development" },
      handle: { runID: "run_legacy" }, requestID: "tf:job-1:1:run",
    })
    const unproven = activeJob({ handle: null, requestID: "custom-request" })
    const native = new Provider(fakeExecutor("agent").executor, fakeExecutor("agent").executor as never, undefined, 0, { harness: "opencode" })
    const workflow = new Provider(fakeExecutor("workflow").executor, undefined as never, undefined, 0, { harness: "opencode" })
    const foreign = new Provider(fakeExecutor("agent").executor, fakeExecutor("agent").executor as never, undefined, 0, { harness: "codex" })

    expect(native.accepts(legacyNative)).toEqual({ ok: true })
    expect(foreign.accepts(legacyNative)).toMatchObject({ ok: false })
    expect(workflow.accepts(legacyWorkflow)).toEqual({ ok: true })
    expect(native.accepts(legacyWorkflow)).toMatchObject({ ok: false })
    expect(native.accepts(unproven)).toMatchObject({ ok: false, kind: "unknown" })
    expect(foreign.accepts(unproven)).toMatchObject({ ok: false, kind: "unknown" })
  })

  it("blocks wrong-harness active work before cancel or observe, retaining reservation and capacity", async () => {
    let cancelled = 0
    let inspected = 0
    const provider = (_job: Job, host: { harness: string }): ExecutionProvider => ({
      requestID: () => "msg_tf-other",
      accepts: (job) => job.ownership?.harness === host.harness
        ? { ok: true }
        : { ok: false, kind: "unknown", message: "owned by opencode" },
      admit: async () => { throw new Error("must not admit") },
      observe: async () => { inspected++; return { kind: "unknown" } },
      cancel: async () => { cancelled++ },
    })
    const f = schedulerFixture({ harness: "codex", instance: "runtime-b", provider })
    const base = createJob(intake, { id: "job-1", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: false })
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: "msg_tf-request", prompt: "Implement", dispatched: true },
      handle: { sessionID: "ses_1" }, ownership: ownership("opencode"),
      health: { kind: "unknown", code: "unknown", message: "waiting" },
    })
    expect(f.db.insert(base)).toBe(true)
    expect(f.db.save(base, executing, 2)).toBe(true)
    const cancelRequested = apply(executing, { type: "CANCEL_REQUESTED" }, 3)
    expect(f.db.save(executing, cancelRequested)).toBe(true)

    await f.tick()
    const stored = f.db.get("job-1")!
    expect(cancelled).toBe(0)
    expect(inspected).toBe(0)
    expect(stored).toMatchObject({
      phase: "executing", reserved: true, ownership: { harness: "opencode", instance: "runtime-a" },
      health: { kind: "unknown", code: "unknown", message: "waiting" }, cancellation: true,
    })
    expect(f.db.capacity().used).toBe(1)
  })

  it("retains the reservation and capacity when the owning host disconnects during observation", async () => {
    let admits = 0
    const provider = (): ExecutionProvider => ({
      requestID: () => "msg_tf-request",
      accepts: () => ({ ok: true }),
      admit: async () => { admits++; return { sessionID: "ses_1" } },
      observe: async () => { throw new Error("host connection closed") },
      cancel: async () => {},
    })
    const f = schedulerFixture({ harness: "opencode", instance: "runtime-a", provider })
    const base = createJob(intake, { id: "job-1", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: false })
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: "msg_tf-request", prompt: "Implement", dispatched: true },
      handle: { sessionID: "ses_1" }, ownership: ownership("opencode"),
      health: { kind: "waiting", code: "running", message: "running" },
    })
    expect(f.db.insert(base)).toBe(true)
    expect(f.db.save(base, executing, 2)).toBe(true)

    await f.tick()
    expect(admits).toBe(0)
    expect(f.db.get("job-1")).toMatchObject({
      phase: "executing", reserved: true,
      health: { kind: "unknown", code: "execution_unconfirmed", message: "host connection closed" },
    })
    expect(f.db.capacity().used).toBe(1)
  })

  it("refuses to reserve a fresh rework attempt on a different harness and keeps prior ownership for audit", async () => {
    let admits = 0
    const provider = (_job: Job, host: { harness: string }): ExecutionProvider => ({
      requestID: (job, attempt = job.attempt) => `msg_tf-rework-${attempt}`,
      accepts: (job) => job.ownership?.harness === host.harness
        ? { ok: true }
        : { ok: false, kind: "blocked", message: `This execution belongs to harness "${job.ownership?.harness}", not "${host.harness}"` },
      admit: async (_job, verify) => { await verify(); admits++; return { sessionID: "ses_2" } },
      observe: async () => ({ kind: "active" }),
      cancel: async () => {},
    })
    const f = schedulerFixture({ harness: "codex", instance: "runtime-b", provider })
    let job = createJob(intake, { id: "job-1", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: true })
    job = apply(job, { type: "WORKSPACE_PREPARED", workspace }, 2)
    job = apply(job, { type: "RESERVE_EXECUTION", requestID: "msg_tf-old", prompt: "Implement",
      ownership: { harness: "opencode", adapter: "agent", instance: "runtime-a" } }, 3)
    job = apply(job, { type: "EXECUTION_DISPATCHED" }, 4)
    job = apply(job, { type: "HANDLE_RECORDED", handle: { sessionID: "ses_old" } }, 5)
    job = apply(job, { type: "EXECUTION_SUCCEEDED", summary: "Done" }, 6)
    job = apply(job, { type: "PUBLICATION_CANDIDATE_RECORDED", candidate: sha }, 7)
    job = apply(job, { type: "PUBLICATION_COMPLETED", artifact, automatic: false }, 8)
    job = apply(job, { type: "REVIEW_FEEDBACK_ACCEPTED", feedback: {
      id: "pr-comment:20", actor: "reviewer", at: 20, sha, text: "Please fix the regression",
    } }, 21)
    expect(job).toMatchObject({ phase: "queued", ownership: { harness: "opencode", instance: "runtime-a" }, previous: { sessionID: "ses_old" } })
    expect(f.db.insert(job)).toBe(true)

    await f.tick()
    expect(f.prepareCount()).toBe(0)
    expect(admits).toBe(0)
    expect(f.db.get("job-1")).toMatchObject({
      phase: "queued", ownership: { harness: "opencode", requestID: "msg_tf-old" },
    })
    expect(f.db.get("job-1")?.health).toBeUndefined()

    const sameHarness = f.restart("opencode", "runtime-b")
    await f.tick(sameHarness)
    expect(admits).toBe(1)
    const stored = f.db.get("job-1")!
    expect(stored).toMatchObject({
      phase: "executing", attempt: 2,
      ownership: { harness: "opencode", adapter: "agent", instance: "runtime-b", requestID: "msg_tf-rework-2", attempt: 2 },
    })
    expect(stored.executions).toEqual([{
      harness: "opencode", adapter: "agent", instance: "runtime-a", executionID: "exec_job-1_1",
      requestID: "msg_tf-old", attempt: 1, at: 3, handle: { sessionID: "ses_old" },
    }])
  })

  it("records ownership in orphan recovery audit and keeps cancellation reserved until confirmed inactivity", async () => {
    const verified = activeJob({ ownership: ownership("opencode") })
    const retired = apply(verified, {
      type: "ORPHAN_RETIRED", mode: "confirmed", evidence: "getSession not found",
    }, 5)
    expect(retired.recoveries?.[0]).toMatchObject({
      attempt: 1, requestID: "msg_tf-request", handle: { sessionID: "ses_1" },
      ownership: { harness: "opencode", adapter: "agent", instance: "runtime-a", requestID: "msg_tf-request", attempt: 1 },
      mode: "confirmed", evidence: "getSession not found",
    })

    let cancelCalls = 0
    let inspectCalls = 0
    const provider = (): ExecutionProvider => ({
      requestID: () => "msg_tf-request",
      accepts: () => ({ ok: true }),
      admit: async () => { throw new Error("must not admit") },
      observe: async () => { inspectCalls++; return { kind: "active", handle: { sessionID: "ses_1" } } },
      cancel: async () => { cancelCalls++ },
    })
    const f = schedulerFixture({ harness: "opencode", instance: "runtime-a", provider })
    const base = createJob(intake, { id: "job-1", project: "p", now: 1, selection: { type: "agent", name: "build" }, publication: false })
    const executing = change(base, 2, {
      phase: "executing", attempt: 1, started: 2, workspace,
      request: { id: "msg_tf-request", prompt: "Implement", dispatched: true },
      handle: { sessionID: "ses_1" }, ownership: ownership("opencode"),
      cancellation: true,
    })
    expect(f.db.insert(base)).toBe(true)
    expect(f.db.save(base, executing, 2)).toBe(true)
    await f.tick()
    expect(cancelCalls).toBe(1)
    expect(inspectCalls).toBe(1)
    expect(f.db.get("job-1")).toMatchObject({ phase: "executing", reserved: true })
    expect(f.db.capacity().used).toBe(1)
  })
})

describe("native execution identity and recovery", () => {
  it("persists the durable owner before the native adapter creates a session or submits the prompt", async () => {
    const native = nativeFixture()
    let f!: ReturnType<typeof schedulerFixture>
    let ownerAtSession: Job["ownership"] | undefined
    let dispatchedAtSession: boolean | undefined
    let ownerAtPrompt: Job["ownership"] | undefined
    const original = native.bridge
    const bridge: NativeBridge = {
      ...original,
      async createSession(input) {
        ownerAtSession = f.db.get(input.jobID)?.ownership
        dispatchedAtSession = f.db.get(input.jobID)?.request?.dispatched
        return await original.createSession(input)
      },
      async prompt(input) {
        ownerAtPrompt = f.db.get(input.jobID)?.ownership
        return await original.prompt(input)
      },
    }
    const executor = new NativeExecutor(bridge)
    const provider = () => new Provider(executor, executor, undefined, 0, { harness: "opencode", instance: "runtime-a" })
    f = schedulerFixture({ harness: "opencode", instance: "runtime-a", provider })
    await f.enqueue()
    await f.tick()
    const requestID = `msg_tf-${stableHash("job-1:1", 32)}`
    expect(ownerAtSession).toEqual({
      harness: "opencode", adapter: "agent", instance: "runtime-a", executionID: "exec_job-1_1",
      requestID, attempt: 1, at: 10_010,
    })
    expect(dispatchedAtSession).toBe(true)
    expect(ownerAtPrompt).toEqual(ownerAtSession)
    expect(f.db.get("job-1")?.handle).toEqual({ sessionID: "ses_1", nativeID: "ses_1", promptMessageID: requestID })
  })

  it("records the generic native identity, execution scope and request evidence for positive recovery", async () => {
    const native = nativeFixture()
    const task = { number: 1, title: "Ownership" }
    const execution = { type: "agent" as const, name: "build" }
    const started = await native.executor.start({
      jobID: "job_1", task, workspace, execution, prompt: "Implement", attempt: 1,
      requestID: "msg_tf-request", executionID: "exec_job_1_1",
    })
    expect(started).toEqual({ sessionID: "ses_1", nativeID: "ses_1", promptMessageID: "msg_tf-request" })
    expect(native.created[0]).toMatchObject({ attempt: 1, executionID: "exec_job_1_1" })
    expect(await native.executor.recover({
      jobID: "job_1", workspace, attempt: 1, requestID: "msg_tf-request", executionID: "exec_job_1_1",
    })).toEqual({ kind: "found", handle: { sessionID: "ses_1", nativeID: "ses_1", promptMessageID: "msg_tf-request" } })
    expect(await native.executor.recover({
      jobID: "job_1", workspace, attempt: 1, requestID: "msg_tf-request", executionID: "exec_other",
    })).toMatchObject({ kind: "unknown" })

    const rework = await native.executor.continue({
      jobID: "job_1", task, workspace, sessionID: "ses_1", prompt: "Rework",
      attempt: 2, requestID: "msg_tf-rework", executionID: "exec_job_1_2",
    })
    expect(rework).toEqual({ sessionID: "ses_1", nativeID: "ses_1", promptMessageID: "msg_tf-rework" })
    const matched = await native.executor.inspect({
      jobID: "job_1", workspaceDirectory: workspace.directory, attempt: 2,
      promptMessageID: "msg_tf-rework", sessionID: "ses_1", nativeID: "ses_1", executionID: "exec_job_1_2",
    })
    expect(matched.admitted).toBe(true)
    const mismatched = await native.executor.inspect({
      jobID: "job_1", workspaceDirectory: workspace.directory, attempt: 2,
      promptMessageID: "msg_tf-rework", sessionID: "ses_1", nativeID: "ses_1", executionID: "exec_other",
    })
    expect(mismatched.admitted).toBe(false)
  })

  it("recovers a lost handle from a different instance of the same harness only from positive exact evidence", async () => {
    const native = nativeFixture()
    await native.executor.start({
      jobID: "job-1", task: { number: 1, title: "Ownership" }, workspace,
      execution: { type: "agent", name: "build" }, prompt: "Implement", attempt: 1,
      requestID: "msg_tf-request", executionID: "exec_job-1_1",
    })
    const job = activeJob({ ownership: ownership("opencode"), handle: null })
    const provider = new Provider(native.executor, native.executor, undefined, 0, { harness: "opencode", instance: "runtime-b" })
    expect(await provider.observe(job)).toMatchObject({
      kind: "active", handle: { sessionID: "ses_1", nativeID: "ses_1", promptMessageID: "msg_tf-request" },
    })
    expect(native.sessions.size).toBe(1)

    const mismatched = activeJob({
      ownership: { ...ownership("opencode"), executionID: "exec_other" }, handle: null,
    })
    expect(await provider.observe(mismatched)).toMatchObject({ kind: "unknown" })
  })

  it("recovers legacy native sessions without execution metadata only by exact request identity", async () => {
    const native = nativeFixture()
    const session = await native.bridge.createSession({
      jobID: "legacy_job", title: "Legacy", directory: workspace.directory, agent: "build", attempt: 1,
    })
    await native.bridge.prompt({
      sessionID: session.id, text: "Implement", jobID: "legacy_job", attempt: 1, kind: "primary",
      requestID: "msg_legacy",
    })
    expect(await native.executor.recover({
      jobID: "legacy_job", workspace, attempt: 1, requestID: "msg_legacy", executionID: "exec_legacy_job_1",
    })).toEqual({ kind: "found", handle: { sessionID: session.id, nativeID: session.id, promptMessageID: "msg_legacy" } })
    expect(await native.executor.recover({
      jobID: "legacy_job", workspace, attempt: 1, requestID: "msg_wrong", executionID: "exec_legacy_job_1",
    })).toMatchObject({ kind: "unknown" })
  })

  it("does not route an executing job to another adapter after conflict resolution and rework keeps the durable harness", async () => {
    const workflow = fakeExecutor("workflow")
    const native = fakeExecutor("agent")
    const owner = { harness: "opencode" }
    const job = activeJob({
      ownership: ownership("opencode", "agent"),
      handle: { sessionID: "ses_1" }, requestID: "msg_tf-request",
    })
    expect(new Provider(workflow.executor, undefined, undefined, 0, owner).accepts(job)).toMatchObject({ ok: false })
    expect(new Provider(native.executor, native.executor as never, undefined, 0, owner).accepts(job)).toEqual({ ok: true })

    let reworked = createJob(intake, {
      id: "job-1", project: "p", now: 1, selection: { type: "workflow", name: "development" }, publication: true,
    })
    reworked = apply(reworked, { type: "WORKSPACE_PREPARED", workspace }, 2)
    reworked = apply(reworked, { type: "RESERVE_EXECUTION", requestID: "tf:job-1:1:run", prompt: "Implement",
      ownership: { harness: "opencode", adapter: "workflow", instance: "runtime-a" } }, 3)
    reworked = apply(reworked, { type: "EXECUTION_DISPATCHED" }, 4)
    reworked = apply(reworked, { type: "HANDLE_RECORDED", handle: { runID: "run-1", nativeID: "run-1" } }, 5)
    reworked = apply(reworked, { type: "EXECUTION_SUCCEEDED", summary: "Done" }, 6)
    reworked = apply(reworked, { type: "PUBLICATION_CANDIDATE_RECORDED", candidate: sha }, 7)
    reworked = apply(reworked, { type: "PUBLICATION_COMPLETED", artifact, automatic: false }, 8)
    reworked = apply(reworked, { type: "REVIEW_COMPLETION_AUTHORIZED", completion: {
      id: "pr-comment:19", actor: "reviewer", at: 8, sha,
    } }, 9)
    // A confirmed conflict resolves with the native conflict agent inside the same workflow-owned job.
    reworked = apply(reworked, { type: "DELIVERY_CONFLICT", conflict: {
      deliveryID: "pr-comment:19", agent: "build", automatic: false, counted: false, failed: false,
    }, health: { kind: "waiting", code: "conflict_detected", message: "conflict" } }, 10)
    reworked = apply(reworked, { type: "REVIEW_CONFLICT_SCHEDULED" }, 11)
    reworked = apply(reworked, { type: "RESERVE_EXECUTION", requestID: "msg_tf-conflict", prompt: "Resolve",
      ownership: { harness: "opencode", adapter: "agent", instance: "runtime-b" } }, 12)
    expect(reworked.ownership).toMatchObject({ harness: "opencode", adapter: "agent" })
    reworked = apply(reworked, { type: "EXECUTION_DISPATCHED" }, 13)
    reworked = apply(reworked, { type: "HANDLE_RECORDED", handle: { sessionID: "ses_conflict", nativeID: "ses_conflict" } }, 14)
    reworked = apply(reworked, { type: "EXECUTION_SUCCEEDED", summary: "Resolved" }, 15)
    reworked = apply(reworked, { type: "PUBLICATION_COMPLETED", artifact: { ...artifact, sha }, automatic: false }, 16)
    expect(reworked).toMatchObject({ phase: "review", ownership: { harness: "opencode", adapter: "agent" } })
    const feedback = { id: "pr-comment:20", actor: "reviewer", at: 20, sha, text: "Fix" }
    const queued = apply(reworked, { type: "REVIEW_FEEDBACK_ACCEPTED", feedback }, 21)
    expect(queued).toMatchObject({ phase: "queued", ownership: { harness: "opencode", adapter: "agent" } })
    // The pinned selection routes a new rework attempt to the workflow adapter, not the previous conflict adapter.
    const workflowProvider = new Provider(workflow.executor, undefined, undefined, 0, owner)
    expect(workflowProvider.accepts(queued)).toEqual({ ok: true })
  })
})
