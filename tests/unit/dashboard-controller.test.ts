import { describe, expect, it, vi } from "vitest"
import type { OpenCodeClient } from "@opencode/client/promise"
import { TaskfeedDashboardController, type DashboardState } from "../../src/client/dashboard.js"
import { readSyncedProjectList } from "../../src/client/projects.js"
import { PROJECT_EVENT_DEBOUNCE_MS } from "../../src/client/project-live.js"
import type { ProjectJob, ProjectOverview } from "../../src/project-contract.js"

function job(id: string, canonical: string): ProjectJob {
  return {
    project: { id, canonical },
    jobID: "shared",
    status: id === "a" ? "queued" : "running",
    priority: "normal",
    execution: { type: "agent", name: "build" },
    attempts: 1,
    sessionID: null,
    runID: null,
    workspaceDirectory: null,
    pullRequestURL: null,
    pullRequestNumber: null,

    blocker: null,
    lastError: null,
    queueReason: null,
    updatedAt: 1,
    task: {
      repository: `owner/${id}`,
      issueNumber: 1,
      issueURL: `https://github.com/owner/${id}/issues/1`,
      title: "Same issue number",
    },
  }
}

function overview(id: string, canonical: string): ProjectOverview {
  return {
    project: { id, canonical },
    config: { status: "valid", path: `${canonical}/.taskfeed.yaml`, repository: `owner/${id}`, execution: null, error: null },
    scheduler: {
      enabled: true,
      paused: false,
      leader: true,
      ready: true,
      concurrency: 1,
      running: 0,
      globalUsed: 1,
      globalLimit: 2,
      globalAmbiguous: 0,
      capacityAvailable: true,
      pollIntervalSeconds: 30,
      lastPollAt: null,
      lastSuccessfulPollAt: null,
      lastError: null,
    },
    counts: {
      discovered: 0,
      queued: id === "a" ? 1 : 0,
      starting: 0,
      running: id === "b" ? 1 : 0,
      awaiting_approval: 0,
      publishing: 0,
      blocked: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    },
    jobs: [job(id, canonical)],
  }
}

function setup(input: { failLocation?: string; extraProject?: { id: string; name: string; canonical: string; time: { created: number; updated: number; active: number }; sandboxes: string[] } } = {}) {
  let changed: ((event: { location: { directory: string } }) => void) | undefined
  const time = { created: 1, updated: 1, active: 1 }
  const projects = [
    { id: "a", name: "Project A", canonical: "/repo/a", time, sandboxes: [] },
    { id: "b", name: "Project B", canonical: "/repo/b", time, sandboxes: [] },
    ...(input.extraProject ? [input.extraProject] : []),
  ]
  const getOverview = vi.fn(async (_input: unknown, options: { location: { directory: string } }) => {
    const project = projects.find((item) => item.canonical === options.location.directory)!
    return overview(project.id, project.canonical)
  })
  const inspectProject = vi.fn(async (project: { id: string; canonical: string }) => ({
    project,
    config: "valid" as const,
    repository: `owner/${project.id}`,
    automation: { enabled: true, paused: false },
    shouldActivate: true,
    issue: null,
  }))
  const getGlobalCapacity = vi.fn(async () => ({ limit: 2, used: 1, ambiguous: 0 }))
  const rpc = {
    inspectProject,
    getProjectOverview: getOverview,
    getGlobalCapacity,
    events: {
      on: vi.fn((_name: string, handler: typeof changed) => {
        changed = handler
        return () => { changed = undefined }
      }),
    },
  }
  const client = {
    rpc: vi.fn(() => rpc),
    project: { list: vi.fn(async () => projects) },
    worktree: {
      list: vi.fn(async ({ projectID }: { projectID: string }) => [
        { directory: projects.find((item) => item.id === projectID)!.canonical },
      ]),
    },
    location: {
      get: vi.fn(async ({ location }: { location: { directory?: string } }) => {
        const directory = location.directory ?? "/home/current"
        if (directory === input.failLocation) throw new Error("location unavailable")
        const project = projects.find((item) => item.canonical === directory) ?? {
          id: "anchor",
          canonical: "/home/current",
        }
        return { directory, project: { id: project.id, canonical: project.canonical, directory: project.canonical } }
      }),
    },
    plugin: { list: vi.fn(async () => ({ data: [{ id: "taskfeed", state: { status: "active" } }] })) },
  } as unknown as OpenCodeClient
  const states: DashboardState[] = []
  const controller = new TaskfeedDashboardController({
    client,
    anchorDirectory: () => "/home/current",
    onState: (state) => states.push(state),
  })
  return { controller, client, getOverview, getGlobalCapacity, projects, states, emit: (directory: string) => changed?.({ location: { directory } }) }
}

