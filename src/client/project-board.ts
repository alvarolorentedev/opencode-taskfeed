import type { OpenCodeClient } from "@opencode/client/promise"
import type { TaskfeedSnapshot } from "../ui/contracts.js"
import type { ProjectRef } from "../project-contract.js"
import { waitForTaskfeed } from "./activation.js"
import { nativeProjectCapabilities, resolveCurrentProject, taskfeedRpc } from "./projects.js"
import { withRequestTimeout } from "./request.js"

export interface ProjectBoardState {
  readonly project?: ProjectRef
  readonly snapshot?: TaskfeedSnapshot
  /** Client whose read produced the current snapshot. */
  readonly client?: OpenCodeClient
  readonly loading: boolean
  readonly error?: string
  /** A cached snapshot is readable but no longer validated for the active project and connection. */
  readonly stale: boolean
}

export interface ProjectBoardServer {
  readonly connected: boolean
  readonly client: OpenCodeClient
}

/** An action scope bound to the validated connection and project that opened it. */
export interface ProjectBoardActionScope {
  readonly client: OpenCodeClient
  readonly project: ProjectRef
  readonly actionable: () => boolean
  readonly apply: (snapshot: TaskfeedSnapshot) => boolean
}

export interface ProjectBoardInput {
  readonly server: () => ProjectBoardServer | undefined
  readonly anchorDirectory: () => string
  readonly autoResolve: boolean
  readonly showAll: () => boolean
  readonly onState: (state: ProjectBoardState) => void
  readonly onSnapshot: (snapshot: TaskfeedSnapshot) => void
}

export function sameProject(left?: ProjectRef, right?: ProjectRef): boolean {
  return Boolean(left && right && left.id === right.id && left.canonical === right.canonical)
}

/** Mutations require a snapshot validated for the active project and connection; a stale cache stays read-only. */
export function projectBoardMutable(state: ProjectBoardState, server?: ProjectBoardServer): boolean {
  return Boolean(
    server?.connected &&
    !state.loading &&
    !state.error &&
    !state.stale &&
    state.client === server.client &&
    sameProject(state.project, state.snapshot?.project),
  )
}

