import { spawn, type ChildProcess } from "node:child_process"
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { createJob, type Intake, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const childScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/concurrent-host.ts")
const roots: string[] = []
const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL")
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Event {
  type: string; host: string; at: number; jobID?: string; id?: string; message?: string
}

function tempRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "taskfeed-concurrent-hosts-"))
  roots.push(root)
  return root
}

function intake(number: number, key = `sim:issue#${number}`): Intake {
  return {
    issue: { key, repository: "fixture/repo", number, title: `Issue ${number}`, url: `https://example.test/issues/${number}` },
    authorization: { id: `evt-${number}`, actor: "maintainer", at: 1 }, priority: 1,
  }
}

function makeJob(project: string, id: string, number: number, options: {
  selection?: Job["selection"]; priority?: number; disease?: false
} = {}): Job {
  const base = createJob({ ...intake(number, `sim:${project}#${number}`), priority: options.priority ?? 1 }, {
    id, project, now: 1, selection: options.selection ?? { type: "agent", name: "build" }, publication: false,
  })
  return base
}

function seedDatabase(filename: string, project: string, globalLimit: number, jobs: Job[]) {
  const db = new ProjectDatabase(project, globalLimit, filename)
  try {
    if (!db.lease()) throw new Error("could not seed leader")
    for (const job of jobs) if (!db.insert(job)) throw new Error(`could not seed job ${job.id}`)
    const body = JSON.stringify({
      issues: jobs.map((job) => [job.issue.key, "open"]),
      pulls: [], waiting: [],
    })
    if (!db.writeSharedObservation(body)) throw new Error("could not seed shared observation")
  } finally {
    db.close(true)
  }
}

function events(filename: string): Event[] {
  if (!existsSync(filename)) return []
  return readFileSync(filename, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event)
}

function eventFile(root: string) { return path.join(root, "events.jsonl") }

function childConfig(root: string, options: {
  filename: string; project: string; globalLimit: number; concurrency: number;
  host: { harness: string; instance: string; role?: "worker" | "both" };
  coordinator?: boolean; claimMs?: number; capabilities?: Record<string, unknown>;
  behavior?: Record<string, unknown>; source?: Record<string, unknown>; selection?: Job["selection"];
}): string {
  const config = {
    events: eventFile(root), tickMs: 15, pollMs: 60_000, ...options,
  }
  const filename = path.join(root, `host-${options.host.instance}.json`)
  writeFileSync(filename, JSON.stringify(config))
  return filename
}

function startHost(root: string, options: Parameters<typeof childConfig>[1]) {
  const configPath = childConfig(root, options)
  const child = spawn(process.env.BUN_BIN ?? "bun", [childScript, configPath], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env },
  })
  children.push(child)
  let stderr = ""
  child.stderr.on("data", (chunk) => { stderr += String(chunk) })
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)))
  return { child, exited, stderr: () => stderr }
}

async function stopHost(host: ReturnType<typeof startHost>) {
  if (host.child.exitCode !== null) return
  host.child.kill("SIGTERM")
  await host.exited
}

