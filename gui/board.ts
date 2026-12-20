import type { HostTransport } from "./host.js"
import type { ProjectRef, TaskfeedSnapshot } from "./types.js"
import { TaskfeedApi, actionRpcFor } from "./api.js"
import type { TaskfeedActionRpc } from "./actions.js"
import { verifyLocation, waitForTaskfeed } from "./discovery.js"
import { errorMessage, parseProjectRef, sameProject } from "./validate.js"

export interface ProjectBoardState {
  readonly project?: ProjectRef
  readonly snapshot?: TaskfeedSnapshot
  /** Server key whose read produced the current snapshot. */
  readonly server?: string
  /** Connection token whose read produced the current snapshot. */
  readonly connection?: number
  readonly loading: boolean
  readonly error?: string
  /** A cached snapshot is readable but no longer validated for the active project and connection. */
  readonly stale: boolean
}

export interface ProjectBoardServer {
  readonly connected: boolean
  readonly key: string
  readonly connection: number
}

export interface ProjectBoardActionScope {
  readonly server: string
  readonly project: ProjectRef
  readonly rpc: TaskfeedActionRpc
  actionable: () => boolean
  apply: (snapshot: TaskfeedSnapshot) => boolean
}

export interface ProjectBoardInput {
  readonly transport: HostTransport
  readonly server: () => ProjectBoardServer | undefined
  readonly anchorDirectory: () => string
  readonly showAll: () => boolean
  readonly onState: (state: ProjectBoardState) => void
  readonly onSnapshot: (snapshot: TaskfeedSnapshot) => void
}

/** Mutations require a snapshot validated for the active project and connection; a stale cache stays read-only. */
export function projectBoardMutable(state: ProjectBoardState, server?: ProjectBoardServer): boolean {
  return Boolean(
    server?.connected &&
    !state.loading &&
    !state.error &&
    !state.stale &&
    state.server === server.key &&
    state.connection === server.connection &&
    sameProject(state.project, state.snapshot?.project),
  )
}

/** A scoped action may only run while the validated snapshot still belongs to its target and connection. */
export function projectBoardActionable(
  state: ProjectBoardState,
  target: ProjectRef,
  server?: ProjectBoardServer,
): boolean {
  return projectBoardMutable(state, server) &&
    sameProject(state.project, target) &&
    sameProject(state.snapshot?.project, target)
}

/**
 * Owns the current-project board state. Every read is bound to a generation, server connection and
 * canonical project; a failed or mismatched read keeps the last snapshot readable as stale but never
 * mutable.
 */
export class ProjectBoardController {
  private readonly input: ProjectBoardInput
  private state: ProjectBoardState = { loading: false, stale: false }
  private generation = 0
  /** Monotonic board lifetime marker; leaving, disconnecting or disposing invalidates captured action scopes. */
  private scopeEpoch = 0
  private disposed = false

  constructor(input: ProjectBoardInput) {
    this.input = input
  }

  /** Clear the board when leaving the current project (All projects or no target). */
  reset(): void {
    if (this.disposed) return
    this.generation++
    this.scopeEpoch++
    this.publish({ loading: false, stale: false })
  }

