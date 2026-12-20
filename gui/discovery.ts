import type { HostTarget, HostTransport } from "./host.js"
import type { ProjectCatalogEntry, ProjectInspection, ProjectRef } from "./types.js"
import { TaskfeedApi } from "./api.js"
import { parseLocation, parsePluginList, parseProjectRef, matchesProjectLocation } from "./validate.js"

export interface ProjectListEntry {
  readonly id: string
  readonly canonical: string
  readonly name?: string
  readonly archived: boolean
}

function abortError(): Error {
  const error = new Error("Taskfeed activation was cancelled")
  error.name = "AbortError"
  return error
}

export async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError()
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(abortError())
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true })
    timer = setTimeout(() => {
      timer = undefined
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, milliseconds)
  })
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

export async function anchorForCurrentLocation(input: {
  transport: HostTransport
  server: string
  directory: string
  signal?: AbortSignal
}): Promise<{ project: ProjectRef; directory: string }> {
  if (input.signal?.aborted) throw abortError()
  const api = new TaskfeedApi(input.transport, { server: input.server, directory: input.directory })
  const raw = await api.request("GET", "/api/location", undefined, 12, input.directory)
  const location = parseLocation(raw)
  if (!location) throw new Error("OpenCode returned an invalid location")
  if (location.directory !== input.directory && location.directory !== location.project.canonical) {
    throw new Error("OpenCode returned a different location than the requested anchor")
  }
  return { project: location.project, directory: location.directory }
}

export async function defaultLocation(input: {
  transport: HostTransport
  server: string
}): Promise<{ project: ProjectRef; directory: string }> {
  const api = new TaskfeedApi(input.transport, { server: input.server })
  const raw = await api.request("GET", "/api/location", undefined, 12, undefined)
  const location = parseLocation(raw)
  if (!location) throw new Error("OpenCode returned an invalid default location")
  return { project: location.project, directory: location.directory }
}

export async function verifyLocation(input: {
  transport: HostTransport
  server: string
  project: ProjectRef
  directory?: string
  timeout?: number
}): Promise<{ ok: true; directory: string } | { ok: false; reason: "location_mismatch" | "unavailable" }> {
  const directory = input.directory ?? input.project.canonical
  try {
    const api = new TaskfeedApi(input.transport, { server: input.server, directory })
    const raw = await api.request("GET", "/api/location", undefined, input.timeout ?? 12, directory)
    const location = parseLocation(raw)
    if (!location || !matchesProjectLocation(location, input.project, directory)) {
      return { ok: false, reason: "location_mismatch" }
    }
    return { ok: true, directory }
  } catch {
    return { ok: false, reason: "unavailable" }
  }
}

export async function waitForTaskfeed(input: {
  transport: HostTransport
  server: string
  directory: string
  signal?: AbortSignal
  timeoutMs?: number
  pollMs?: number
}): Promise<boolean> {
  const timeoutMs = input.timeoutMs ?? 5_000
  const pollMs = input.pollMs ?? 250
  const deadline = Date.now() + timeoutMs
  const api = new TaskfeedApi(input.transport, { server: input.server, directory: input.directory })
  while (Date.now() < deadline) {
    if (input.signal?.aborted) throw abortError()
    try {
      const raw = await api.request("GET", "/api/plugin", undefined, Math.min(1_000, Math.max(1, deadline - Date.now())), input.directory)
      const plugins = parsePluginList(raw)
      if (plugins?.some((plugin) => plugin.id === "taskfeed" && plugin.state?.status === "active")) return true
    } catch {
      if (input.signal?.aborted) throw abortError()
    }
    await delay(pollMs, input.signal)
  }
  return false
}

export async function listProjectEntries(input: {
  transport: HostTransport
  server: string
}): Promise<readonly ProjectListEntry[]> {
  const api = new TaskfeedApi(input.transport, { server: input.server })
  const raw = await api.request("GET", "/api/project?archived=true", undefined, 12, undefined)
  if (!Array.isArray(raw)) throw new Error("OpenCode returned an invalid project list")
  const entries: ProjectListEntry[] = []
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue
    const value = item as Record<string, unknown>
    const project = parseProjectRef(value)
    if (!project) continue
    const time = typeof value.time === "object" && value.time !== null ? value.time as Record<string, unknown> : {}
    entries.push({
      id: project.id,
      canonical: project.canonical,
      ...(typeof value.name === "string" && value.name.trim() ? { name: value.name.trim() } : {}),
      archived: time.archived !== undefined,
    })
  }
  return entries
}

function projectDisplayName(project: Pick<ProjectListEntry, "name" | "canonical">): string {
  if (project.name?.trim()) return project.name.trim()
  return project.canonical.split(/[\\/]/u).filter(Boolean).at(-1) ?? project.canonical
}

function row(input: {
  project: Pick<ProjectListEntry, "name" | "canonical">
  archived: boolean
  ref: ProjectRef
  availability: ProjectCatalogEntry["availability"]
  issue: ProjectCatalogEntry["issue"]
  inspection: ProjectInspection | null
  active?: boolean
}): ProjectCatalogEntry {
  return {
    project: input.ref,
    name: projectDisplayName(input.project),
    archived: input.archived,
    availability: input.availability,
    issue: input.issue,
    inspection: input.inspection,
    active: input.active ?? false,
  }
}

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

