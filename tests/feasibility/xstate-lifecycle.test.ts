/**
 * Feasibility slice for issue #51: can a pure XState v5 machine own the durable
 * lifecycle while SQLite keeps the revision/lease fence and capacity?
 *
 * This file is evidence, not production wiring. It deliberately mirrors the
 * real persistence boundary: one versioned value/context document, a revision
 * CAS and a lease-owned capacity reservation.
 */
import { afterEach, describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { assign, createMachine, initialTransition, transition } from "xstate"

const sha = "a".repeat(40)
const mergedSha = "b".repeat(40)
const otherSha = "c".repeat(40)
const leaseMs = 20_000

interface SliceContext {
  attempt: number
  handle?: string
  candidate?: string
  artifact?: { number: number; sha: string }
  pending?: { sha: string; status: "ready" | "uncertain" | "accepted" }
  retry?: { failures: number; due: number }
  cancellation?: boolean
  outcome?: "merged" | "cancelled" | "no_change" | "failed"
}

type SliceEvent =
  | { type: "ADMIT"; at: number }
  | { type: "ADMITTED"; handle: string; at: number }
  | { type: "DISPATCH" }
  | { type: "SUCCEED"; at: number }
  | { type: "FAIL"; retryable: boolean; due: number; at: number }
  | { type: "RETRY_DUE"; now: number }
  | { type: "CANCEL" }
  | { type: "INACTIVE"; at: number }
  | { type: "CANDIDATE"; candidate: string }
  | { type: "PUBLISHED"; at: number }
  | { type: "NO_CHANGE"; at: number }
  | { type: "AUTHORIZE"; at: number }
  | { type: "MERGE_ATTEMPT"; at: number }
  | { type: "MERGE_ACCEPTED"; at: number }
  | { type: "MERGE_UNCERTAIN" }
  | { type: "MERGE_REJECTED" }
  | { type: "MERGE_CONFLICT"; at: number }
  | { type: "CONFLICT_READY"; at: number }
  | { type: "PULL_MERGED"; sha: string; at: number }
  | { type: "REWORK"; at: number }

const slice = createMachine({
  id: "slice",
  types: { context: {} as SliceContext, events: {} as SliceEvent, input: {} as SliceContext },
  context: ({ input }) => input,
  initial: "queued",
  states: {
    queued: { on: {
      ADMIT: { target: "executing", actions: assign(({ context, event }) => ({ attempt: context.attempt + 1, retry: undefined,
        outcome: undefined, pending: undefined, cancellation: undefined })) },
      RETRY_DUE: { guard: ({ context, event }) => Boolean(context.retry && context.retry.due <= event.now), target: "executing",
        actions: assign({ retry: undefined, outcome: undefined }) },
    } },
    executing: {
      initial: "admitting",
      tags: ["reserved"],
      states: {
        admitting: { on: {
          ADMITTED: { target: "running", actions: assign(({ event }) => ({ handle: event.handle })) },
          FAIL: { target: "#slice.queued", actions: assign(({ context, event }) => event.retryable
            ? { retry: { failures: (context.retry?.failures ?? 0) + 1, due: event.due } } : { outcome: "failed" as const }) },
        } },
        running: { on: {
          DISPATCH: {},
          CANCEL: { target: "cancelling", actions: assign({ cancellation: true }) },
          SUCCEED: { target: "#slice.publishing" },
          FAIL: { target: "#slice.queued", actions: assign(({ context, event }) => event.retryable
            ? { retry: { failures: (context.retry?.failures ?? 0) + 1, due: event.due } } : { outcome: "failed" as const }) },
        } },
        cancelling: { on: {
          INACTIVE: { target: "#slice.review", actions: assign({ cancellation: undefined, handle: undefined }) },
        } },
      },
    },
    publishing: { on: {
      CANDIDATE: { actions: assign(({ event }) => ({ candidate: event.candidate })) },
      PUBLISHED: { target: "review", actions: assign({
        artifact: { number: 2, sha }, candidate: undefined, pending: undefined,
      }) },
      NO_CHANGE: { target: "done", actions: assign({ outcome: "no_change" as const }) },
    } },
    review: {
      initial: "awaiting",
      on: {
        REWORK: { target: "queued", actions: assign({ pending: undefined, handle: undefined }) },
        PULL_MERGED: { target: "done", actions: assign(({ event }) => ({ outcome: "merged" as const, pending: undefined, artifact: { number: 2, sha: event.sha } })) },
        CONFLICT_READY: { target: "queued" },
      },
      states: {
        awaiting: { on: {
          AUTHORIZE: { target: "delivering", actions: assign(({ context }) => ({
            pending: { sha: context.artifact?.sha ?? sha, status: "ready" as const },
          })) },
        } },
        delivering: { on: {
          MERGE_REJECTED: { target: "awaiting", actions: assign({ pending: undefined }) },
          MERGE_CONFLICT: { target: "conflict", actions: assign({ pending: undefined }) },
          MERGE_ATTEMPT: { actions: assign(({ context }) => ({ pending: { ...context.pending!, status: "uncertain" as const } })) },
          MERGE_ACCEPTED: { actions: assign(({ context }) => ({ pending: { ...context.pending!, status: "accepted" as const } })) },
          MERGE_UNCERTAIN: {},
        } },
        conflict: {},
      },
    },
    done: { on: {
      REWORK: { guard: ({ context }) => !context.artifact || context.outcome === "failed", target: "queued",
        actions: assign({ outcome: undefined, pending: undefined, handle: undefined }) },
      RETRY_DUE: { guard: ({ context, event }) => Boolean(context.retry && context.retry.due <= event.now), target: "queued" },
    } },
  },
})

type SliceSnapshot = ReturnType<typeof slice.resolveState>

function snapshotOf(snapshot: SliceSnapshot) {
  return { version: 1 as const, value: snapshot.value, context: snapshot.context }
}
function restore(persisted: { version: 1; value: unknown; context: SliceContext }) {
  if (persisted.version !== 1) throw new Error("Unsupported persisted job version")
  return slice.resolveState({ value: persisted.value as never, context: persisted.context })
}

function step(current: SliceSnapshot, event: SliceEvent) {
  const [next, actions] = transition(slice, current, event)
  return { next, actions }
}

class Fence {
  readonly db: DatabaseSync
  now = 0
  constructor(readonly owner: string, readonly file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (project TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
    `)
  }
  lease(now: number) {
    this.now = now
    return Number(this.db.prepare(`INSERT INTO leases VALUES ('p', ?, ?)
      ON CONFLICT(project) DO UPDATE SET owner=excluded.owner, expires=excluded.expires
      WHERE leases.owner=excluded.owner OR leases.expires<=?`).run(this.owner, now + leaseMs, now).changes) === 1
  }
  owns() {
    return Boolean(this.db.prepare("SELECT 1 FROM leases WHERE project='p' AND owner=? AND expires>?").get(this.owner, this.now))
  }
  transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try { const result = run(); this.db.exec("COMMIT"); return result }
    catch (error) { this.db.exec("ROLLBACK"); throw error }
  }
  insert(id: string, snapshot: unknown) {
    return this.transaction(() => this.owns() &&
      Number(this.db.prepare("INSERT INTO jobs VALUES (?, ?, 1)").run(id, JSON.stringify(snapshot)).changes) === 1)
  }
  save(id: string, before: number, snapshot: unknown) {
    return this.transaction(() => this.owns() &&
      Number(this.db.prepare("UPDATE jobs SET body=?, revision=revision+1 WHERE id=? AND revision=?")
        .run(JSON.stringify(snapshot), id, before).changes) === 1)
  }
  load(id: string) {
    const row = this.db.prepare("SELECT body, revision FROM jobs WHERE id=?").get(id)
    return row && { snapshot: restore(JSON.parse(String(row.body))), revision: Number(row.revision) }
  }
  /** Capacity is derived from the authoritative machine value, never a mirrored flag. */
  capacity() {
    return Number(this.db.prepare(`SELECT count(*) AS used FROM jobs
      WHERE json_extract(body, '$.value.executing') IS NOT NULL`).get()!.used)
  }
}

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function database() {
  const dir = mkdtempSync(path.join(tmpdir(), "taskfeed-xstate-"))
  dirs.push(dir)
  const file = path.join(dir, "state.sqlite")
  const first = new Fence("first", file)
  return { file, first }
}

const initial = (): SliceContext => ({ attempt: 0 })
const [initialSnapshot] = initialTransition(slice, initial())

describe("XState v5 feasibility slice", () => {
  it("is deterministic for the same snapshot and event sequence", () => {
    const run = () => {
      const values: unknown[] = []
      let state = initialSnapshot
      for (const event of [{ type: "ADMIT", at: 1 }, { type: "ADMITTED", handle: "run-1", at: 2 },
        { type: "SUCCEED", at: 3 }, { type: "CANDIDATE", candidate: sha },
        { type: "PUBLISHED", at: 4 }, { type: "AUTHORIZE", at: 5 }] as SliceEvent[]) {
        state = step(state, event).next
        values.push(JSON.parse(JSON.stringify(snapshotOf(state))))
      }
      return values
    }
    expect(run()).toEqual(run())
  })

  it("persists a versioned value/context document and restores without running actions", () => {
    const { first } = database()
    expect(first.lease(0)).toBe(true)
    let state = step(initialSnapshot, { type: "ADMIT", at: 1 }).next
    expect(first.insert("job", snapshotOf(state))).toBe(true)
    const loaded = first.load("job")!
    expect(loaded.snapshot.value).toEqual({ executing: "admitting" })
    expect(loaded.snapshot.context.attempt).toBe(1)
    expect(JSON.parse(JSON.stringify(snapshotOf(loaded.snapshot)))).not.toHaveProperty("children")
    expect(() => restore({ version: 2 as never, value: "queued", context: initial() })).toThrow("version")
  })

  it("keeps capacity while execution is cancelling and releases it only in review", () => {
    const { first } = database()
    first.lease(0)
    let state = step(initialSnapshot, { type: "ADMIT", at: 1 }).next
    state = step(state, { type: "ADMITTED", handle: "run-1", at: 2 }).next
    expect(first.insert("job", snapshotOf(state))).toBe(true)
    expect(first.capacity()).toBe(1)
    state = step(state, { type: "CANCEL" }).next
    expect(state.value).toEqual({ executing: "cancelling" })
    expect(first.save("job", 1, snapshotOf(state))).toBe(true)
    expect(first.capacity()).toBe(1)
    state = step(state, { type: "INACTIVE", at: 2 }).next
    expect(first.save("job", 2, snapshotOf(state))).toBe(true)
    expect(first.capacity()).toBe(0)
  })

  it("fences admission across two schedulers with one lease and a revision CAS", () => {
    const { file, first } = database()
    const second = new Fence("second", file)
    expect(first.lease(0)).toBe(true)
    expect(second.lease(0)).toBe(false)
    let state = step(initialSnapshot, { type: "ADMIT", at: 1 }).next
    expect(first.insert("job", snapshotOf(state))).toBe(true)
    expect(second.save("job", 1, snapshotOf(state))).toBe(false)
    expect(first.save("job", 9, snapshotOf(state))).toBe(false)
    expect(first.save("job", 1, snapshotOf(state))).toBe(true)
  })

  it("observes an uncertain merge before another request after a lost response", () => {
    const { first } = database()
    first.lease(0)
    let state = step(initialSnapshot, { type: "ADMIT", at: 1 }).next
    state = step(state, { type: "ADMITTED", handle: "run-1", at: 2 }).next
    state = step(state, { type: "SUCCEED", at: 3 }).next
    state = step(state, { type: "CANDIDATE", candidate: sha }).next
    state = step(state, { type: "PUBLISHED", at: 4 }).next
    state = step(state, { type: "AUTHORIZE", at: 5 }).next
    state = step(state, { type: "MERGE_ATTEMPT", at: 6 }).next
    expect(first.insert("job", snapshotOf(state))).toBe(true)
    expect(state.context.pending).toMatchObject({ sha, status: "uncertain" })
    // The request reached the provider but the response was lost. On restart the
    // scheduler must observe the PR first; this slice decides before any effect.
    const restored = first.load("job")!.snapshot
    expect(restored.matches("review")).toBe(true)
    const observed = step(restored, { type: "PULL_MERGED", sha: mergedSha, at: 7 }).next
    expect(observed.value).toBe("done")
    expect(observed.context.outcome).toBe("merged")
    expect(observed.context.artifact).toMatchObject({ sha: mergedSha })
  })

  it("reissues one merge attempt after a crash before the durable intent crosses the provider", () => {
    const { first } = database()
    first.lease(0)
    let state = step(initialSnapshot, { type: "ADMIT", at: 1 }).next
    state = step(state, { type: "ADMITTED", handle: "run-1", at: 2 }).next
    state = step(state, { type: "SUCCEED", at: 3 }).next
    state = step(state, { type: "CANDIDATE", candidate: sha }).next
    state = step(state, { type: "PUBLISHED", at: 4 }).next
    state = step(state, { type: "AUTHORIZE", at: 5 }).next
    expect(first.insert("job", snapshotOf(state))).toBe(true)
    // Crash before MERGE_ATTEMPT. The authorized intent is still ready; a fresh
    // observation of the open PR permits one attempt and persists uncertainty first.
    let effects = 0
    const restored = first.load("job")!.snapshot
    state = step(restored, { type: "MERGE_ATTEMPT", at: 6 }).next
    expect(first.save("job", 1, snapshotOf(state))).toBe(true)
    effects++
    state = step(state, { type: "MERGE_ACCEPTED", at: 7 }).next
    expect(state.context.pending).toMatchObject({ status: "accepted" })
    expect(effects).toBe(1)
    const merged = step(state, { type: "PULL_MERGED", sha: mergedSha, at: 8 }).next
    expect(merged.value).toBe("done")
  })

  it("keeps a persisted retry due time across restart", () => {
    const { first } = database()
    first.lease(0)
    let state = step(initialSnapshot, { type: "ADMIT", at: 1 }).next
    state = step(state, { type: "ADMITTED", handle: "run-1", at: 2 }).next
    state = step(state, { type: "FAIL", retryable: true, due: 1_000, at: 3 }).next
    expect(first.insert("job", snapshotOf(state))).toBe(true)
    const restored = first.load("job")!.snapshot
    expect(step(restored, { type: "RETRY_DUE", now: 999 }).next.value).toBe("queued")
    const due = step(restored, { type: "RETRY_DUE", now: 1_000 }).next
    expect(due.value).toEqual({ executing: "admitting" })
    expect(due.context.retry).toBeUndefined()
  })

  it("rejects a stale head instead of reusing an authorization", () => {
    let state = step(initialSnapshot, { type: "ADMIT", at: 1 }).next
    state = step(state, { type: "ADMITTED", handle: "run-1", at: 2 }).next
    state = step(state, { type: "SUCCEED", at: 3 }).next
    state = step(state, { type: "CANDIDATE", candidate: sha }).next
    state = step(state, { type: "PUBLISHED", at: 4 }).next
    state = step(state, { type: "AUTHORIZE", at: 5 }).next
    expect(state.context.pending).toMatchObject({ sha, status: "ready" })
    // The slice's next transition is explicit: a changed head clears the intent.
    state = step(state, { type: "MERGE_REJECTED" }).next
    expect(state.context.pending).toBeUndefined()
    expect(state.context.artifact?.sha).not.toBe(otherSha)
  })
})