/** A scoped action may only run while the validated snapshot still belongs to its target and connection. */
export function projectBoardActionable(
  state: ProjectBoardState,
  target: ProjectRef,
  server?: ProjectBoardServer,
): boolean {
  return Boolean(
    server?.connected &&
    !state.loading &&
    !state.error &&
    !state.stale &&
    state.client === server.client &&
    sameProject(state.project, target) &&
    sameProject(state.snapshot?.project, target),
  )
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Owns the current-project board state. Every read is bound to a generation, server client and canonical
 * project; a failed or mismatched read keeps the last snapshot readable as stale but never mutable.
 */
export class ProjectBoardController {
  private readonly input: ProjectBoardInput
  private state: ProjectBoardState = { loading: false, stale: false }
  private generation = 0
  /** Monotonic board lifetime marker; leaving, disconnecting or disposing invalidates captured action scopes. */
  private scopeEpoch = 0
  private controller?: AbortController
  private disposed = false

  constructor(input: ProjectBoardInput) {
    this.input = input
  }

  /** Clear the board when leaving the current project (All projects or no target). */
  reset(): void {
    if (this.disposed) return
    this.generation++
    this.scopeEpoch++
    this.controller?.abort()
    this.controller = undefined
    this.publish({ loading: false, stale: false })
  }

  /** Keep the last snapshot readable but stale while the host reports a disconnected server. */
  disconnected(): void {
    if (this.disposed) return
    this.generation++
    this.scopeEpoch++
    this.controller?.abort()
    this.controller = undefined
    this.publish({
      ...this.state,
      loading: false,
      error: "OpenCode server is disconnected",
      stale: Boolean(this.state.snapshot),
    })
  }

  async load(target: ProjectRef | undefined): Promise<void> {
    if (this.disposed || this.input.showAll()) return
    const generation = ++this.generation
    this.controller?.abort()
    const controller = new AbortController()
    this.controller = controller
    const server = this.input.server()
    if (!server?.connected) {
      this.fail(generation, "OpenCode server is disconnected")
      return
    }
    const changed = target !== undefined && !sameProject(this.state.project, target)
    // A different target means leaving the current project; routine refreshes keep the same scope valid.
    if (changed) this.scopeEpoch++
    this.publish({
      project: target ?? this.state.project,
      snapshot: changed ? undefined : this.state.snapshot,
      client: changed ? undefined : this.state.client,
      loading: true,
      error: changed ? undefined : this.state.error,
      stale: changed ? false : this.state.stale,
    })
    try {
      const result = await this.read(target, server, controller.signal)
      if (!this.accept(generation, server, target, controller.signal)) return
      this.publish({
        project: result.project,
        snapshot: result.snapshot,
        client: server.client,
        loading: false,
        stale: false,
      })
      this.input.onSnapshot(result.snapshot)
    } catch (error) {
      if (controller.signal.aborted) return
      this.fail(generation, errorText(error))
    } finally {
      if (this.controller === controller) this.controller = undefined
    }
  }

  /**
   * Bind actions to the validated connection, project and board lifetime. A later reconnect, project
   * switch, leave or disposal makes an outstanding action inert instead of redirecting it or letting
   * its late response replace the new board.
   */
  scope(): ProjectBoardActionScope | undefined {
    if (this.disposed || this.input.showAll()) return undefined
    const server = this.input.server()
    if (!server || !this.state.project || !projectBoardMutable(this.state, server)) return undefined
    const client = server.client
    const project = this.state.project
    const epoch = this.scopeEpoch
    return {
      client,
      project,
      actionable: () =>
        !this.disposed &&
        this.scopeEpoch === epoch &&
        this.input.server()?.client === client &&
        projectBoardActionable(this.state, project, this.input.server()),
      apply: (snapshot) => this.apply(snapshot, { client, project, epoch }),
    }
  }

  /**
   * Accept a snapshot returned by an action only while the active board is still valid.
   * When the action's origin is given, the board must still be bound to that exact client, project
   * and board lifetime.
   */
  apply(
    snapshot: TaskfeedSnapshot,
    origin?: { client: OpenCodeClient; project: ProjectRef; epoch: number },
  ): boolean {
    if (this.disposed || this.input.showAll()) return false
    const server = this.input.server()
    if (
      origin &&
      (!server?.connected ||
        server.client !== origin.client ||
        this.state.client !== origin.client ||
        this.scopeEpoch !== origin.epoch ||
        !sameProject(this.state.project, origin.project))
    ) return false
    if (!projectBoardMutable(this.state, server)) return false
    if (!sameProject(this.state.project, snapshot.project)) return false
    this.publish({ ...this.state, snapshot, error: undefined, stale: false })
    return true
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    this.controller?.abort()
    this.controller = undefined
  }

  private accept(
    generation: number,
    server: ProjectBoardServer,
    target: ProjectRef | undefined,
    signal: AbortSignal,
  ): boolean {
    if (this.disposed || generation !== this.generation || signal.aborted || this.input.showAll()) return false
    const active = this.input.server()
    if (!active?.connected || active.client !== server.client) return false
    return target === undefined || sameProject(this.state.project, target)
  }

  private fail(generation: number, message: string): void {
    if (this.disposed || generation !== this.generation || this.input.showAll()) return
    this.publish({ ...this.state, loading: false, error: message, stale: Boolean(this.state.snapshot) })
  }

  private async read(
    target: ProjectRef | undefined,
    server: ProjectBoardServer,
    signal: AbortSignal,
  ): Promise<{ project: ProjectRef; snapshot: TaskfeedSnapshot }> {
    const capabilities = nativeProjectCapabilities(server.client)
    if (!target) {
      let resolved: Awaited<ReturnType<typeof resolveCurrentProject>>
      try {
        resolved = await resolveCurrentProject({
          client: server.client,
          directory: this.input.anchorDirectory(),
          signal,
        })
      } catch (error) {
        throw new Error(`Could not load this session's Taskfeed project: ${errorText(error)}`)
      }
      if (this.state.project && !sameProject(this.state.project, resolved.project)) {
        throw new Error("Taskfeed returned a different project than this session's active project")
      }
      return resolved
    }
    if (capabilities.location) {
      const location = await withRequestTimeout(signal, 12_000, (requestSignal) =>
        server.client.location.get({ location: { directory: target.canonical } }, { signal: requestSignal }),
      )
      if (
        location.directory !== target.canonical ||
        location.project.id !== target.id ||
        location.project.canonical !== target.canonical
      ) throw new Error("OpenCode project identity changed; refusing to open this Taskfeed project")
    }
    if (capabilities.plugin) {
      const active = await waitForTaskfeed(server.client, target.canonical, signal)
      if (!active) throw new Error("Taskfeed did not become active in this project")
    }
    const snapshot = await withRequestTimeout(signal, 12_000, (requestSignal) =>
      taskfeedRpc(server.client).getSnapshot(
        {},
        { location: { directory: target.canonical }, signal: requestSignal },
      ),
    )
    if (snapshot.project.id !== target.id || snapshot.project.canonical !== target.canonical) {
      throw new Error("Taskfeed returned a different project than the selected registry entry")
    }
    return { project: target, snapshot }
  }

  private publish(state: ProjectBoardState): void {
    this.state = state
    if (!this.disposed) this.input.onState(state)
  }
}