function entryRank(entry: ProjectCatalogEntry): number {
  return (entry.archived ? 0 : 4) + (entry.availability === "available" ? 2 : 0) + (entry.active ? 1 : 0)
}

export async function discoverTaskfeedProjects(input: {
  transport: HostTransport
  server: string
  anchorDirectory: string
  signal?: AbortSignal
  projects?: readonly ProjectListEntry[]
}): Promise<ProjectCatalogEntry[]> {
  const projects = input.projects ?? await listProjectEntries(input)
  const anchor = new TaskfeedApi(input.transport, { server: input.server, directory: input.anchorDirectory })
  const entries = await mapLimit(projects, 4, async (project): Promise<ProjectCatalogEntry | undefined> => {
    const ref = parseProjectRef(project)
    if (!ref) return undefined
    const archived = project.archived
    let inspection: ProjectInspection
    try {
      inspection = await anchor.inspectProject(ref, input.anchorDirectory)
    } catch {
      return row({ project, archived, ref, availability: "unavailable", issue: "state_unavailable", inspection: null })
    }
    const normalized = inspection.project
    if (inspection.issue !== null && inspection.issue !== "invalid_config") {
      return row({ project, archived, ref: normalized, availability: "unavailable", issue: inspection.issue, inspection })
    }
    return row({ project, archived, ref: normalized, availability: "available", issue: inspection.issue, inspection })
  })
  const result: ProjectCatalogEntry[] = []
  const index = new Map<string, number>()
  for (const entry of entries) {
    if (!entry) continue
    const existing = index.get(entry.project.canonical)
    if (existing === undefined) {
      index.set(entry.project.canonical, result.length)
      result.push(entry)
    } else if (entryRank(entry) > entryRank(result[existing]!)) {
      result[existing] = entry
    }
  }
  return result
}

export async function activateTaskfeedEntry(input: {
  transport: HostTransport
  server: string
  entry: ProjectCatalogEntry
  signal?: AbortSignal
}): Promise<ProjectCatalogEntry> {
  const { entry } = input
  if (
    entry.archived ||
    entry.availability !== "available" ||
    entry.inspection === null ||
    !entry.inspection.shouldActivate
  ) {
    return entry
  }
  try {
    const location = await verifyLocation({
      transport: input.transport,
      server: input.server,
      project: entry.project,
      directory: entry.project.canonical,
    })
    if (location.ok === false) {
      if (location.reason === "unavailable" && input.signal?.aborted) return entry
      return { ...entry, availability: "unavailable", issue: "stale_project", active: false }
    }
    const active = await waitForTaskfeed({
      transport: input.transport,
      server: input.server,
      directory: entry.project.canonical,
      signal: input.signal,
    })
    return active
      ? { ...entry, active: true }
      : { ...entry, availability: "unavailable", issue: "state_unavailable", active: false }
  } catch {
    return input.signal?.aborted
      ? entry
      : { ...entry, availability: "unavailable", issue: "state_unavailable", active: false }
  }
}

export async function restoreTaskfeedProjects(input: {
  transport: HostTransport
  server: string
  currentDirectory?: string
  signal: AbortSignal
}): Promise<ProjectCatalogEntry[]> {
  const anchor = input.currentDirectory
    ? await anchorForCurrentLocation({
      transport: input.transport,
      server: input.server,
      directory: input.currentDirectory,
      signal: input.signal,
    })
    : await defaultLocation({ transport: input.transport, server: input.server })
  if (input.signal.aborted) throw abortError()
  const discovered = await discoverTaskfeedProjects({
    transport: input.transport,
    server: input.server,
    anchorDirectory: anchor.directory,
    signal: input.signal,
  })
  return await mapLimit(discovered, 4, async (entry) =>
    await activateTaskfeedEntry({ transport: input.transport, server: input.server, entry, signal: input.signal }),
  )
}

export interface ActivationControllerInput {
  readonly transport: HostTransport
  readonly server: string
  readonly currentDirectory?: () => string | undefined
  readonly onResult: (rows: readonly ProjectCatalogEntry[]) => void
  readonly onError?: () => void
}

export class TaskfeedActivationController {
  private controller?: AbortController
  private inFlight?: Promise<void>
  private disposed = false

  private readonly input: ActivationControllerInput

  constructor(input: ActivationControllerInput) {
    this.input = input
  }

  restore(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.inFlight) return this.inFlight
    const controller = new AbortController()
    this.controller = controller
    this.inFlight = restoreTaskfeedProjects({
      transport: this.input.transport,
      server: this.input.server,
      currentDirectory: this.input.currentDirectory?.(),
      signal: controller.signal,
    })
      .then((rows) => {
        if (!this.disposed && !controller.signal.aborted) this.input.onResult(rows)
      })
      .catch(() => {
        if (!this.disposed && !controller.signal.aborted) this.input.onError?.()
      })
      .finally(() => {
        if (this.controller === controller) this.controller = undefined
        this.inFlight = undefined
      })
    return this.inFlight
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.controller?.abort()
    this.controller = undefined
  }
}

export type { HostTarget }