/** A full refresh whose first project-a read is gated; later a reads return newer data. */
function gatedFullRefresh() {
  const test = setup()
  const original = test.getOverview.getMockImplementation()!
  const fresh = overview("a", "/repo/a")
  fresh.counts.queued = 2
  let aReads = 0
  let gated = false
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  test.getOverview.mockImplementation(async (input, options) => {
    if (options.location.directory !== "/repo/a") return original(input, options)
    aReads++
    if (aReads === 1) {
      gated = true
      await gate
      return original(input, options)
    }
    return fresh
  })
  let capacityReads = 0
  test.getGlobalCapacity.mockImplementation(async () => {
    capacityReads++
    return capacityReads === 1 ? { limit: 2, used: 1, ambiguous: 0 } : { limit: 2, used: 2, ambiguous: 0 }
  })
  return { test, isGated: () => gated, release }
}

describe("Taskfeed dashboard data controller", () => {
  it("aggregates two registered projects and reads server capacity once per census", async () => {
    const test = setup()
    await test.controller.refresh()

    expect(test.client.project.list).toHaveBeenCalledOnce()
    expect(test.getOverview).toHaveBeenCalledTimes(2)
    expect(test.getGlobalCapacity).toHaveBeenCalledOnce()
    expect(test.states.at(-1)).toMatchObject({ model: { queued: 1, running: 1 }, loading: false })
    expect(test.states.at(-1)?.model.jobs).toHaveLength(2)
    expect(new Set(test.states.at(-1)?.model.jobs.map((item) => item.key)).size).toBe(2)
    test.controller.dispose()
  })

  it("aggregates three projects without merging identical job identities", async () => {
    const test = setup({ extraProject: { id: "c", name: "Project C", canonical: "/repo/c", time: { created: 1, updated: 1, active: 1 }, sandboxes: [] } })
    await test.controller.refresh()
    const model = test.states.at(-1)?.model
    expect(test.getOverview).toHaveBeenCalledTimes(3)
    expect(test.getGlobalCapacity).toHaveBeenCalledOnce()
    expect(model?.jobs).toHaveLength(3)
    expect(new Set(model?.jobs.map((item) => item.key)).size).toBe(3)
    expect(model?.jobs.map((item) => item.job.project.id).sort()).toEqual(["a", "b", "c"])
    test.controller.dispose()
  })

  it("batches project change events without rescanning the registry and stops after disposal", async () => {
    const test = setup()
    test.controller.start()
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))
    test.emit("/repo/a")
    test.emit("/repo/a")
    await vi.waitFor(() => expect(test.getOverview).toHaveBeenCalledTimes(3))
    expect(test.client.project.list).toHaveBeenCalledOnce()
    expect(test.getGlobalCapacity).toHaveBeenCalledTimes(2)

    test.controller.dispose()
    const calls = test.getOverview.mock.calls.length
    test.emit("/repo/a")
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(test.getOverview).toHaveBeenCalledTimes(calls)
  })

  it("refreshes the aggregate for a worktree change event", async () => {
    const test = setup()
    test.controller.start()
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))
    expect(test.client.project.list).toHaveBeenCalledOnce()

    test.emit("/repo/a/.worktrees/task")
    await vi.waitFor(() => expect(test.client.project.list).toHaveBeenCalledTimes(2))
    expect(test.getOverview).toHaveBeenCalledTimes(4)
    test.controller.dispose()
  })

  it("rejects an overview that reports a different canonical project and treats the native id as metadata", async () => {
    const test = setup()
    test.getOverview.mockImplementation(async (_input: unknown, options: { location: { directory: string } }) => {
      const project = test.projects.find((item) => item.canonical === options.location.directory)!
      return overview(project.id === "a" ? "renamed-host-id" : project.id, project.id === "a" ? "/repo/wrong" : project.canonical)
    })
    await test.controller.refresh()
    const model = test.states.at(-1)?.model
    const first = model?.projects.find((item) => item.entry.project.id === "a")
    expect(first?.overview).toBeNull()
    expect(first?.error).toBe("Taskfeed returned a different project overview")
    expect(model?.jobs).toHaveLength(1)

    test.getOverview.mockImplementation(async (_input: unknown, options: { location: { directory: string } }) => {
      const project = test.projects.find((item) => item.canonical === options.location.directory)!
      return overview("renamed-host-id", project.canonical)
    })
    await test.controller.refresh()
    const next = test.states.at(-1)?.model
    expect(next?.jobs).toHaveLength(2)
    expect(next?.projects.every((item) => item.overview !== null)).toBe(true)
    test.controller.dispose()
  })

  it("reads the session project and shared capacity on a reduced host", async () => {
    const value = overview("a", "/repo/a")
    const rpc = {
      getProjectOverview: vi.fn(async () => value),
      getGlobalCapacity: vi.fn(async () => ({ limit: 2, used: 1, ambiguous: 0 })),
      events: { on: vi.fn(() => () => {}) },
    }
    const client = { rpc: vi.fn(() => rpc) } as unknown as OpenCodeClient
    const states: DashboardState[] = []
    const controller = new TaskfeedDashboardController({
      client,
      anchorDirectory: () => "/repo/a/.worktrees/w",
      onState: (state) => states.push(state),
    })
    await controller.refresh()
    const model = states.at(-1)?.model
    expect(rpc.getProjectOverview).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ location: { directory: "/repo/a/.worktrees/w" } }),
    )
    expect(model).toMatchObject({ scope: "current", capacity: { limit: 2, used: 1 }, queued: 1, capacityInconsistent: false })
    expect(model?.projects).toHaveLength(1)
    expect(model?.projects[0]?.entry).toMatchObject({ project: { id: "a", canonical: "/repo/a" }, availability: "available" })
    expect(model?.jobs.map((item) => item.key)).toHaveLength(1)
    controller.dispose()
  })

  it("aggregates the host synced project list on a reduced client", async () => {
    const projects = [
      { id: "a", name: "Project A", canonical: "/repo/a" },
      { id: "b", name: "Project B", canonical: "/repo/b" },
      { id: "c", name: "Project C", canonical: "/repo/c" },
    ]
    const rpc = {
      inspectProject: vi.fn(async (project: { id: string; canonical: string }) => ({
        project,
        config: "valid" as const,
        repository: `owner/${project.id}`,
        automation: { enabled: true, paused: false },
        shouldActivate: false,
        issue: null,
      })),
      getProjectOverview: vi.fn(async (_input: unknown, options: { location: { directory: string } }) => {
        const project = projects.find((item) => item.canonical === options.location.directory)!
        return overview(project.id, project.canonical)
      }),
      getGlobalCapacity: vi.fn(async () => ({ limit: 3, used: 2, ambiguous: 0 })),
      events: { on: vi.fn(() => () => {}) },
    }
    const client = { rpc: vi.fn(() => rpc) } as unknown as OpenCodeClient
    const states: DashboardState[] = []
    const controller = new TaskfeedDashboardController({
      client,
      anchorDirectory: () => "/repo/a/.worktrees/w",
      listProjects: async () => projects,
      onState: (state) => states.push(state),
    })
    await controller.refresh()
    const model = states.at(-1)?.model
    expect(model).toMatchObject({ scope: "all", capacity: { limit: 3, used: 2 }, queued: 1, running: 1 })
    expect(rpc.getProjectOverview).toHaveBeenCalledTimes(3)
    expect(rpc.getGlobalCapacity).toHaveBeenCalledOnce()
    expect(model?.jobs).toHaveLength(3)
    expect(new Set(model?.jobs.map((item) => item.key)).size).toBe(3)
    expect(model?.jobs.map((item) => item.job.project.id).sort()).toEqual(["a", "b", "c"])
    controller.dispose()
  })

  it("falls back to the current project when the host list is empty", async () => {
    const value = overview("a", "/repo/a")
    const rpc = {
      getProjectOverview: vi.fn(async () => value),
      getGlobalCapacity: vi.fn(async () => ({ limit: 2, used: 1, ambiguous: 0 })),
      events: { on: vi.fn(() => () => {}) },
    }
    const client = { rpc: vi.fn(() => rpc) } as unknown as OpenCodeClient
    const states: DashboardState[] = []
    const controller = new TaskfeedDashboardController({
      client,
      anchorDirectory: () => "/repo/a/.worktrees/w",
      listProjects: async () => [],
      onState: (state) => states.push(state),
    })
    await controller.refresh()
    expect(states.at(-1)?.model).toMatchObject({ scope: "current", queued: 1 })
    expect(rpc.getProjectOverview).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it("keeps a failed reduced-host read unknown instead of zero", async () => {
    const rpc = {
      getProjectOverview: vi.fn(async () => { throw new Error("project state unavailable") }),
      getGlobalCapacity: vi.fn(async () => ({ limit: 2, used: 1, ambiguous: 0 })),
      events: { on: vi.fn(() => () => {}) },
    }
    const client = { rpc: vi.fn(() => rpc) } as unknown as OpenCodeClient
    const states: DashboardState[] = []
    const controller = new TaskfeedDashboardController({
      client,
      anchorDirectory: () => "/repo/a/.worktrees/w",
      onState: (state) => states.push(state),
    })
    await controller.refresh()
    expect(states.at(-1)).toMatchObject({
      error: "project state unavailable",
      model: { scope: "current", queued: null, running: null, capacity: null },
    })
    controller.dispose()
  })

  it("shows unknown totals on a host without the synced project store", async () => {
    expect(await readSyncedProjectList(undefined)).toEqual([])
    expect(await readSyncedProjectList({
      list: () => [{ id: "a", canonical: "/repo/a", time: { archived: 1 } }],
    })).toEqual([{ id: "a", canonical: "/repo/a", name: undefined, archived: true }])

    const rpc = {
      getProjectOverview: vi.fn(async () => { throw new Error("project state unavailable") }),
      getGlobalCapacity: vi.fn(async () => ({ limit: 2, used: 1, ambiguous: 0 })),
      events: { on: vi.fn(() => () => {}) },
    }
    const client = { rpc: vi.fn(() => rpc) } as unknown as OpenCodeClient
    const states: DashboardState[] = []
    const controller = new TaskfeedDashboardController({
      client,
      anchorDirectory: () => "/repo/a/.worktrees/w",
      // Mirrors the shipped Mobile host, whose server data omits the project store.
      listProjects: () => readSyncedProjectList(undefined),
      onState: (state) => states.push(state),
    })
    await controller.refresh()
    expect(states.at(-1)?.model).toMatchObject({
      scope: "current", queued: null, running: null, reviews: null, publishing: null, interventions: null,
    })
    controller.dispose()
  })

  it("distinguishes a loading or failed registry from a successful empty one", async () => {
    const test = setup()
    const pending = test.controller.refresh()
    expect(test.states.at(-1)).toMatchObject({
      loading: true,
      model: { scope: "all", queued: null, running: null, reviews: null },
    })
    vi.mocked(test.client.project.list).mockResolvedValue([])
    await pending
    expect(test.states.at(-1)).toMatchObject({
      loading: false,
      error: null,
      model: { scope: "all", queued: 0, running: 0, reviews: 0 },
    })

    vi.mocked(test.client.project.list).mockRejectedValue(new Error("registry unavailable"))
    await test.controller.refresh()
    expect(test.states.at(-1)).toMatchObject({
      error: "registry unavailable",
      model: { scope: "all", queued: null, running: null, reviews: null },
    })
    test.controller.dispose()
  })

  it("isolates an unavailable project while keeping the other overview and shared capacity", async () => {
    const test = setup({ failLocation: "/repo/a" })
    await test.controller.refresh()
    const latest = test.states.at(-1)
    expect(latest).toMatchObject({ model: { queued: null, running: null, capacity: { limit: 2 } }, loading: false })
    expect(test.getOverview).toHaveBeenCalledOnce()
    expect(test.getGlobalCapacity).toHaveBeenCalledOnce()
    test.controller.dispose()
  })

  it("coalesces an event storm into one incremental project read", async () => {
    const test = setup()
    test.controller.start()
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))

    for (let index = 0; index < 20; index++) test.emit("/repo/a")
    await vi.waitFor(() => expect(test.getOverview).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(test.getOverview).toHaveBeenCalledTimes(3)
    expect(test.getGlobalCapacity).toHaveBeenCalledTimes(2)
    expect(test.client.project.list).toHaveBeenCalledOnce()
    test.controller.dispose()
  })

  it("keeps a pending project's read when another project supersedes its batch", async () => {
    const test = setup()
    test.controller.start()
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))

    const original = test.getOverview.getMockImplementation()!
    const bReads = () =>
      test.getOverview.mock.calls.filter(([, options]) => options.location.directory === "/repo/b").length
    const before = bReads()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let blocked = false
    test.getOverview.mockImplementation(async (input, options) => {
      if (options.location.directory === "/repo/b" && !blocked) {
        blocked = true
        await gate
      }
      return original(input, options)
    })

    test.emit("/repo/b")
    await vi.waitFor(() => expect(blocked).toBe(true))
    test.emit("/repo/a")
    // B is re-read by the superseding batch instead of its pending read being dropped.
    await vi.waitFor(() => expect(bReads()).toBe(before + 2))
    release()
    await vi.waitFor(() =>
      expect(test.states.at(-1)?.model.projects.find((item) => item.entry.project.id === "b")?.overview?.project.id)
        .toBe("b"))
    expect(test.states.at(-1)?.loading).toBe(false)
    test.controller.dispose()
  })

  it("drains a change received during a full refresh instead of letting the older snapshot overwrite it", async () => {
    const { test, isGated, release } = gatedFullRefresh()

    test.controller.start()
    await vi.waitFor(() => expect(isGated()).toBe(true))

    // The change arrives while the full read is still gated, and its project and capacity values are newer.
    test.emit("/repo/a")
    await new Promise((resolve) => setTimeout(resolve, 350))
    // The full refresh still owns the store: no incremental read may start ahead of it.
    expect(test.getOverview).toHaveBeenCalledTimes(2)
    expect(test.getGlobalCapacity).toHaveBeenCalledOnce()
    expect(test.client.project.list).toHaveBeenCalledOnce()

    release()
    await vi.waitFor(() => expect(test.getOverview).toHaveBeenCalledTimes(3))
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))

    const latest = test.states.at(-1)!
    expect(latest.model.capacity).toEqual({ limit: 2, used: 2, ambiguous: 0 })
    expect(latest.model.queued).toBe(2)
    expect(latest.model.projects.find((item) => item.entry.project.id === "a")?.counts.queued).toBe(2)
    expect(latest.model.projects.find((item) => item.entry.project.id === "b")?.overview?.project.id).toBe("b")
    expect(test.getGlobalCapacity).toHaveBeenCalledTimes(2)
    expect(test.client.project.list).toHaveBeenCalledOnce()
    // The older full snapshot was never published.
    expect(test.states.filter((state) => !state.loading).every((state) => state.model.capacity?.used === 2)).toBe(true)
    test.controller.dispose()
  })

  it("does not rescan when a change drained by a full refresh debounces late", async () => {
    const { test, isGated, release } = gatedFullRefresh()

    test.controller.start()
    await vi.waitFor(() => expect(isGated()).toBe(true))
    test.emit("/repo/a")
    release()
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))
    await new Promise((resolve) => setTimeout(resolve, PROJECT_EVENT_DEBOUNCE_MS + 150))

    // The full refresh drained the event; its late debounce must not rescan the registry.
    expect(test.getOverview).toHaveBeenCalledTimes(3)
    expect(test.getGlobalCapacity).toHaveBeenCalledTimes(2)
    expect(test.client.project.list).toHaveBeenCalledOnce()
    expect(test.states.at(-1)?.model.queued).toBe(2)
    test.controller.dispose()
  })

  it("drains a change queued during a failed full refresh instead of stranding it", async () => {
    const test = setup()
    test.controller.start()
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))
    expect(test.getOverview).toHaveBeenCalledTimes(2)

    // The next catalog read is gated and then fails after a change's debounce has already run.
    const list = vi.mocked(test.client.project.list)
    let rejectCatalog!: (error: Error) => void
    list.mockImplementationOnce(() => new Promise<never>((_resolve, reject) => { rejectCatalog = reject }))
    const failed = test.controller.refresh()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))

    test.emit("/repo/a")
    await new Promise((resolve) => setTimeout(resolve, PROJECT_EVENT_DEBOUNCE_MS + 100))
    // The failed read still owns the store, so the debounced reload is parked.
    expect(test.getOverview).toHaveBeenCalledTimes(2)

    rejectCatalog(new Error("registry unavailable"))
    await failed
    await vi.waitFor(() => expect(test.getOverview).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve, 100))

    // Exactly one follow-up for the queued change: no second event, no rescan, no polling.
    expect(test.getOverview).toHaveBeenCalledTimes(3)
    expect(test.getGlobalCapacity).toHaveBeenCalledTimes(2)
    expect(list).toHaveBeenCalledTimes(2)
    const latest = test.states.at(-1)!
    expect(latest.error).toBe("registry unavailable")
    expect(latest.loading).toBe(false)
    expect(latest.model.projects.find((item) => item.entry.project.id === "a")?.counts.queued).toBe(1)
    test.controller.dispose()
  })

  it("retries a pending change once when the initial catalog read fails", async () => {
    const test = setup()
    const list = vi.mocked(test.client.project.list)
    let rejectCatalog!: (error: Error) => void
    list.mockImplementationOnce(() => new Promise<never>((_resolve, reject) => { rejectCatalog = reject }))

    test.controller.start()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    test.emit("/repo/a/.worktrees/task")
    await new Promise((resolve) => setTimeout(resolve, PROJECT_EVENT_DEBOUNCE_MS + 100))
    expect(test.getOverview).not.toHaveBeenCalled()

    rejectCatalog(new Error("registry unavailable"))
    await vi.waitFor(() => expect(test.getOverview).toHaveBeenCalledTimes(2))

    // The queued change rescans once without another event and clears the failed read.
    expect(list).toHaveBeenCalledTimes(2)
    expect(test.getOverview).toHaveBeenCalledTimes(2)
    expect(test.states.at(-1)).toMatchObject({ error: null, loading: false, model: { queued: 1, running: 1 } })
    test.controller.dispose()
  })

  it("keeps a healthy project readable when one incremental read fails", async () => {
    const test = setup()
    test.controller.start()
    await vi.waitFor(() => expect(test.states.at(-1)?.loading).toBe(false))

    test.getOverview.mockImplementation(async (_input: unknown, options: { location: { directory: string } }) => {
      if (options.location.directory === "/repo/a") throw new Error("project state unavailable")
      return overview("b", "/repo/b")
    })
    test.emit("/repo/a")
    await vi.waitFor(() =>
      expect(test.states.at(-1)?.model.projects.find((item) => item.entry.project.id === "a")?.error)
        .toBe("project state unavailable"))

    const latest = test.states.at(-1)
    expect(latest?.loading).toBe(false)
    expect(latest?.model.capacity).toEqual({ limit: 2, used: 1, ambiguous: 0 })
    expect(latest?.model.projects.find((item) => item.entry.project.id === "b")?.overview?.project.id).toBe("b")
    expect(latest?.model.projects.find((item) => item.entry.project.id === "a")?.overview).toBeNull()
    test.controller.dispose()
  })

  it("drops a superseded full refresh result", async () => {
    const test = setup()
    const list = vi.mocked(test.client.project.list)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    list.mockImplementationOnce(async () => {
      await firstGate
      return test.projects
    })
    list.mockImplementationOnce(async () => [test.projects[1]!])

    const first = test.controller.refresh()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    const second = test.controller.refresh()
    await second

    releaseFirst()
    await first

    const latest = test.states.at(-1)
    expect(latest?.model.projects.map((item) => item.entry.project.id)).toEqual(["b"])
    expect(latest?.loading).toBe(false)
    test.controller.dispose()
  })
})
