import type { HostTransport } from "./host.js"
import type { ProjectRef } from "./types.js"
import { TaskfeedApi } from "./api.js"
import { verifyLocation } from "./discovery.js"
import { isSafePath, parseProjectRef, parseSessionInfo } from "./validate.js"

export type SessionTargetFailure =
  | "invalid_target"
  | "location_mismatch"
  | "project_mismatch"
  | "session_mismatch"
  | "unavailable"

export type SessionTargetResult =
  | { readonly ok: true; readonly sessionID: string; readonly directory: string }
  | { readonly ok: false; readonly reason: SessionTargetFailure }

/** Verify native project and worktree ownership before a client navigates to a session. */
export async function resolveSessionTarget(input: {
  transport: HostTransport
  server: string
  project: ProjectRef
  sessionID: string | null
  workspaceDirectory: string | null
}): Promise<SessionTargetResult> {
  const project = parseProjectRef(input.project)
  const directory = input.workspaceDirectory ?? project?.canonical ?? null
  if (!project || !isSafePath(directory) || !input.sessionID?.trim()) {
    return { ok: false, reason: "invalid_target" }
  }
  try {
    const location = await verifyLocation({
      transport: input.transport,
      server: input.server,
      project,
      directory,
    })
    if (!location.ok) return { ok: false, reason: location.reason }
    const raw = await new TaskfeedApi(input.transport, { server: input.server }).request(
      "GET",
      `/api/session/${encodeURIComponent(input.sessionID)}`,
      undefined,
      12,
      undefined,
    )
    const session = parseSessionInfo(raw)
    if (!session) return { ok: false, reason: "unavailable" }
    if (session.id !== input.sessionID) return { ok: false, reason: "session_mismatch" }
    if (session.projectID !== project.id) return { ok: false, reason: "project_mismatch" }
    if (session.location.directory !== directory) return { ok: false, reason: "location_mismatch" }
    return { ok: true, sessionID: session.id, directory }
  } catch {
    return { ok: false, reason: "unavailable" }
  }
}
