import { afterEach, describe, expect, it, vi } from "vitest"
import type { OpenCodeClient } from "@opencode/client/promise"
import {
  hasNativeProjectDiscovery,
  nativeProjectCapabilities,
  resolveCurrentProject,
} from "../../src/client/projects.js"
import { createProjectLive, PROJECT_EVENT_DEBOUNCE_MS, PROJECT_POLL_MS } from "../../src/client/project-live.js"
import {
  ProjectBoardController,
  projectBoardActionable,
  projectBoardMutable,
  type ProjectBoardState,
} from "../../src/client/project-board.js"
import { TaskfeedDashboardController } from "../../src/client/dashboard.js"
import type { TaskfeedActionUI } from "../../src/gui/actions.js"
import { createProjectBoardActions } from "../../src/gui/project-actions.js"
import { JobViewSchema, type JobView, type TaskfeedSnapshot } from "../../src/ui/contracts.js"
import { projectOverview } from "../../src/runtime/overview.js"

function jobView(jobID: string, issueNumber: number): JobView {
  return JobViewSchema.parse({
    jobID,
    task: {
      source: "github",
      repository: "owner/repo",
      issueNumber,
      issueURL: `https://github.com/owner/repo/issues/${issueNumber}`,
      title: `Issue ${issueNumber}`,
    },
    status: "queued",
    revision: 1,
    attempts: 0,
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
    blocker: null,
    queueReason: null,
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
            if (property === "getProjectOverview") return vi.fn(async () => projectOverview(value))
            if (property === "getGlobalCapacity") return vi.fn(async () => ({ limit: 1, used: 0, ambiguous: 0 }))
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

  it("reads the current project overview on a reduced host", async () => {
    const host = reducedHost(snapshot({ id: "project-1", canonical: "/repo" }))
    const states: Array<{ error: string | null; loading: boolean; projects: number; jobs: number }> = []
    const controller = new TaskfeedDashboardController({
      client: host.client,
      anchorDirectory: () => "/repo",
      onState: (state) => states.push({
        error: state.error,
        loading: state.loading,
        projects: state.model.projects.length,
        jobs: state.model.jobs.length,
      }),
    })
    controller.start()
    await vi.waitFor(() => expect(states.at(-1)?.loading).toBe(false))
    expect(states.at(-1)).toMatchObject({ projects: 1, jobs: 0, error: null })
    controller.dispose()
  })
})

/** Reduced Mobile-style host whose Taskfeed snapshot read can change between calls. */
function boardHost(read: () => Promise<TaskfeedSnapshot>) {
  const getSnapshot = vi.fn((_input: unknown, _options?: { location?: { directory?: string } }) => read())
  return { client: { rpc: () => ({ getSnapshot }) } as unknown as OpenCodeClient, getSnapshot }
}

function boardController(input: {
  server: () => { connected: boolean; client: OpenCodeClient } | undefined
  onState: (state: ProjectBoardState) => void
  onSnapshot: (snapshot: TaskfeedSnapshot) => void
}) {
  return new ProjectBoardController({
    server: input.server,
    anchorDirectory: () => "/repo/.worktrees/issue-33",
    showAll: () => false,
    onState: input.onState,
    onSnapshot: input.onSnapshot,
  })
}

describe("current project board freshness", () => {
  it("keeps a failed board readable but read-only and restores controls only after a validated read", async () => {
    const projectA = { id: "project-1", canonical: "/repo" }
    let read: () => Promise<TaskfeedSnapshot> = async () =>
      snapshot({ ...projectA, jobs: [jobView("job-1", 33)] })
    const first = boardHost(() => read())
    let server: { connected: boolean; client: OpenCodeClient } | undefined = {
      connected: true,
      client: first.client,
    }
    const states: ProjectBoardState[] = []
    const applied: string[][] = []
    const controller = boardController({
      server: () => server,
      onState: (state) => states.push(state),
      onSnapshot: (next) => applied.push(next.jobs.map((job) => job.jobID)),
    })

    await controller.load(projectA)
    expect(states.at(-1)?.stale).toBe(false)
    expect(projectBoardMutable(states.at(-1)!, { connected: true, client: first.client })).toBe(true)
    expect(applied).toEqual([["job-1"]])

    // The Mobile host keeps connected:true while its RPC transport fails.
    read = async () => { throw new Error("transport unavailable") }
    await controller.load(projectA)
    const failed = states.at(-1)!
    expect(failed.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-1"])
    expect(failed.stale).toBe(true)
    expect(failed.error).toContain("transport unavailable")
    expect(projectBoardMutable(failed, { connected: true, client: first.client })).toBe(false)
    expect(projectBoardActionable(failed, projectA, { connected: true, client: first.client })).toBe(false)

    // A snapshot for another project is rejected the same way.
    read = async () => snapshot({ id: "project-2", canonical: "/repo-b", jobs: [jobView("job-2", 44)] })
    await controller.load(projectA)
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-1"])
    expect(states.at(-1)?.stale).toBe(true)
    expect(projectBoardActionable(states.at(-1)!, projectA, { connected: true, client: first.client })).toBe(false)

    // Reconnecting with a new client restores controls only after a validated read.
    const second = boardHost(async () => snapshot({ ...projectA, jobs: [jobView("job-3", 55)] }))
    server = { connected: true, client: second.client }
    await controller.load(projectA)
    const restored = states.at(-1)!
    expect(restored.stale).toBe(false)
    expect(restored.error).toBeUndefined()
    expect(restored.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-3"])
    expect(projectBoardMutable(restored, { connected: true, client: second.client })).toBe(true)
    expect(projectBoardActionable(restored, projectA, { connected: true, client: second.client })).toBe(true)
    expect(projectBoardActionable(restored, { id: "project-2", canonical: "/repo-b" }, { connected: true, client: second.client })).toBe(false)
    expect(applied).toEqual([["job-1"], ["job-3"]])
    controller.dispose()
  })

  it("keeps the board readable but read-only while the server is disconnected", async () => {
    const projectA = { id: "project-1", canonical: "/repo" }
    const host = boardHost(async () => snapshot({ ...projectA, jobs: [jobView("job-1", 33)] }))
    let connected = true
    const server = () => ({ connected, client: host.client })
    const states: ProjectBoardState[] = []
    const controller = boardController({
      server,
      onState: (state) => states.push(state),
      onSnapshot: () => {},
    })
    await controller.load(projectA)

    connected = false
    controller.disconnected()
    const offline = states.at(-1)!
    expect(offline.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-1"])
    expect(offline.stale).toBe(true)
    expect(offline.error).toContain("disconnected")
    expect(projectBoardMutable(offline, { connected: false, client: host.client })).toBe(false)

    connected = true
    await controller.load(projectA)
    expect(states.at(-1)?.stale).toBe(false)
    expect(projectBoardMutable(states.at(-1)!, { connected: true, client: host.client })).toBe(true)
    controller.dispose()
  })

  it("ignores a deferred response from a prior session when the project switches", async () => {    const projectA = { id: "project-1", canonical: "/repo" }
    const projectB = { id: "project-2", canonical: "/repo-b" }
    let resolveOld!: (value: TaskfeedSnapshot) => void
    const oldRead = new Promise<TaskfeedSnapshot>((resolve) => { resolveOld = resolve })
    let read: () => Promise<TaskfeedSnapshot> = () => oldRead
    const host = boardHost(() => read())
    const server = { connected: true, client: host.client }
    const states: ProjectBoardState[] = []
    const controller = boardController({
      server: () => server,
      onState: (state) => states.push(state),
      onSnapshot: () => {},
    })

    const pending = controller.load(undefined)
    read = async () => snapshot({ ...projectB, jobs: [jobView("job-b", 44)] })
    await controller.load(projectB)
    expect(states.at(-1)?.project).toEqual(projectB)

    resolveOld(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    await pending
    const active = states.at(-1)!
    expect(active.project).toEqual(projectB)
    expect(active.snapshot?.project.id).toBe(projectB.id)
    expect(active.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-b"])
    expect(states.some((state) => state.snapshot?.project.id === projectA.id)).toBe(false)
    expect(projectBoardActionable(active, projectA, { connected: true, client: host.client })).toBe(false)
    expect(projectBoardMutable(active, { connected: true, client: host.client })).toBe(true)
    controller.dispose()
  })
})

function actionHost() {
  const rpc = {
    events: { on: () => () => {}, subscribe: async function* empty() {} },
    getSnapshot: vi.fn(async (): Promise<TaskfeedSnapshot> => { throw new Error("not scripted") }),
    cancel: vi.fn(async (): Promise<TaskfeedSnapshot> => { throw new Error("not scripted") }),
    retry: vi.fn(async (): Promise<TaskfeedSnapshot> => { throw new Error("not scripted") }),
  }
  return { client: { rpc: () => rpc } as unknown as OpenCodeClient, rpc }
}

function testUI(overrides: Partial<TaskfeedActionUI> = {}): TaskfeedActionUI {
  return {
    confirm: async () => true,
    alert: async () => undefined,
    prompt: async () => undefined,
    select: async () => undefined,
    toast: () => undefined,
    ...overrides,
  }
}

describe("origin-bound project actions", () => {
  const projectA = { id: "project-1", canonical: "/repo" }

  it("does not send a cancel confirmed after the project validated on a replaced server", async () => {
    const hostA = actionHost()
    const hostB = actionHost()
    hostA.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    hostB.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-b", 44)] }))
    let server: { connected: boolean; client: OpenCodeClient } | undefined = { connected: true, client: hostA.client }
    const states: ProjectBoardState[] = []
    const applied: TaskfeedSnapshot[] = []
    const controller = boardController({
      server: () => server,
      onState: (state) => states.push(state),
      onSnapshot: (next) => applied.push(next),
    })
    await controller.load(projectA)

    let answer!: (value: boolean) => void
    const confirmed = new Promise<boolean>((resolve) => { answer = resolve })
    const actionsA = createProjectBoardActions({
      board: controller,
      ui: testUI({ confirm: () => confirmed }),
      onSnapshot: (next) => applied.push(next),
    })!
    const pending = actionsA.cancel(jobView("job-a", 33))

    server = { connected: true, client: hostB.client }
    await controller.load(projectA)
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-b"])

    answer(true)
    await pending
    expect(hostA.rpc.cancel).not.toHaveBeenCalled()
    expect(hostB.rpc.cancel).not.toHaveBeenCalled()
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-b"])

    hostB.rpc.cancel.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-b", 44)] }))
    const actionsB = createProjectBoardActions({
      board: controller,
      ui: testUI(),
      onSnapshot: (next) => applied.push(next),
    })!
    await actionsB.cancel(jobView("job-b", 44))
    expect(hostB.rpc.cancel).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it("drops an in-flight action snapshot that resolves after the project validated on a replaced server", async () => {
    const hostA = actionHost()
    const hostB = actionHost()
    hostA.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    hostB.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-b", 44)] }))
    let server: { connected: boolean; client: OpenCodeClient } | undefined = { connected: true, client: hostA.client }
    const states: ProjectBoardState[] = []
    const applied: TaskfeedSnapshot[] = []
    const controller = boardController({
      server: () => server,
      onState: (state) => states.push(state),
      onSnapshot: (next) => applied.push(next),
    })
    await controller.load(projectA)

    let resolveRetry!: (value: TaskfeedSnapshot) => void
    hostA.rpc.retry.mockImplementation(() => new Promise((resolve) => { resolveRetry = resolve }))
    const actionsA = createProjectBoardActions({
      board: controller,
      ui: testUI(),
      onSnapshot: (next) => applied.push(next),
    })!
    const pending = actionsA.retry(jobView("job-a", 33))
    await Promise.resolve()
    expect(hostA.rpc.retry).toHaveBeenCalledOnce()

    server = { connected: true, client: hostB.client }
    await controller.load(projectA)
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-b"])

    resolveRetry(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    await pending
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-b"])
    expect(applied.at(-1)?.jobs.map((job) => job.jobID)).toEqual(["job-b"])

    hostB.rpc.retry.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-b", 44), jobView("job-c", 55)] }))
    const actionsB = createProjectBoardActions({
      board: controller,
      ui: testUI(),
      onSnapshot: (next) => applied.push(next),
    })!
    await actionsB.retry(jobView("job-b", 44))
    expect(hostB.rpc.retry).toHaveBeenCalledOnce()
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-b", "job-c"])
    controller.dispose()
  })

  it("does not send a cancel confirmed after its board was disposed", async () => {
    const host = actionHost()
    host.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    const server = { connected: true, client: host.client }
    const states: ProjectBoardState[] = []
    const controller = boardController({
      server: () => server,
      onState: (state) => states.push(state),
      onSnapshot: () => {},
    })
    await controller.load(projectA)

    let answer!: (value: boolean) => void
    const confirmed = new Promise<boolean>((resolve) => { answer = resolve })
    const actions = createProjectBoardActions({
      board: controller,
      ui: testUI({ confirm: () => confirmed }),
      onSnapshot: () => {},
    })!
    const pending = actions.cancel(jobView("job-a", 33))

    controller.dispose()
    answer(true)
    await pending
    expect(host.rpc.cancel).not.toHaveBeenCalled()
    expect(createProjectBoardActions({ board: controller, ui: testUI(), onSnapshot: () => {} })).toBeUndefined()
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-a"])
  })

  it("does not send a cancel confirmed after leaving and returning to the same project", async () => {
    const host = actionHost()
    host.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    const server = { connected: true, client: host.client }
    const states: ProjectBoardState[] = []
    const applied: TaskfeedSnapshot[] = []
    const controller = boardController({
      server: () => server,
      onState: (state) => states.push(state),
      onSnapshot: (next) => applied.push(next),
    })
    await controller.load(projectA)

    let answer!: (value: boolean) => void
    const confirmed = new Promise<boolean>((resolve) => { answer = resolve })
    const actionsA = createProjectBoardActions({
      board: controller,
      ui: testUI({ confirm: () => confirmed }),
      onSnapshot: (next) => applied.push(next),
    })!
    const pending = actionsA.cancel(jobView("job-a", 33))

    controller.reset()
    await controller.load(projectA)
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-a"])

    answer(true)
    await pending
    expect(host.rpc.cancel).not.toHaveBeenCalled()
    expect(states.at(-1)?.snapshot?.jobs.map((job) => job.jobID)).toEqual(["job-a"])

    host.rpc.cancel.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    const actionsB = createProjectBoardActions({
      board: controller,
      ui: testUI(),
      onSnapshot: (next) => applied.push(next),
    })!
    expect(actionsB).toBeDefined()
    await actionsB.cancel(jobView("job-a", 33))
    expect(host.rpc.cancel).toHaveBeenCalledOnce()
    expect(applied.at(-1)?.project.id).toBe(projectA.id)
    controller.dispose()
  })

  it("keeps a current scope across a routine refresh but invalidates it across a project switch", async () => {
    const projectB = { id: "project-2", canonical: "/repo-b" }
    const host = actionHost()
    host.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    const server = { connected: true, client: host.client }
    const controller = boardController({
      server: () => server,
      onState: () => {},
      onSnapshot: () => {},
    })
    await controller.load(projectA)
    const scope = controller.scope()!
    expect(scope.actionable()).toBe(true)

    await controller.load(projectA)
    expect(scope.actionable()).toBe(true)

    host.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectB, jobs: [jobView("job-b", 44)] }))
    await controller.load(projectB)
    host.rpc.getSnapshot.mockResolvedValue(snapshot({ ...projectA, jobs: [jobView("job-a", 33)] }))
    await controller.load(projectA)
    expect(scope.actionable()).toBe(false)
    expect(controller.scope()?.actionable()).toBe(true)
    controller.dispose()
  })
})
