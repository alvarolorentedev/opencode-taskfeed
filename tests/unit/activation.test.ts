import { describe, expect, it, vi } from "vitest"
import type { OpenCodeClient } from "@opencode/client/promise"
import { ProjectRefSchema, type ProjectInspection } from "../../src/project-contract.js"
import { mapLimit } from "../../src/client/projects.js"
import { restoreTaskfeedProjects, TaskfeedActivationController } from "../../src/client/activation.js"

function project(id: string, canonical: string, archived?: number) {
  return {
    id,
    canonical,
    time: { created: 1, updated: 1, active: 1, ...(archived === undefined ? {} : { archived }) },
    sandboxes: [],
  }
}

function inspection(id: string, canonical: string, shouldActivate: boolean): ProjectInspection {
  return {
    project: ProjectRefSchema.parse({ id, canonical }),
    config: "valid",
    repository: "owner/" + id,
    automation: { enabled: shouldActivate, paused: false },
    shouldActivate,
    issue: null,
  }
}

describe("Taskfeed activation", () => {
  it("bounds project fan-out while preserving result order", async () => {
    let active = 0
    let maximum = 0
    const results = await mapLimit([0, 1, 2, 3, 4], 2, async (value) => {
      active++
      maximum = Math.max(maximum, active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active--
      return value
    })
    expect(results).toEqual([0, 1, 2, 3, 4])
    expect(maximum).toBe(2)
  })

  it("activates only opted-in canonical projects and isolates unavailable locations", async () => {
    const current = "/tmp/taskfeed-current"
    const enabled = "/tmp/taskfeed-enabled"
    const disabled = "/tmp/taskfeed-disabled"
    const unavailable = "/tmp/taskfeed-unavailable"
    const locations: string[] = []
    const client = {
      project: {
        list: vi.fn(async () => [
          project("current", current),
          project("enabled", enabled),
          project("disabled", disabled),
          project("missing", unavailable),
          project("archived", "/tmp/taskfeed-archived", 1),
        ]),
      },
      worktree: {
        list: vi.fn(async ({ projectID }: { projectID: string }) => {
          if (projectID === "missing") throw new Error("checkout unavailable")
          return [{ directory: projectID === "current" ? current : projectID === "enabled" ? enabled : disabled }]
        }),
      },
      location: {
        get: vi.fn(async ({ location }: { location: { directory?: string } }) => {
          const directory = location.directory ?? current
          locations.push(directory)
          if (directory === current) return { directory, project: { id: "current", canonical: current, directory: current } }
          const id = directory === enabled ? "enabled" : "disabled"
          return { directory, project: { id, canonical: directory, directory } }
        }),
      },
      plugin: {
        list: vi.fn(async () => ({
          location: { directory: enabled },
          data: [{ id: "taskfeed", state: { status: "active" } }],
        })),
      },
      rpc: vi.fn(() => ({
        inspectProject: vi.fn(async (ref: { id: string; canonical: string }) => {
          if (ref.id === "missing") throw new Error("checkout unavailable")
          return inspection(ref.id, ref.canonical, ref.id === "enabled")
        }),
      })),
    } as unknown as OpenCodeClient

    const controller = new AbortController()
    const rows = await restoreTaskfeedProjects({
      client,
      currentDirectory: current,
      signal: controller.signal,
    })
    expect(rows.find((row) => row.project.id === "enabled")?.active).toBe(true)
    expect(rows.find((row) => row.project.id === "disabled")?.active).toBe(false)
    expect(rows.find((row) => row.project.id === "missing")?.availability).toBe("unavailable")
    expect(rows.find((row) => row.project.id === "archived")?.archived).toBe(true)
    expect(locations).toContain(current)
    expect(locations).toContain(enabled)
    expect(locations).not.toContain(disabled)
    expect(locations).not.toContain(unavailable)
    expect(client.project.list).toHaveBeenCalledTimes(1)
  })

  it("coalesces startup and reconnect requests and suppresses callbacks after disposal", async () => {
    const current = "/tmp/taskfeed-current"
    let resolveList!: (value: ReturnType<typeof project>[]) => void
    const list = vi.fn(
      () =>
        new Promise<ReturnType<typeof project>[]>((resolve) => {
          resolveList = resolve
        }),
    )
    const client = {
      project: { list },
      location: {
        get: vi.fn(async () => ({
          directory: current,
          project: { id: "current", canonical: current, directory: current },
        })),
      },
      worktree: { list: vi.fn(async () => []) },
      plugin: { list: vi.fn(async () => ({ location: { directory: current }, data: [] })) },
      rpc: vi.fn(() => ({ inspectProject: vi.fn() })),
    } as unknown as OpenCodeClient
    const onResult = vi.fn()
    const activation = new TaskfeedActivationController({
      client: () => client,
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
