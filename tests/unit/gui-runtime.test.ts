import { describe, expect, it, vi } from "vitest"
import type { HostMethod, HostRequestOptions, HostResponse, HostTransport } from "../../gui/host.js"
import type { ProjectInspection, TaskfeedSnapshot } from "../../gui/types.js"
import { ProjectRefSchema } from "../../src/project-contract.js"
import { JobViewSchema } from "../../src/ui/contracts.js"
import { TaskfeedApi } from "../../gui/api.js"
import { TaskfeedDashboardController } from "../../gui/dashboard.js"
import {
  TaskfeedActivationController,
  restoreTaskfeedProjects,
} from "../../gui/discovery.js"
import { resolveSessionTarget } from "../../gui/session-target.js"
import { TaskfeedSurface } from "../../gui/surface.js"
import { isSafePath, parseLocation, parseProjectRef } from "../../gui/validate.js"

function ok<T>(json: T): HostResponse<T> {
  return { ok: true, status: 200, json, text: "" }
}

function rpcOk(output: unknown): HostResponse {
  return ok({ output })
}

function failure(status = 500, error = "failed"): HostResponse {
  return { ok: false, status, json: { message: error }, text: error, error }
}

function inspection(id: string, canonical: string, shouldActivate: boolean): ProjectInspection {
  return {
    project: ProjectRefSchema.parse({ id, canonical }),
    config: "valid",
    repository: `owner/${id}`,
    automation: { enabled: shouldActivate, paused: false },
    shouldActivate,
    issue: null,
  }
}

function snapshot(project: { id: string; canonical: string }, jobs: unknown[] = []): TaskfeedSnapshot {
  return {
    plugin: { name: "taskfeed", version: "0.0.0" },
    project: { ...project, directory: project.canonical },
    config: { status: "valid", path: `${project.canonical}/.taskfeed.yaml`, repository: "owner/repo", execution: null, error: null },
    scheduler: {
      enabled: true, paused: false, leader: false, ready: true, concurrency: 1, running: 0,
      globalUsed: 0, globalLimit: 1, globalAmbiguous: 0, capacityAvailable: true,
      pollIntervalSeconds: 30, lastPollAt: null, lastSuccessfulPollAt: null, lastError: null,
    },
    jobs: jobs as TaskfeedSnapshot["jobs"],
  }
}

