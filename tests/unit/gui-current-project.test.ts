import { describe, expect, it, vi } from "vitest"
import type { OpenCodeClient } from "@opencode/client/promise"
import {
  hasNativeProjectDiscovery,
  nativeProjectCapabilities,
  resolveCurrentProject,
} from "../../src/client/projects.js"
import { TaskfeedDashboardController } from "../../src/client/dashboard.js"
import type { TaskfeedSnapshot } from "../../src/core/types.js"

function snapshot(input: { id: string; canonical: string; directory?: string }): TaskfeedSnapshot {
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
    jobs: [],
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

function desktopHost() {
  return {
    rpc: () => ({ events: { on: () => () => {} } }),
    location: { get: vi.fn(), reload: vi.fn() },
    project: { list: vi.fn() },
    worktree: { list: vi.fn() },
    plugin: { list: vi.fn(), gui: vi.fn(), check: vi.fn(), update: vi.fn() },
  } as unknown as OpenCodeClient
}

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
