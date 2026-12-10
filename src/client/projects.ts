import type { OpenCodeClient, Project, ProjectListOutput } from "@opencode/client/promise"
import type { RpcClient } from "@opencode/client/promise"
import type { TaskfeedSnapshot } from "../core/types.js"
import { ProjectRefSchema, type ProjectCatalogEntry, type ProjectRef } from "../project-contract.js"
import { TaskfeedRpc, type TaskfeedRpcDefinition } from "../rpc.js"
import { withRequestTimeout } from "./request.js"

export type TaskfeedRpcClient = RpcClient<TaskfeedRpcDefinition>

export interface ProjectClient {
  readonly project: OpenCodeClient["project"]
  /** Optional so registry discovery can rely on server-side inspection on hosts without a worktree namespace. */
  readonly worktree?: OpenCodeClient["worktree"]
}

export interface NativeProjectCapabilities {
  readonly location: boolean
  readonly project: boolean
  readonly worktree: boolean
  readonly plugin: boolean
}

/** Remote plugin hosts expose a reduced OpenCode client, so probe native namespaces before calling them. */
export function nativeProjectCapabilities(client: OpenCodeClient): NativeProjectCapabilities {
  const reduced = client as Partial<OpenCodeClient>
  return {
    location: typeof reduced.location?.get === "function",
    project: typeof reduced.project?.list === "function",
    worktree: typeof reduced.worktree?.list === "function",
    plugin: typeof reduced.plugin?.list === "function",
  }
}

/** Registry discovery and plugin activation need every native namespace; remote hosts only forward RPC. */
export function hasNativeProjectDiscovery(client: OpenCodeClient): boolean {
  const capabilities = nativeProjectCapabilities(client)
  return capabilities.location && capabilities.project && capabilities.worktree && capabilities.plugin
}

/** An aggregate needs only the native project list; worktree validation stays server-side. */
export function hasProjectRegistry(client: OpenCodeClient): boolean {
  return nativeProjectCapabilities(client).project
}

/**
 * Resolve the canonical project that owns a session directory from Taskfeed itself. The server maps worktree
 * directories to their canonical project, so this works without location, project or worktree namespaces.
 */
export async function resolveCurrentProject(input: {
  client: OpenCodeClient
  directory: string
  signal: AbortSignal
}): Promise<{ project: ProjectRef; snapshot: TaskfeedSnapshot }> {
  const snapshot = await withRequestTimeout(input.signal, 12_000, (signal) =>
    taskfeedRpc(input.client).getSnapshot({}, { location: { directory: input.directory }, signal }),
  )
  const project = ProjectRefSchema.parse({ id: snapshot.project.id, canonical: snapshot.project.canonical })
  return { project, snapshot }
}

export async function mapLimit<T, R>(
  values: readonly T[],
  limit: number,
  work: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const output = new Array<R>(values.length)
  let next = 0
  const workers = Array.from({ length: Math.min(values.length, Math.max(1, limit)) }, async () => {
    for (;;) {
      const index = next++
      if (index >= values.length) return
      output[index] = await work(values[index] as T, index)
    }
  })
  await Promise.all(workers)
  return output
}

function projectName(project: Project): string {
  if (project.name?.trim()) return project.name.trim()
  return project.canonical.split(/[\\/]/u).filter(Boolean).at(-1) ?? project.canonical
}

function fallbackRef(project: Project): ProjectRef | undefined {
  const parsed = ProjectRefSchema.safeParse({ id: project.id, canonical: project.canonical })
  return parsed.success ? parsed.data : undefined
}

function row(
  project: Project,
  ref: ProjectRef,
  availability: ProjectCatalogEntry["availability"],
  issue: ProjectCatalogEntry["issue"],
  inspection: ProjectCatalogEntry["inspection"],
  active = false,
): ProjectCatalogEntry {
  return {
    project: ref,
    name: projectName(project),
    archived: project.time.archived !== undefined,
    availability,
    issue,
    inspection,
    active,
  }
}

export async function discoverTaskfeedProjects(input: {
  client: ProjectClient
  anchor: TaskfeedRpcClient
  anchorDirectory: string
  signal: AbortSignal
}): Promise<ProjectCatalogEntry[]> {
  const projects = await withRequestTimeout(input.signal, 12_000, (signal) =>
    input.client.project.list({ archived: true }, { signal }),
  )
  const entries = await mapLimit(projects, 4, async (project) => {
    const ref = fallbackRef(project)
    if (!ref) {
      return undefined
    }
    if (project.time.archived !== undefined) return row(project, ref, "available", null, null)

    if (typeof input.client.worktree?.list === "function") {
      let worktrees
      try {
        worktrees = await withRequestTimeout(input.signal, 12_000, (signal) =>
          input.client.worktree!.list({ projectID: project.id }, { signal }),
        )
      } catch {
        return row(project, ref, "unavailable", "checkout_unavailable", null)
      }
      const canonicalRows = worktrees.filter((item) => item.strategy === undefined)
      if (canonicalRows.length !== 1 || canonicalRows[0]?.directory !== project.canonical) {
        return row(project, ref, "unavailable", "stale_project", null)
      }
    }

    let inspection
    try {
      inspection = await withRequestTimeout(input.signal, 12_000, (signal) =>
        input.anchor.inspectProject(ref, { location: { directory: input.anchorDirectory }, signal }),
      )
    } catch {
      return row(project, ref, "unavailable", "state_unavailable", null)
    }
    if (inspection.issue !== null && inspection.issue !== "invalid_config") {
      return row(project, ref, "unavailable", inspection.issue, inspection)
    }
    return row(project, ref, "available", inspection.issue, inspection)
  })
  return entries.filter((entry): entry is ProjectCatalogEntry => entry !== undefined)
}

export async function anchorForCurrentLocation(
  client: OpenCodeClient,
  currentDirectory: string,
  signal: AbortSignal,
): Promise<{ project: ProjectRef; directory: string }> {
  const location = await withRequestTimeout(signal, 12_000, (requestSignal) =>
    client.location.get({ location: { directory: currentDirectory } }, { signal: requestSignal }),
  )
  const project = ProjectRefSchema.parse({ id: location.project.id, canonical: location.project.canonical })
  if (location.directory !== currentDirectory && location.directory !== project.canonical) {
    throw new Error("OpenCode returned a different location than the requested anchor")
  }
  return { project, directory: location.directory }
}

export function taskfeedRpc(client: OpenCodeClient): TaskfeedRpcClient {
  return client.rpc(TaskfeedRpc)
}

export type NativeProjectList = ProjectListOutput
