import { describe, expect, it, vi } from "vitest"
import type { OpenCodeClient } from "@opencode/client/promise"
import { resolveSessionTarget } from "../../src/client/session-target.js"

const project = { id: "project-a", canonical: "/repos/a" }

function client(input: {
  location?: Record<string, unknown>
  session?: Record<string, unknown>
}) {
  return {
    location: {
      get: vi.fn(async () => ({
        directory: "/repos/a/worktrees/job-1",
        project: { id: "project-a", canonical: "/repos/a" },
        ...input.location,
      })),
    },
    session: {
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        projectID: "project-a",
        location: { directory: "/repos/a/worktrees/job-1" },
        ...input.session,
      })),
    },
  } as unknown as OpenCodeClient
}

async function resolve(native: OpenCodeClient, options: { sessionID?: string | null; workspaceDirectory?: string | null } = {}) {
  return await resolveSessionTarget({
    client: native,
    project,
    sessionID: "sessionID" in options ? options.sessionID ?? null : "session-1",
    workspaceDirectory: options.workspaceDirectory ?? "/repos/a/worktrees/job-1",
    signal: new AbortController().signal,
  })
}

describe("native session target verification", () => {
  it("accepts a session only after both project and worktree match", async () => {
    const native = client({})
    await expect(resolve(native)).resolves.toEqual({
      ok: true,
      sessionID: "session-1",
      directory: "/repos/a/worktrees/job-1",
    })
    expect(native.location.get).toHaveBeenCalledOnce()
    expect(native.session.get).toHaveBeenCalledOnce()
  })

  it("rejects a session owned by another registered project", async () => {
    const result = await resolve(client({ session: { projectID: "project-b" } }))
    expect(result).toEqual({ ok: false, reason: "project_mismatch" })
  })

  it("rejects stale worktree metadata before fetching a session", async () => {
    const native = client({ location: { directory: "/repos/a/worktrees/other" } })
    const result = await resolve(native)
    expect(result).toEqual({ ok: false, reason: "location_mismatch" })
    expect(native.session.get).not.toHaveBeenCalled()
  })

  it("rejects missing session IDs and unsafe directories", async () => {
    const native = client({})
    expect(await resolve(native, { sessionID: null })).toEqual({ ok: false, reason: "invalid_target" })
    expect(await resolve(native, { workspaceDirectory: "/repos/a/../other" })).toEqual({ ok: false, reason: "invalid_target" })
    expect(native.location.get).not.toHaveBeenCalled()
  })
})
