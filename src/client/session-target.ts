import type { OpenCodeClient } from "@opencode/client/promise"
import { z } from "zod"
import { ProjectRefSchema, type ProjectRef } from "../project-contract.js"
import { withRequestTimeout } from "./request.js"

const Directory = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/u)
  .refine((value) => !/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(value))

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
  client: OpenCodeClient
  project: ProjectRef
  sessionID: string | null
  workspaceDirectory: string | null
  signal: AbortSignal
}): Promise<SessionTargetResult> {
  const project = ProjectRefSchema.safeParse(input.project)
  const directory = Directory.safeParse(input.workspaceDirectory ?? input.project.canonical)
  if (!project.success || !directory.success || !input.sessionID?.trim()) {
    return { ok: false, reason: "invalid_target" }
  }

  try {
    const location = await withRequestTimeout(input.signal, 12_000, (signal) =>
      input.client.location.get({ location: { directory: directory.data } }, { signal }),
    )
    if (
      location.directory !== directory.data ||
      location.project.id !== project.data.id ||
      location.project.canonical !== project.data.canonical
    ) {
      return { ok: false, reason: "location_mismatch" }
    }
    const session = await withRequestTimeout(input.signal, 12_000, (signal) =>
      input.client.session.get({ sessionID: input.sessionID as string }, { signal }),
    )
    if (session.id !== input.sessionID) return { ok: false, reason: "session_mismatch" }
    if (session.projectID !== project.data.id) return { ok: false, reason: "project_mismatch" }
    if (session.location.directory !== directory.data) return { ok: false, reason: "location_mismatch" }
    return { ok: true, sessionID: session.id, directory: directory.data }
  } catch {
    return { ok: false, reason: "unavailable" }
  }
}
