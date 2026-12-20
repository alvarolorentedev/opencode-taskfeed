import type { OpenCodeClient, Project } from "@opencode/client/promise"
import type { RpcClient } from "@opencode/client/promise"
import type { TaskfeedSnapshot } from "../ui/contracts.js"
import { ProjectRefSchema, type ProjectCatalogEntry, type ProjectRef } from "../project-contract.js"
import { TaskfeedRpc, type TaskfeedRpcDefinition } from "../rpc.js"
import { withRequestTimeout } from "./request.js"

export type TaskfeedRpcClient = RpcClient<TaskfeedRpcDefinition>

export interface ProjectClient {
  readonly project: OpenCodeClient["project"]
  /** Optional so registry discovery can rely on server-side inspection on hosts without a worktree namespace. */
  readonly worktree?: OpenCodeClient["worktree"]
}

/** A server-scoped project row supplied by a host's synced project list instead of a native client namespace. */
export interface ProjectListEntry {
  readonly id: string
  readonly canonical: string
  readonly name?: string
  readonly archived?: boolean
}

/** The host-synced project store (`Data.project` in the GUI/TUI clients). Reduced hosts may omit it. */
export interface SyncedProjectStore {
  readonly list: () => readonly {
    readonly id: string
    readonly canonical: string
    readonly name?: string
    readonly time?: { readonly archived?: unknown }
  }[]
  readonly sync?: () => Promise<unknown>
}

/** Read the host-synced project list, or [] when this host has no such store, without throwing. */
export async function readSyncedProjectList(
  store: SyncedProjectStore | undefined,
): Promise<readonly ProjectListEntry[]> {
  if (!store || typeof store.list !== "function") return []
  await store.sync?.().catch(() => {})
  return store.list().map((item) => ({
    id: item.id,
    canonical: item.canonical,
    name: item.name,
    archived: item.time?.archived !== undefined,
  }))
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

/** Two project references identify the same project when their canonical checkout matches; the native id is metadata. */
export function sameProject(
  left?: Pick<ProjectRef, "canonical">,
  right?: Pick<ProjectRef, "canonical">,
): boolean {
  return Boolean(left && right && left.canonical === right.canonical)
}

/** True when a native location response still describes the expected project (and directory). */
export function matchesProjectLocation(
  location: { readonly directory: string; readonly project: Pick<ProjectRef, "id" | "canonical"> },
  project: Pick<ProjectRef, "id" | "canonical">,
  directory: string = project.canonical,
): boolean {
  return location.directory === directory && sameProject(location.project, project)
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

function projectName(project: Pick<Project, "name" | "canonical">): string {
  if (project.name?.trim()) return project.name.trim()
  return project.canonical.split(/[\\/]/u).filter(Boolean).at(-1) ?? project.canonical
}

function fallbackRef(project: Pick<Project, "id" | "canonical">): ProjectRef | undefined {
  const parsed = ProjectRefSchema.safeParse({ id: project.id, canonical: project.canonical })
  return parsed.success ? parsed.data : undefined
}

function listedProject(project: Project): ProjectListEntry {
  return {
    id: project.id,
    canonical: project.canonical,
    name: project.name,
    archived: project.time.archived !== undefined,
  }
}

function row(
  project: Pick<ProjectListEntry, "name" | "canonical">,
  archived: boolean,
  ref: ProjectRef,
  availability: ProjectCatalogEntry["availability"],
  issue: ProjectCatalogEntry["issue"],
  inspection: ProjectCatalogEntry["inspection"],
  active = false,
): ProjectCatalogEntry {
  return {
    project: ref,
    name: projectName(project),
    archived,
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
  /** Host-synced server projects, used when the client has no native project namespace. */
  projects?: readonly ProjectListEntry[]
}): Promise<ProjectCatalogEntry[]> {
  const projects = input.projects ?? (await withRequestTimeout(input.signal, 12_000, (signal) =>
    input.client.project.list({ archived: true }, { signal }),
  )).map(listedProject)
  const entries = await mapLimit(projects, 4, async (project) => {
    const ref = fallbackRef(project)
    if (!ref) {
      return undefined
    }
    const archived = project.archived === true
    let inspection
    try {
      inspection = await withRequestTimeout(input.signal, 12_000, (signal) =>
        input.anchor.inspectProject(ref, { location: { directory: input.anchorDirectory }, signal }),
      )
    } catch {
      return row(project, archived, ref, "unavailable", "state_unavailable", null)
    }
    const normalized = inspection.project
    if (inspection.issue !== null && inspection.issue !== "invalid_config") {
      return row(project, archived, normalized, "unavailable", inspection.issue, inspection)
    }
    return row(project, archived, normalized, "available", inspection.issue, inspection)
  })
  // The server resolves symlinks, linked worktrees and host-specific ids to one canonical checkout.
  const result: ProjectCatalogEntry[] = []
  const index = new Map<string, number>()
  for (const entry of entries) {
    if (!entry) continue
    const existing = index.get(entry.project.canonical)
    if (existing === undefined) {
      index.set(entry.project.canonical, result.length)
      result.push(entry)
      continue
    }
    const current = result[existing]!
    if (entryRank(entry) > entryRank(current)) result[existing] = entry
  }
  return result
}

/**
 * Whether a catalog row belongs in global supervision. Unconfigured OpenCode projects are absent;
 * archived configuration stays only while it still carries work.
 */
export function isSupervisedEntry(entry: ProjectCatalogEntry): boolean {
  const inspection = entry.inspection
  if (!inspection) return false
  if (entry.archived) return inspection.shouldActivate
  if (entry.availability === "unavailable") return false
  return inspection.shouldActivate || inspection.config === "valid" || inspection.config === "invalid"
}

export function supervisedEntries(
  entries: readonly ProjectCatalogEntry[],
  previous: readonly ProjectCatalogEntry[] = [],
): ProjectCatalogEntry[] {
  const known = new Set(previous.map((entry) => entry.project.canonical))
  return entries.filter((entry) =>
    isSupervisedEntry(entry) ||
    (entry.availability === "unavailable" && known.has(entry.project.canonical)),
  )
}

function entryRank(entry: ProjectCatalogEntry) {
  return (entry.archived ? 0 : 4) + (entry.availability === "available" ? 2 : 0) + (entry.active ? 1 : 0)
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
