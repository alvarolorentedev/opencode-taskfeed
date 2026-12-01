import { describe, expect, it, vi } from "vitest"
import type { OpenCodeClient } from "@opencode/client/promise"
import { TaskfeedDashboardController } from "../../src/client/dashboard.js"
import type { ProjectOverview } from "../../src/project-contract.js"

function overview(id: string, canonical: string): ProjectOverview {
  return {
    project: { id, canonical },
    config: { status: "valid", path: `${canonical}/.taskfeed/config.yaml`, repository: `owner/${id}`, execution: null, error: null },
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
      paused: 0,
      blocked: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    },
    attention: [],
  }
}

function setup(input: { failLocation?: string } = {}) {
  let changed: ((event: { location: { directory: string } }) => void) | undefined
  const projects = [
    { id: "a", name: "Project A", canonical: "/repo/a", time: {} },
    { id: "b", name: "Project B", canonical: "/repo/b", time: {} },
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
  const states: Array<{ model: { queued: number | null; running: number | null }; loading: boolean }> = []
  const controller = new TaskfeedDashboardController({
    client,
    anchorDirectory: () => "/home/current",
    onState: (state) => states.push({ model: state.model, loading: state.loading }),
  })
  return { controller, client, getOverview, getGlobalCapacity, projects, states, emit: (directory: string) => changed?.({ location: { directory } }) }
}

describe("Taskfeed dashboard data controller", () => {
  it("aggregates two registered projects and reads server capacity once per census", async () => {
    const test = setup()
    await test.controller.refresh()

    expect(test.client.project.list).toHaveBeenCalledOnce()
    expect(test.getOverview).toHaveBeenCalledTimes(2)
    expect(test.getGlobalCapacity).toHaveBeenCalledOnce()
    expect(test.states.at(-1)).toMatchObject({ model: { queued: 1, running: 1 }, loading: false })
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

  it("isolates an unavailable project while keeping the other overview and shared capacity", async () => {
    const test = setup({ failLocation: "/repo/a" })
    await test.controller.refresh()
    const latest = test.states.at(-1)
    expect(latest).toMatchObject({ model: { queued: null, running: null, capacity: { limit: 2 } }, loading: false })
    expect(test.getOverview).toHaveBeenCalledOnce()
    expect(test.getGlobalCapacity).toHaveBeenCalledOnce()
    test.controller.dispose()
  })
})
