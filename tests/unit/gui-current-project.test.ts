import { afterEach, describe, expect, it, vi } from "vitest"
import type { OpenCodeClient } from "@opencode/client/promise"
import {
  hasNativeProjectDiscovery,
  nativeProjectCapabilities,
  resolveCurrentProject,
} from "../../src/client/projects.js"
import { createProjectLive, PROJECT_EVENT_DEBOUNCE_MS, PROJECT_POLL_MS } from "../../src/client/project-live.js"
import { TaskfeedDashboardController } from "../../src/client/dashboard.js"
import { JobViewSchema, type JobView, type TaskfeedSnapshot } from "../../src/core/types.js"

function jobView(jobID: string, issueNumber: number): JobView {
  return JobViewSchema.parse({
    jobID,
    task: {
      source: "github",
      repository: "owner/repo",
      issueNumber,
      issueURL: `https://github.com/owner/repo/issues/${issueNumber}`,
      title: `Issue ${issueNumber}`,
      bodyHash: "hash",
      enqueuedBy: "owner",
      enqueuedAt: 1,
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
    status: "queued",
    revision: 1,
    attempts: 0,
    feedbackIterations: 0,
    execution: { type: "agent", name: "default" },
    branch: null,
    commitSHA: null,
    pullRequestURL: null,
    pullRequestNumber: null,
    publication: null,
    sessionID: null,
    runID: null,
    workspaceDirectory: null,
    capacity: null,
    gate: null,
    pendingDecision: null,
    blocker: null,
    cancellation: null,
    queueReason: null,
    labels: [],
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    completedAt: null,
    lastError: null,
  })
}

function snapshot(input: { id: string; canonical: string; directory?: string; jobs?: JobView[] }): TaskfeedSnapshot {
  return {
    plugin: { name: "taskfeed", version: "0.0.0" },
    project: { id: input.id, canonical: input.canonical, directory: input.directory ?? input.canonical },
    config: {
      status: "valid",
      path: `${input.canonical}/.taskfeed.yaml`,
      repository: "owner/repo",
      execution: null,
      error: null,
    },
    scheduler: {
      enabled: true,
      paused: false,
      leader: false,
      ready: true,
      concurrency: 1,
      running: 0,
      globalUsed: 0,
      globalLimit: 1,
      globalAmbiguous: 0,
      capacityAvailable: true,
      pollIntervalSeconds: 30,
      lastPollAt: null,
      lastSuccessfulPollAt: null,
      lastError: null,
    },
    jobs: input.jobs ?? [],
    controls: [],
    warnings: [],
  }
}

/** Mirrors the reduced Mobile host: RPC and session methods only, no location/project/worktree/plugin. */
function reducedHost(value: TaskfeedSnapshot) {
  const getSnapshot = vi.fn(async (_input: unknown, options?: { location?: { directory?: string } }) => {
    directories.push(options?.location?.directory)
    return value
  })
  const directories: Array<string | undefined> = []
  const client = {
    rpc: () =>
      new Proxy(
        {},
        {
          get(_target, property) {
            if (property === "events") return { on: () => () => {}, subscribe: async function* empty() {} }
            if (property === "getSnapshot") return getSnapshot
            return () => Promise.reject(new Error(`unsupported rpc method ${String(property)}`))
          },
        },
      ),
    session: {
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        projectID: value.project.id,
        location: { directory: value.project.canonical },
      })),
      list: vi.fn(async () => []),
    },
  } as unknown as OpenCodeClient
  return { client, getSnapshot, directories }
}

/** Mutable reduced host whose change subscription returns a disposer but never emits. */
function mutableReducedHost(state: { value: TaskfeedSnapshot }) {
  const directories: Array<string | undefined> = []
  const getSnapshot = vi.fn(async (_input: unknown, options?: { location?: { directory?: string } }) => {
    directories.push(options?.location?.directory)
    return state.value
  })
  const on = vi.fn((_name: string, _handler: () => void) => () => {})
  const client = {
    rpc: () => ({ events: { on, subscribe: async function* empty() {} }, getSnapshot }),
    session: {
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        projectID: state.value.project.id,
        location: { directory: state.value.project.canonical },
      })),
      list: vi.fn(async () => []),
    },
  } as unknown as OpenCodeClient
  return {
    client,
    getSnapshot,
    directories,
    on,
    subscribeChanged: (handler: () => void) => on("changed", handler),
  }
}

function desktopHost() {
  return {
    rpc: () => ({ events: { on: () => () => {} } }),
    location: { get: vi.fn(), reload: vi.fn() },
    project: { list: vi.fn() },
    worktree: { list: vi.fn() },
    plugin: { list: vi.fn(), gui: vi.fn(), check: vi.fn(), update: vi.fn() },
  } as unknown as OpenCodeClient
}

afterEach(() => vi.useRealTimers())