function jobView(jobID: string, issueNumber: number) {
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

function project(id: string, canonical: string, archived?: number) {
  return {
    id,
    canonical,
    time: { created: 1, updated: 1, active: 1, ...(archived === undefined ? {} : { archived }) },
    sandboxes: [],
  }
}

function runtimeTransport(handlers: {
  request?: (method: HostMethod, path: string, body: unknown, options?: HostRequestOptions) => Promise<HostResponse> | HostResponse
  rpc?: (rpcId: string, method: string, input: unknown, options?: HostRequestOptions) => Promise<HostResponse> | HostResponse
}) {
  const requests: Array<{ method: string; path: string; body: unknown; options?: HostRequestOptions }> = []
  const rpcs: Array<{ rpcId: string; method: string; input: unknown; options?: HostRequestOptions }> = []
  const transport: HostTransport = {
    request: async (method, path, body, options) => {
      requests.push({ method, path, body, options })
      if (!handlers.request) throw new Error(`unexpected request ${method} ${path}`)
      return await handlers.request(method, path, body, options)
    },
    rpc: async (rpcId, method, input, options) => {
      rpcs.push({ rpcId, method, input, options })
      if (!handlers.rpc) throw new Error(`unexpected rpc ${method}`)
      return await handlers.rpc(rpcId, method, input, options)
    },
  }
  return { transport, requests, rpcs }
}

describe("native GUI validation and RPC", () => {
  it("accepts safe absolute project paths and rejects parent traversal, relative and control paths", () => {
    expect(parseProjectRef({ id: "p1", canonical: "/repo" })).toEqual({ id: "p1", canonical: "/repo" })
    expect(parseProjectRef({ id: "p2", canonical: "relative" })).toBeUndefined()
    expect(parseProjectRef({ id: "p3", canonical: "/repo/../secret" })).toBeUndefined()
    expect(parseProjectRef({ id: "p4\n", canonical: "/repo" })).toBeUndefined()
    expect(isSafePath("/repo/.taskfeed.yaml")).toBe(true)
    expect(isSafePath("/repo/..")).toBe(false)
  })

  it("validates location identity and unwraps Taskfeed RPC output over the target server directory", async () => {
    const { transport, rpcs } = runtimeTransport({
      rpc: (_rpcId, method) => {
        if (method === "getSnapshot") return rpcOk(snapshot({ id: "p1", canonical: "/repo" }))
        if (method === "setPaused") return rpcOk(snapshot({ id: "p1", canonical: "/repo" }))
        throw new Error("unexpected")
      },
    })
    const api = new TaskfeedApi(transport, { server: "remote", directory: "/repo" })
    const result = await api.getSnapshot()
    expect(result.project.id).toBe("p1")
    expect(rpcs[0]).toMatchObject({
      rpcId: "taskfeed",
      method: "getSnapshot",
      input: {},
      options: { server: "remote", directory: "/repo", timeout: 12 },
    })
    expect(parseLocation({ directory: "/repo", project: { id: "p1", canonical: "/repo" } })).toEqual({
      directory: "/repo",
      project: { id: "p1", canonical: "/repo" },
    })
    expect(parseLocation({ directory: "/repo", project: { id: "p1", canonical: "relative" } })).toBeUndefined()
  })

  it("surfaces structured RPC errors without treating malformed output as success", async () => {
    const { transport } = runtimeTransport({
      rpc: () => ({ ok: false, status: 400, json: { type: "not_found", message: "Job missing" }, text: "" }),
    })
    const api = new TaskfeedApi(transport, { server: "local", directory: "/repo" })
    await expect(api.getSnapshot()).rejects.toThrow("Job missing")
    const bad = runtimeTransport({ rpc: () => ok({ output: { jobs: [] } }) })
    await expect(new TaskfeedApi(bad.transport, { server: "local", directory: "/repo" }).getSnapshot()).rejects.toThrow(/invalid snapshot/u)
  })
})

describe("native GUI project discovery and activation", () => {
  it("activates only opted-in canonical projects and isolates unavailable locations", async () => {
    const current = "/tmp/taskfeed-current"
    const enabled = "/tmp/taskfeed-enabled"
    const disabled = "/tmp/taskfeed-disabled"
    const unavailable = "/tmp/taskfeed-unavailable"
    const locations: string[] = []
    const plugins: string[] = []
    const { transport } = runtimeTransport({
      request: async (_method, path, _body, options) => {
        if (path === "/api/project?archived=true") {
          return ok([
            project("current", current),
            project("enabled", enabled),
            project("disabled", disabled),
            project("missing", unavailable),
            project("archived", "/tmp/taskfeed-archived", 1),
          ])
        }
        if (path === "/api/location") {
          const directory = options?.directory ?? current
          locations.push(directory)
          if (directory === unavailable) return failure(404, "Location not found")
          const id = directory === current ? "current" : directory === enabled ? "enabled" : "disabled"
          return ok({ directory, project: { id, canonical: directory, directory } })
        }
        if (path === "/api/plugin") {
          const directory = options?.directory ?? ""
          plugins.push(directory)
          return ok({
            location: { directory },
            data: directory === enabled ? [{ id: "taskfeed", state: { status: "active" } }] : [],
          })
        }
        throw new Error(`unexpected ${path}`)
      },
      rpc: (_rpcId, method, input) => {
        if (method !== "inspectProject") throw new Error(`unexpected rpc ${method}`)
        const ref = input as { id: string; canonical: string }
        if (ref.id === "missing") return failure(500, "checkout unavailable")
        return rpcOk(inspection(ref.id, ref.canonical, ref.id === "enabled"))
      },
    })
    const controller = new AbortController()
    const rows = await restoreTaskfeedProjects({ transport, server: "local", currentDirectory: current, signal: controller.signal })
    expect(rows.find((row) => row.project.id === "enabled")?.active).toBe(true)
    expect(rows.find((row) => row.project.id === "disabled")?.active).toBe(false)
    expect(rows.find((row) => row.project.id === "missing")?.availability).toBe("unavailable")
    expect(rows.find((row) => row.project.id === "archived")?.archived).toBe(true)
    expect(locations).toContain(current)
    expect(locations).toContain(enabled)
    expect(locations).not.toContain(disabled)
    expect(locations).not.toContain(unavailable)
    expect(plugins).toEqual([enabled])
  })

  it("coalesces startup and reconnect restoration and suppresses callbacks after disposal", async () => {
    const current = "/tmp/taskfeed-current"
    let resolveList!: (value: ReturnType<typeof project>[]) => void
    const list = vi.fn(() => new Promise<ReturnType<typeof project>[]>((resolve) => { resolveList = resolve }))
    const transport: HostTransport = {
      request: async (method, path) => {
        if (method === "GET" && path === "/api/project?archived=true") return ok(await list())
        if (method === "GET" && path === "/api/location") return ok({ directory: current, project: { id: "current", canonical: current } })
        throw new Error(`unexpected ${path}`)
      },
      rpc: async () => rpcOk({}),
    }
    const onResult = vi.fn()
    const activation = new TaskfeedActivationController({
      transport,
      server: "local",
      currentDirectory: () => current,
      onResult,
    })
    const first = activation.restore()
    const second = activation.restore()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    activation.dispose()
    resolveList([])
    await Promise.all([first, second])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(list).toHaveBeenCalledTimes(1)
    expect(onResult).not.toHaveBeenCalled()
  })
})

describe("native GUI session navigation identity", () => {
  it("verifies the project location and native session before accepting a target", async () => {
    const projectRef = { id: "p1", canonical: "/repo" }
    const target = "/repo/.worktrees/issue-33"
    const handlers = (session: { id: string; projectID: string; location: { directory: string } }) => runtimeTransport({
      request: (_method, path) => {
        if (path === "/api/location") return ok({ directory: target, project: projectRef })
        if (path.startsWith("/api/session/")) return ok({ data: session })
        throw new Error(`unexpected ${path}`)
      },
    }).transport
    const good = await resolveSessionTarget({
      transport: handlers({ id: "ses-1", projectID: "p1", location: { directory: target } }),
      server: "local", project: projectRef, sessionID: "ses-1", workspaceDirectory: target,
    })
    expect(good).toEqual({ ok: true, sessionID: "ses-1", directory: target })
    const wrongProject = await resolveSessionTarget({
      transport: handlers({ id: "ses-1", projectID: "p2", location: { directory: target } }),
      server: "local", project: projectRef, sessionID: "ses-1", workspaceDirectory: target,
    })
    expect(wrongProject).toEqual({ ok: false, reason: "project_mismatch" })
    const wrongDirectory = await resolveSessionTarget({
      transport: handlers({ id: "ses-1", projectID: "p1", location: { directory: "/other" } }),
      server: "local", project: projectRef, sessionID: "ses-1", workspaceDirectory: target,
    })
    expect(wrongDirectory).toEqual({ ok: false, reason: "location_mismatch" })
    const invalid = await resolveSessionTarget({
      transport: handlers({ id: "ses-1", projectID: "p1", location: { directory: target } }),
      server: "local", project: projectRef, sessionID: "ses-1", workspaceDirectory: "relative",
    })
    expect(invalid).toEqual({ ok: false, reason: "invalid_target" })
  })
})

describe("native GUI aggregate dashboard controller", () => {
  it("loads multi-project overviews, global capacity and keeps one failed project readable", async () => {
    const projectA = { id: "a", canonical: "/repo-a" }
    const projectB = { id: "b", canonical: "/repo-b" }
    const broken = { id: "c", canonical: "/repo-c" }
    const { transport } = runtimeTransport({
      request: (_method, path, _body, options) => {
        if (path === "/api/project?archived=true") return ok([project("a", "/repo-a"), project("b", "/repo-b"), project("c", "/repo-c")])
        if (path === "/api/location") {
          const directory = options?.directory ?? ""
          if (directory === "/repo-c") return failure(404, "missing directory")
          const id = directory === "/repo-a" ? "a" : "b"
          return ok({ directory, project: { id, canonical: directory } })
        }
        if (path === "/api/plugin") return ok({ location: { directory: options?.directory }, data: [{ id: "taskfeed", state: { status: "active" } }] })
        throw new Error(`unexpected ${path}`)
      },
    })
    // Project overviews are selected by the target directory set on each RPC call.
    const transportWithOverview: HostTransport = {
      ...transport,
      rpc: async (rpcId, method, input, options) => {
        if (method === "inspectProject") {
          const ref = input as { id: string; canonical: string }
          return rpcOk(inspection(ref.id, ref.canonical, true))
        }
        if (method === "getGlobalCapacity") return rpcOk({ limit: 4, used: 1, ambiguous: 0 })
        if (method === "getProjectOverview") {
          const directory = options?.directory ?? ""
          if (directory === "/repo-c") return failure(500, "Taskfeed did not become active in this project")
          const ref = directory === "/repo-a" ? projectA : projectB
          return rpcOk({
            project: ref,
            config: { status: "valid", path: `${ref.canonical}/.taskfeed.yaml`, repository: `owner/${ref.id}`, execution: null, error: null },
            scheduler: { ...snapshot(ref).scheduler },
            counts: { discovered: 0, queued: ref.id === "a" ? 1 : 0, starting: 0, running: 0, awaiting_approval: 0, publishing: 0, blocked: 0, completed: 0, failed: 0, cancelled: 0 },
            jobs: ref.id === "a" ? [{ project: ref, jobID: "job-1", status: "queued", priority: "normal", execution: { type: "agent", name: "build" }, attempts: 0, sessionID: null, runID: null, workspaceDirectory: null, pullRequestURL: null, pullRequestNumber: null, blocker: null, lastError: null, queueReason: null, updatedAt: 1, task: { repository: "owner/repo", issueNumber: 7, issueURL: "https://github.com/owner/repo/issues/7", title: "Fix" } }] : [],
          })
        }
        throw new Error(`unexpected rpc ${method}`)
      },
    }
    const states: Array<{ loading: boolean; error: string | null; projects: number; jobs: number; configured: number }> = []
    const controller = new TaskfeedDashboardController({
      transport: transportWithOverview,
      server: "local",
      anchorDirectory: () => "/repo-a",
      onState: (state) => states.push({
        loading: state.loading,
        error: state.error,
        projects: state.model.projects.length,
        jobs: state.model.jobs.length,
        configured: state.model.configuredProjects,
      }),
    })
    controller.start()
    await vi.waitFor(() => expect(states.at(-1)?.loading).toBe(false))
    expect(states.at(-1)).toMatchObject({ error: null, projects: 3, jobs: 1, configured: 3 })
    controller.dispose()
  })

  it("falls back to the current project's overview when the project registry is unavailable", async () => {
    const ref = { id: "p1", canonical: "/repo" }
    const { transport } = runtimeTransport({
      request: (_method, path) => {
        if (path === "/api/project?archived=true") return failure(404, "not supported")
        throw new Error(`unexpected ${path}`)
      },
      rpc: (_rpcId, method) => {
        if (method === "getProjectOverview") {
          return rpcOk({
            project: ref,
            config: { status: "valid", path: "/repo/.taskfeed.yaml", repository: "owner/repo", execution: null, error: null },
            scheduler: { ...snapshot(ref).scheduler },
            counts: { discovered: 0, queued: 0, starting: 0, running: 0, awaiting_approval: 0, publishing: 0, blocked: 0, completed: 0, failed: 0, cancelled: 0 },
            jobs: [],
          })
        }
        if (method === "getGlobalCapacity") return rpcOk({ limit: 1, used: 0, ambiguous: 0 })
        throw new Error(`unexpected rpc ${method}`)
      },
    })
    const states: Array<{ scope: string; projects: number; error: string | null }> = []
    const controller = new TaskfeedDashboardController({
      transport,
      server: "local",
      anchorDirectory: () => "/repo",
      onState: (state) => states.push({ scope: state.model.scope, projects: state.model.projects.length, error: state.error }),
    })
    controller.start()
    await vi.waitFor(() => expect(states.at(-1)?.projects).toBe(1))
    expect(states.at(-1)).toMatchObject({ scope: "current", error: null })
    controller.dispose()
  })
})

describe("native GUI board snapshot validation", () => {
  it("resolves the current session project through Taskfeed RPC without native project namespace access", async () => {
    const ref = { id: "p1", canonical: "/repo" }
    const { transport } = runtimeTransport({
      request: () => { throw new Error("not used") },
      rpc: (_rpcId, method) => {
        if (method === "getSnapshot") return rpcOk(snapshot(ref, [jobView("job-1", 33)]))
        throw new Error(`unexpected rpc ${method}`)
      },
    })
    const api = new TaskfeedApi(transport, { server: "local", directory: "/repo/.worktrees/issue-33" })
    const result = await api.getSnapshot("/repo/.worktrees/issue-33")
    expect(result.project).toMatchObject({ id: "p1", canonical: "/repo" })
    expect(result.jobs).toHaveLength(1)
  })
})

describe("native GUI surface project navigation", () => {
  function controlsSpy() {
    const openedTabs: Array<{ server: string; sessionId: string; focus?: boolean }> = []
    const openedPanels: Array<{ panelId: string; options?: any }> = []
    const controls = {
      servers: () => [{ key: "local", name: "Local", state: "ready" as const, isLocal: true, current: true }],
      currentServer: () => "local",
      routedSession: () => null,
      session: () => null,
      sessions: () => [],
      confirm: async () => true,
      alert: async () => undefined,
      prompt: async () => undefined,
      toast: () => {},
      openExternal: () => {},
      openTab: (options: { server: string; sessionId: string; focus?: boolean }) => {
        openedTabs.push(options)
        return "tab-1"
      },
      openPanel: (panelId: string, options?: any) => { openedPanels.push({ panelId, options }) },
      panelState: () => "closed" as const,
      onServerConnected: () => () => {},
      onServerChanged: () => () => {},
      onTaskfeedChanged: () => () => {},
      visibilityChanged: () => () => {},
      now: () => 1,
    }
    return { controls, openedTabs, openedPanels }
  }

  it("drills from the aggregate dashboard into a canonical project board and back", async () => {
    const ref = { id: "p1", canonical: "/repo" }
    const { controls } = controlsSpy()
    const { transport } = runtimeTransport({
      request: (_method, path, _body, options) => {
        if (path === "/api/location") return ok({ directory: options?.directory ?? "/repo", project: ref })
        if (path === "/api/plugin") return ok({ location: { directory: options?.directory }, data: [{ id: "taskfeed", state: { status: "active" } }] })
        throw new Error(`unexpected ${path}`)
      },
      rpc: (_rpcId, method, input, options) => {
        if (method === "getSnapshot") {
          const jobs = options?.directory === "/repo" ? [jobView("job-1", 33)] : []
          return rpcOk(snapshot(ref, jobs))
        }
        throw new Error(`unexpected rpc ${method}`)
      },
    })
    const surface = new TaskfeedSurface({
      transport, server: "local", anchorDirectory: "/repo", controls,
      serverState: () => ({ online: true, connection: 1 }), redraw: () => {},
      initialMode: "all",
    })
    expect(surface.mode).toBe("all")
    const entry = {
      project: ref, name: "repo", archived: false, availability: "available" as const, issue: null, inspection: null, active: true,
    }
    surface.openProject(entry)
    expect(surface.mode).toBe("project")
    await vi.waitFor(() => expect(surface.projectState.snapshot?.jobs[0]?.jobID).toBe("job-1"))
    expect(surface.selectedJobID).toBe("job-1")
    surface.setModeAll()
    expect(surface.mode).toBe("all")
    expect(surface.displayProject()).toBeUndefined()
    surface.dispose()
  })

  it("refuses native session navigation when the server connection changes during validation", async () => {
    const ref = { id: "p1", canonical: "/repo" }
    const { controls, openedTabs } = controlsSpy()
    let connection = 1
    let resolveLocation!: (value: HostResponse) => void
    const pendingLocation = new Promise<HostResponse>((resolve) => { resolveLocation = resolve })
    const transport = {
      request: vi.fn(async (method: HostMethod, path: string) => {
        if (path === "/api/location") return await pendingLocation
        if (path.startsWith("/api/session/")) return ok({ data: { id: "ses-1", projectID: "p1", location: { directory: "/repo" } } })
        throw new Error(`unexpected ${method} ${path}`)
      }),
      rpc: vi.fn(async () => { throw new Error("unexpected rpc") }),
    } as HostTransport
    const surface = new TaskfeedSurface({
      transport, server: "local", anchorDirectory: "/repo", controls,
      serverState: () => ({ online: true, connection }), redraw: () => {},
      initialMode: "project", initialProject: ref,
    })
    const navigation = surface.openSession({ project: ref, sessionID: "ses-1", workspaceDirectory: "/repo", task: { issueNumber: 33 } })
    await vi.waitFor(() => expect(transport.request).toHaveBeenCalledOnce())
    connection = 2
    resolveLocation(ok({ directory: "/repo", project: ref }))
    await navigation
    expect(openedTabs).toHaveLength(0)
    expect(surface.navError).toContain("changed")
    expect(surface.working).toBe(false)
    surface.dispose()
  })
})