async function waitFor<T>(description: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) { last = error }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${description}${last ? `: ${String(last)}` : ""}`)
}

function readJobs(filename: string, project: string, globalLimit = 2) {
  const db = new ProjectDatabase(project, globalLimit, filename)
  try { return { db, jobs: db.jobs(), capacity: db.capacity() } }
  finally { db.close(false) }
}

function finish(root: string, jobID: string) {
  writeFileSync(path.join(root, `finish-${jobID}`), "done")
}

describe("concurrent host runtime simulation", () => {
  it("allows one source poller, claims a raced issue once, and runs same-harness workers concurrently", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const job = makeJob("p", "job-same", 1)
    seedDatabase(filename, "p", 2, [job])
    const leader = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 3, coordinator: true,
      host: { harness: "opencode", instance: "leader", role: "both" }, capabilities: { agents: [] },
      source: { issues: [{ key: job.issue.key, state: "open" }] },
    })
    const workerA = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 3, claimMs: 5000,
      host: { harness: "opencode", instance: "worker-a", role: "worker" }, capabilities: { agents: ["build"] },
    })
    const workerB = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 3, claimMs: 5000,
      host: { harness: "opencode", instance: "worker-b", role: "worker" }, capabilities: { agents: ["build"] },
    })
    await waitFor("one side effect for raced issue", () =>
      events(eventFile(root)).some((item) => item.type === "side-effect" && item.jobID === "job-same"))
    await new Promise((resolve) => setTimeout(resolve, 250))
    const recorded = events(eventFile(root))
    expect(recorded.filter((item) => item.type === "side-effect" && item.jobID === "job-same")).toHaveLength(1)
    expect(recorded.filter((item) => item.type === "poll")).toHaveLength(1)
    expect(recorded.filter((item) => item.type === "poll")[0]?.host).toBe("leader")
    expect(recorded.filter((item) => item.type === "admit" && item.jobID === "job-same")).toHaveLength(1)
    expect(recorded.filter((item) => item.host === "leader" &&
      ["prepare", "admit", "side-effect"].includes(item.type))).toHaveLength(0)
    const state = readJobs(filename, "p", 2)
    expect(state.jobs.find((item) => item.id === "job-same")).toMatchObject({
      phase: "executing", reserved: true, request: { dispatched: true }, ownership: { harness: "opencode" },
    })
    expect(state.capacity).toMatchObject({ used: 1, limit: 2 })
    finish(root, "job-same")
    await waitFor("job settled", async () => readJobs(filename, "p", 2).jobs.find((item) => item.id === "job-same")?.phase === "done")
    await Promise.all([stopHost(leader), stopHost(workerA), stopHost(workerB)])
    expect(leader.stderr() + workerA.stderr() + workerB.stderr()).not.toMatch(/error/iu)
  })

  it("runs different issues concurrently on different harness identities without new harness integration", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const jobA = makeJob("p", "job-a", 1, { selection: { type: "agent", name: "agent-a" } })
    const jobB = makeJob("p", "job-b", 2, { selection: { type: "agent", name: "agent-b" } })
    seedDatabase(filename, "p", 2, [jobA, jobB])
    const leader = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, coordinator: true,
      host: { harness: "opencode", instance: "leader", role: "both" }, capabilities: { agents: [] },
      source: { issues: [jobA, jobB].map((job) => ({ key: job.issue.key, state: "open" as const })) },
    })
    const hostA = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 5000,
      host: { harness: "opencode", instance: "host-opencode", role: "worker" }, capabilities: { agents: ["agent-a"] },
    })
    const hostB = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 5000,
      host: { harness: "codex", instance: "host-codex", role: "worker" }, capabilities: { agents: ["agent-b"] },
    })
    await waitFor("both issues dispatched concurrently", () => {
      const list = events(eventFile(root)).filter((item) => item.type === "side-effect")
      return list.length === 2 ? list : undefined
    })
    const dispatched = events(eventFile(root)).filter((item) => item.type === "side-effect")
    expect(new Set(dispatched.map((item) => item.jobID))).toEqual(new Set(["job-a", "job-b"]))
    expect(dispatched.find((item) => item.jobID === "job-a")?.host).toBe("host-opencode")
    expect(dispatched.find((item) => item.jobID === "job-b")?.host).toBe("host-codex")
    expect(events(eventFile(root)).filter((item) => item.type === "poll")).toHaveLength(1)
    const state = readJobs(filename, "p", 2)
    expect(state.jobs.filter((item) => item.phase === "executing")).toHaveLength(2)
    expect(state.jobs.find((item) => item.id === "job-a")?.ownership).toMatchObject({ harness: "opencode" })
    expect(state.jobs.find((item) => item.id === "job-b")?.ownership).toMatchObject({ harness: "codex" })
    finish(root, "job-a")
    finish(root, "job-b")
    await waitFor("both settled", () => readJobs(filename, "p", 2).jobs.every((item) => item.phase === "done"))
    await Promise.all([stopHost(leader), stopHost(hostA), stopHost(hostB)])
  })

  it("enforces project and global capacity across projects without mutating refused queued jobs", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const p1 = [1, 2, 3].map((number) => makeJob("p1", `p1-${number}`, number))
    const p2 = [11, 12, 13].map((number) => makeJob("p2", `p2-${number}`, number))
    seedDatabase(filename, "p1", 2, p1)
    seedDatabase(filename, "p2", 2, p2)
    const before = new Map([...p1, ...p2].map((job) => [job.id, job]))
    const host1 = startHost(root, {
      filename, project: "p1", globalLimit: 2, concurrency: 2, coordinator: true,
      host: { harness: "opencode", instance: "p1-host", role: "both" }, capabilities: { agents: ["build"] },
      source: { issues: p1.map((job) => ({ key: job.issue.key, state: "open" as const })) },
    })
    const host2 = startHost(root, {
      filename, project: "p2", globalLimit: 2, concurrency: 2, coordinator: true,
      host: { harness: "opencode", instance: "p2-host", role: "both" }, capabilities: { agents: ["build"] },
      source: { issues: p2.map((job) => ({ key: job.issue.key, state: "open" as const })) },
    })
    await waitFor("global capacity filled", () => events(eventFile(root)).filter((item) => item.type === "side-effect").length >= 2)
    await new Promise((resolve) => setTimeout(resolve, 300))
    let dispatched = events(eventFile(root)).filter((item) => item.type === "side-effect")
    expect(dispatched).toHaveLength(2)
    const read1 = new ProjectDatabase("p1", 2, filename)
    const read2 = new ProjectDatabase("p2", 2, filename)
    try {
      const executing = [...read1.jobs(), ...read2.jobs()].filter((job) => job.phase === "executing")
      expect(executing).toHaveLength(2)
      expect(read1.capacity().used + read2.capacity().used).toBe(4) // each connection reports global used
      expect(read1.capacity().limit).toBe(2)
      for (const job of [...read1.jobs(), ...read2.jobs()]) {
        if (job.phase === "executing") continue
        expect(job).toMatchObject({ phase: "queued", revision: before.get(job.id)!.revision })
        expect(job.workspace).toBeUndefined()
        expect(job.health).toBeUndefined()
      }
      const first = dispatched[0]!.jobID!
      finish(root, first)
      await waitFor("capacity released for one queued job", () =>
        events(eventFile(root)).filter((item) => item.type === "side-effect").length >= 3)
      dispatched = events(eventFile(root)).filter((item) => item.type === "side-effect")
      const active = [...read1.jobs(), ...read2.jobs()].filter((job) =>
        job.phase === "executing" && dispatched.some((item) => item.jobID === job.id))
      expect(active.length).toBeLessThanOrEqual(2)
      expect([...read1.jobs(), ...read2.jobs()].filter((job) => job.phase === "executing").length).toBeLessThanOrEqual(2)
      for (const job of [...p1, ...p2]) finish(root, job.id)
      await waitFor("all queued jobs settled", () => {
        return [...read1.jobs(), ...read2.jobs()].every((job) => job.phase === "done")
      }, 8000)
    } finally {
      read1.close(false)
      read2.close(false)
    }
    await Promise.all([stopHost(host1), stopHost(host2)])
  })

  it("recovers a crash before dispatch after claim expiry and dispatches exactly once", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const job = makeJob("p", "job-crash-before", 1)
    seedDatabase(filename, "p", 2, [job])
    const crash = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 250,
      host: { harness: "opencode", instance: "crash-host", role: "worker" }, capabilities: { agents: ["build"] },
      behavior: { crashJob: "job-crash-before", crashMode: "before-verify" },
    })
    expect(await crash.exited).toBe(42)
    expect(events(eventFile(root)).some((item) => item.type === "dispatched")).toBe(false)
    let state = readJobs(filename, "p", 2)
    expect(state.jobs[0]).toMatchObject({ phase: "executing", reserved: true, request: { dispatched: false }, ownership: { instance: "crash-host" } })
    expect(state.capacity).toMatchObject({ used: 1, limit: 2 })
    await new Promise((resolve) => setTimeout(resolve, 350))
    const takeover = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 1000,
      host: { harness: "opencode", instance: "takeover-host", role: "worker" }, capabilities: { agents: ["build"] },
    })
    await waitFor("takeover dispatched once", () =>
      events(eventFile(root)).filter((item) => item.type === "side-effect" && item.jobID === "job-crash-before").length === 1)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const recorded = events(eventFile(root))
    expect(recorded.filter((item) => item.type === "side-effect" && item.jobID === "job-crash-before")).toHaveLength(1)
    expect(recorded.filter((item) => item.type === "dispatched" && item.jobID === "job-crash-before")).toHaveLength(1)
    expect(recorded.filter((item) => item.host === "takeover-host" && item.type === "admit" && item.jobID === "job-crash-before")).toHaveLength(1)
    state = readJobs(filename, "p", 2)
    expect(state.jobs[0]).toMatchObject({ phase: "executing", reserved: true,
      request: { dispatched: true }, ownership: { harness: "opencode", instance: "crash-host" } })
    expect(state.capacity).toMatchObject({ used: 1, limit: 2 })
    finish(root, "job-crash-before")
    await waitFor("settled", () => readJobs(filename, "p", 2).jobs[0]?.phase === "done")
    await stopHost(takeover)
  })

  it("never starts a second execution when the owner crashes after dispatch and the claim expires", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const job = makeJob("p", "job-crash-after", 1, { selection: { type: "agent", name: "build" } })
    seedDatabase(filename, "p", 2, [job])
    const crash = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 250,
      host: { harness: "opencode", instance: "crash-host", role: "worker" }, capabilities: { agents: ["build"] },
      behavior: { crashJob: "job-crash-after", crashMode: "after-verify" },
    })
    expect(await crash.exited).toBe(43)
    expect(events(eventFile(root)).filter((item) => item.type === "dispatched" && item.jobID === "job-crash-after")).toHaveLength(1)
    expect(events(eventFile(root)).some((item) => item.type === "side-effect")).toBe(false)
    let state = readJobs(filename, "p", 2)
    expect(state.jobs[0]).toMatchObject({ phase: "executing", reserved: true, request: { dispatched: true }, ownership: { instance: "crash-host" } })
    expect(state.jobs[0]?.handle).toBeUndefined()
    expect(state.capacity).toMatchObject({ used: 1, limit: 2 })
    await new Promise((resolve) => setTimeout(resolve, 350))
    const takeover = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 1000,
      host: { harness: "opencode", instance: "takeover-host", role: "worker" }, capabilities: { agents: ["build"] },
      behavior: { unknownJobs: ["job-crash-after"] },
    })
    await waitFor("takeover observed unknown", () => {
      const jobState = readJobs(filename, "p", 2).jobs[0]
      return jobState?.phase === "executing" && jobState.health?.message === "Simulated provider state is unavailable"
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const recorded = events(eventFile(root))
    expect(recorded.filter((item) => item.type === "admit" && item.host === "takeover-host")).toHaveLength(0)
    expect(recorded.filter((item) => item.type === "dispatched" && item.host === "takeover-host")).toHaveLength(0)
    expect(recorded.filter((item) => item.type === "side-effect")).toHaveLength(0)
    state = readJobs(filename, "p", 2)
    expect(state.jobs[0]).toMatchObject({ phase: "executing", reserved: true, health: { kind: "unknown", message: "Simulated provider state is unavailable" } })
    expect(state.capacity).toMatchObject({ used: 1, limit: 2 })
    await stopHost(takeover)
  })

  it("skips an incompatible high-priority host without claiming or mutating it and lets another host run it later", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const high = makeJob("p", "job-high-missing", 1, { priority: 0, selection: { type: "agent", name: "missing-agent" } })
    const low = makeJob("p", "job-low-build", 2, { priority: 1, selection: { type: "agent", name: "build" } })
    seedDatabase(filename, "p", 2, [high, low])
    const hostA = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 5000,
      host: { harness: "opencode", instance: "host-compatible-low", role: "worker" }, capabilities: { agents: ["build"] },
    })
    await waitFor("lower priority compatible job runs", () =>
      events(eventFile(root)).some((item) => item.type === "side-effect" && item.jobID === "job-low-build"))
    await new Promise((resolve) => setTimeout(resolve, 200))
    const recordedA = events(eventFile(root))
    expect(recordedA.some((item) => item.type === "prepare" && item.jobID === "job-high-missing")).toBe(false)
    expect(recordedA.some((item) => item.type === "admit" && item.jobID === "job-high-missing")).toBe(false)
    const stateA = readJobs(filename, "p", 2)
    const highState = stateA.jobs.find((item) => item.id === "job-high-missing")!
    expect(highState).toMatchObject({ phase: "queued", revision: high.revision })
    expect(highState.health).toBeUndefined()
    expect(highState.workspace).toBeUndefined()
    expect(stateA.jobs.find((item) => item.id === "job-low-build")?.phase).toBe("executing")
    const hostB = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, claimMs: 5000,
      host: { harness: "codex", instance: "host-compatible-high", role: "worker" }, capabilities: { agents: ["missing-agent"] },
    })
    await waitFor("high priority compatible host runs the skipped job", () =>
      events(eventFile(root)).some((item) => item.type === "side-effect" && item.jobID === "job-high-missing"
        && item.host === "host-compatible-high"))
    const stateB = readJobs(filename, "p", 2)
    expect(stateB.jobs.find((item) => item.id === "job-high-missing")?.ownership).toMatchObject({ harness: "codex" })
    expect(stateB.jobs.find((item) => item.id === "job-low-build")?.ownership).toMatchObject({ harness: "opencode" })
    finish(root, "job-high-missing")
    finish(root, "job-low-build")
    await waitFor("both settled", () => readJobs(filename, "p", 2).jobs.every((item) => item.phase === "done"))
    await Promise.all([stopHost(hostA), stopHost(hostB)])
  })

  it("handles terminal and unknown results without duplicate dispatch and preserves unknown capacity", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const unknown = makeJob("p", "job-unknown", 1, { selection: { type: "agent", name: "unknown-agent" } })
    const success = makeJob("p", "job-success", 2, { selection: { type: "agent", name: "success-agent" } })
    const failed = makeJob("p", "job-failed", 3, { selection: { type: "agent", name: "fail-agent" } })
    seedDatabase(filename, "p", 3, [unknown, success, failed])
    const hostUnknown = startHost(root, {
      filename, project: "p", globalLimit: 3, concurrency: 3, claimMs: 5000,
      host: { harness: "opencode", instance: "host-unknown", role: "worker" }, capabilities: { agents: ["unknown-agent"] },
      behavior: { unknownJobs: ["job-unknown"] },
    })
    const hostOther = startHost(root, {
      filename, project: "p", globalLimit: 3, concurrency: 3, claimMs: 5000,
      host: { harness: "codex", instance: "host-other", role: "worker" }, capabilities: { agents: ["success-agent", "fail-agent"] },
      behavior: { failureJobs: ["job-failed"] },
    })
    await waitFor("all three dispatched", () => events(eventFile(root)).filter((item) => item.type === "side-effect").length === 3)
    finish(root, "job-success")
    await waitFor("success settled and failure terminal", () => {
      const jobs = readJobs(filename, "p", 3).jobs
      return jobs.find((job) => job.id === "job-success")?.phase === "done" &&
        jobs.find((job) => job.id === "job-failed")?.phase === "done"
    })
    await new Promise((resolve) => setTimeout(resolve, 250))
    const recorded = events(eventFile(root))
    expect(recorded.filter((item) => item.type === "side-effect" && item.jobID === "job-unknown")).toHaveLength(1)
    const state = readJobs(filename, "p", 3)
    expect(state.jobs.find((job) => job.id === "job-success")).toMatchObject({ phase: "done", outcome: "local" })
    expect(state.jobs.find((job) => job.id === "job-failed")).toMatchObject({ phase: "done", outcome: "failed" })
    expect(state.jobs.find((job) => job.id === "job-unknown")).toMatchObject({
      phase: "executing", reserved: true, health: { kind: "unknown", message: "Simulated provider state is unavailable" },
    })
    expect(state.capacity).toMatchObject({ used: 1, limit: 3 })
    await Promise.all([stopHost(hostUnknown), stopHost(hostOther)])
  })

  it("applies an authorized command once across competing coordinators with one source poll", async () => {
    const root = tempRoot()
    const filename = path.join(root, "v4.sqlite")
    const seeded = makeJob("p", "job-cmd", 1)
    const job = change(seeded, 2, {
      operationStartedAt: 100, operationGeneration: 2,
      health: { kind: "waiting", code: "review_window_renewed", message: "waiting" },
    })
    seedDatabase(filename, "p", 2, [job])
    const receipt = { id: "comment:cmd-1", action: "cancel" as const, actor: "maintainer", actorID: "1",
      at: 2_000, bodyHash: "hash", generation: job.operationGeneration }
    const source = {
      issues: [{ key: job.issue.key, state: "open" as const }],
      controls: [{ jobID: "job-cmd", action: "cancel" as const, id: receipt.id, receipt }],
    }
    const first = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, coordinator: true,
      host: { harness: "opencode", instance: "leader-one", role: "both" }, capabilities: { agents: [] }, source,
    })
    const second = startHost(root, {
      filename, project: "p", globalLimit: 2, concurrency: 2, coordinator: true,
      host: { harness: "opencode", instance: "leader-two", role: "both" }, capabilities: { agents: [] }, source,
    })
    await waitFor("command applied and acknowledged", () => {
      const list = events(eventFile(root))
      return list.some((item) => item.type === "ack" && item.id === receipt.id) ? list : undefined
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const recorded = events(eventFile(root))
    expect(recorded.filter((item) => item.type === "poll")).toHaveLength(1)
    expect(recorded.filter((item) => item.type === "ack" && item.id === receipt.id)).toHaveLength(1)
    const state = readJobs(filename, "p", 2)
    expect(state.jobs[0]?.controls.filter((id) => id === receipt.id)).toHaveLength(1)
    expect(state.jobs[0]?.commandReceipts?.filter((item) => item.id === receipt.id)).toHaveLength(1)
    await Promise.all([stopHost(first), stopHost(second)])
  })
})