describe("reduced host project resolution", () => {
  it("detects a reduced host without native project namespaces", () => {
    const host = reducedHost(snapshot({ id: "project-1", canonical: "/repo" }))
    expect(nativeProjectCapabilities(host.client)).toEqual({
      location: false,
      project: false,
      worktree: false,
      plugin: false,
    })
    expect(hasNativeProjectDiscovery(host.client)).toBe(false)
    expect(hasNativeProjectDiscovery(desktopHost())).toBe(true)
  })

  it("reads the canonical project from Taskfeed RPC at the worktree session directory", async () => {
    const host = reducedHost(snapshot({ id: "project-1", canonical: "/repo" }))
    const result = await resolveCurrentProject({
      client: host.client,
      directory: "/repo/.worktrees/issue-33",
      signal: new AbortController().signal,
    })
    expect(result.project).toEqual({ id: "project-1", canonical: "/repo" })
    expect(host.getSnapshot).toHaveBeenCalledOnce()
    expect(host.directories).toEqual(["/repo/.worktrees/issue-33"])
  })

  it("rejects a snapshot project that is not an absolute safe identity", async () => {
    const host = reducedHost(snapshot({ id: "project-1", canonical: "relative/path" }))
    await expect(
      resolveCurrentProject({
        client: host.client,
        directory: "/repo",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow()
  })

  it("polls a silent reduced-host subscription and follows a project switch without touching the old board", async () => {
    vi.useFakeTimers()
    const firstState = { value: snapshot({ id: "project-1", canonical: "/repo" }) }
    const first = mutableReducedHost(firstState)
    let board: TaskfeedSnapshot | undefined
    const read = () =>
      resolveCurrentProject({
        client: first.client,
        directory: "/repo/.worktrees/issue-33",
        signal: new AbortController().signal,
      }).then((result) => { board = result.snapshot })
    await read()
    expect(board?.jobs).toEqual([])

    const live = createProjectLive({
      reduced: !hasNativeProjectDiscovery(first.client),
      refresh: () => void read(),
      subscribeChanged: first.subscribeChanged,
      subscribeConnected: () => { throw new Error("reconnect events unsupported") },
    })
    expect(live.polling).toBe(true)
    expect(first.on).toHaveBeenCalledOnce()

    firstState.value = snapshot({ id: "project-1", canonical: "/repo", jobs: [jobView("job-1", 33)] })
    await vi.advanceTimersByTimeAsync(PROJECT_POLL_MS)
    expect(board?.project.id).toBe("project-1")
    expect(board?.jobs.map((job) => job.jobID)).toEqual(["job-1"])
    expect(first.directories.at(-1)).toBe("/repo/.worktrees/issue-33")

    live.dispose()

    const secondState = { value: snapshot({ id: "project-2", canonical: "/repo-b" }) }
    const second = mutableReducedHost(secondState)
    let secondBoard: TaskfeedSnapshot | undefined
    const readSecond = () =>
      resolveCurrentProject({
        client: second.client,
        directory: "/repo-b",
        signal: new AbortController().signal,
      }).then((result) => { secondBoard = result.snapshot })
    await readSecond()
    const secondLive = createProjectLive({
      reduced: !hasNativeProjectDiscovery(second.client),
      refresh: () => void readSecond(),
      subscribeChanged: second.subscribeChanged,
    })
    const firstReads = first.getSnapshot.mock.calls.length
    secondState.value = snapshot({ id: "project-2", canonical: "/repo-b", jobs: [jobView("job-2", 44)] })
    await vi.advanceTimersByTimeAsync(PROJECT_POLL_MS)
    expect(secondBoard?.project.id).toBe("project-2")
    expect(secondBoard?.jobs.map((job) => job.jobID)).toEqual(["job-2"])
    expect(first.getSnapshot.mock.calls.length).toBe(firstReads)
    secondLive.dispose()
  })

  it("falls back to polling when the host rejects event subscriptions", () => {
    vi.useFakeTimers()
    const refresh = vi.fn()
    const live = createProjectLive({
      reduced: false,
      refresh,
      subscribeChanged: () => { throw new Error("events unsupported") },
    })
    expect(live.polling).toBe(true)
    vi.advanceTimersByTime(PROJECT_POLL_MS)
    expect(refresh).toHaveBeenCalledOnce()
    live.dispose()
  })

  it("keeps full hosts on coalesced live events without polling", () => {
    vi.useFakeTimers()
    let onChange: (() => void) | undefined
    const refresh = vi.fn()
    const live = createProjectLive({
      reduced: false,
      refresh,
      subscribeChanged: (handler) => { onChange = handler; return () => {} },
      subscribeConnected: () => () => {},
    })
    expect(live.polling).toBe(false)
    onChange?.()
    onChange?.()
    onChange?.()
    vi.advanceTimersByTime(PROJECT_EVENT_DEBOUNCE_MS)
    expect(refresh).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(PROJECT_POLL_MS * 2)
    expect(refresh).toHaveBeenCalledOnce()
    live.dispose()
  })

  it("stops reduced-host polling while hidden and never after disposal", () => {
    vi.useFakeTimers()
    let hidden = true
    const refresh = vi.fn()
    const live = createProjectLive({
      reduced: true,
      refresh,
      isHidden: () => hidden,
      subscribeChanged: () => () => {},
    })
    vi.advanceTimersByTime(PROJECT_POLL_MS * 2)
    expect(refresh).not.toHaveBeenCalled()
    hidden = false
    vi.advanceTimersByTime(PROJECT_POLL_MS)
    expect(refresh).toHaveBeenCalledOnce()
    live.dispose()
    vi.advanceTimersByTime(PROJECT_POLL_MS * 2)
    expect(refresh).toHaveBeenCalledOnce()
  })

  it("keeps the dashboard controller truthful and alive on a reduced host", async () => {
    const host = reducedHost(snapshot({ id: "project-1", canonical: "/repo" }))
    const states: Array<{ error: string | null; loading: boolean; projects: number }> = []
    const controller = new TaskfeedDashboardController({
      client: host.client,
      anchorDirectory: () => "/repo",
      onState: (state) => states.push({ error: state.error, loading: state.loading, projects: state.model.projects.length }),
    })
    controller.start()
    await vi.waitFor(() => expect(states.at(-1)?.loading).toBe(false))
    expect(states.at(-1)?.projects).toBe(0)
    expect(states.at(-1)?.error).toBeTruthy()
    controller.dispose()
  })
})