  /** Keep the last snapshot readable but stale while the host reports a disconnected server. */
  disconnected(): void {
    if (this.disposed) return
    this.generation++
    this.scopeEpoch++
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
      server: changed ? undefined : this.state.server,
      connection: changed ? undefined : this.state.connection,
      loading: true,
      error: changed ? undefined : this.state.error,
      stale: changed ? false : this.state.stale,
    })
    try {
      const result = await this.read(target, server)
      if (!this.accept(generation, server, target)) return
      this.publish({
        project: result.project,
        snapshot: result.snapshot,
        server: server.key,
        connection: server.connection,
        loading: false,
        stale: false,
      })
      this.input.onSnapshot(result.snapshot)
    } catch (error) {
      this.fail(generation, errorMessage(error))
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
    const project = this.state.project
    const epoch = this.scopeEpoch
    const api = new TaskfeedApi(this.input.transport, { server: server.key, directory: project.canonical })
    const rpc = actionRpcFor(api)
    return {
      server: server.key,
      project,
      rpc,
      actionable: () => {
        if (this.disposed || this.scopeEpoch !== epoch) return false
        const active = this.input.server()
        return Boolean(
          active?.connected &&
          active.key === server.key &&
          active.connection === server.connection &&
          projectBoardActionable(this.state, project, active),
        )
      },
      apply: (snapshot) => this.applySnapshot(snapshot, server, project, epoch),
    }
  }

  private applySnapshot(
    snapshot: TaskfeedSnapshot,
    origin: { key: string; connection: number },
    project: ProjectRef,
    epoch: number,
  ): boolean {
    if (this.disposed || this.input.showAll()) return false
    const active = this.input.server()
    if (
      !active?.connected ||
      active.key !== origin.key ||
      active.connection !== origin.connection ||
      this.state.server !== origin.key ||
      this.state.connection !== origin.connection ||
      this.scopeEpoch !== epoch ||
      !sameProject(this.state.project, project) ||
      !projectBoardMutable(this.state, active) ||
      !sameProject(this.state.project, snapshot.project)
    ) return false
    this.publish({ ...this.state, snapshot, error: undefined, stale: false })
    return true
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    this.scopeEpoch++
  }

  private accept(generation: number, server: ProjectBoardServer, target: ProjectRef | undefined): boolean {
    if (this.disposed || generation !== this.generation || this.input.showAll()) return false
    const active = this.input.server()
    if (!active?.connected || active.key !== server.key || active.connection !== server.connection) return false
    return target === undefined || sameProject(this.state.project, target)
  }

  private fail(generation: number, message: string): void {
    if (this.disposed || generation !== this.generation || this.input.showAll()) return
    this.publish({ ...this.state, loading: false, error: message, stale: Boolean(this.state.snapshot) })
  }

  private async read(
    target: ProjectRef | undefined,
    server: ProjectBoardServer,
  ): Promise<{ project: ProjectRef; snapshot: TaskfeedSnapshot }> {
    if (!target) {
      let snapshot: TaskfeedSnapshot
      try {
        snapshot = await new TaskfeedApi(this.input.transport, {
          server: server.key,
          directory: this.input.anchorDirectory(),
        }).getSnapshot(this.input.anchorDirectory())
      } catch (error) {
        throw new Error(`Could not load this session's Taskfeed project: ${errorMessage(error)}`)
      }
      const project = parseProjectRef({
        id: snapshot.project.id,
        canonical: snapshot.project.canonical,
      })
      if (!project) throw new Error("Taskfeed returned an invalid project identity")
      if (this.state.project && !sameProject(this.state.project, project)) {
        throw new Error("Taskfeed returned a different project than this session's active project")
      }
      return { project, snapshot }
    }
    const location = await verifyLocation({
      transport: this.input.transport,
      server: server.key,
      project: target,
      directory: target.canonical,
    })
    if (!location.ok) {
      throw new Error(location.reason === "location_mismatch"
        ? "OpenCode project identity changed; refusing to open this Taskfeed project"
        : "OpenCode project location is unavailable; refusing to open this Taskfeed project")
    }
    const active = await waitForTaskfeed({
      transport: this.input.transport,
      server: server.key,
      directory: target.canonical,
    })
    if (!active) throw new Error("Taskfeed did not become active in this project")
    const snapshot = await new TaskfeedApi(this.input.transport, {
      server: server.key,
      directory: target.canonical,
    }).getSnapshot(target.canonical)
    if (!sameProject(snapshot.project, target)) {
      throw new Error("Taskfeed returned a different project than the selected registry entry")
    }
    return { project: target, snapshot }
  }

  private publish(state: ProjectBoardState): void {
    this.state = state
    if (!this.disposed) this.input.onState(state)
  }
}
