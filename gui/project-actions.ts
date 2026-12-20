import type { TaskfeedSnapshot, ProjectRef } from "./types.js"
import type { TaskfeedActionRpc, TaskfeedActionUI } from "./actions.js"
import { TaskfeedDesktopActions } from "./actions.js"

export interface BoardActionScope {
  readonly project: ProjectRef
  readonly rpc: TaskfeedActionRpc
  actionable(): boolean
  apply(snapshot: TaskfeedSnapshot): boolean
}

/**
 * Bind GUI actions to the server and project whose snapshot is currently validated. A reconnect or
 * project switch leaves an outstanding action inert instead of redirecting it to the new board.
 */
export function createProjectBoardActions(input: {
  readonly board: { scope(): BoardActionScope | undefined }
  readonly ui: TaskfeedActionUI
  readonly onSnapshot: (snapshot: TaskfeedSnapshot) => void
}): TaskfeedDesktopActions | undefined {
  const scope = input.board.scope()
  if (!scope) return undefined
  return new TaskfeedDesktopActions({
    rpc: () => scope.rpc,
    directory: scope.project.canonical,
    ui: input.ui,
    scopeCurrent: () => scope.actionable(),
    onSnapshot: (snapshot) => {
      if (scope.apply(snapshot)) input.onSnapshot(snapshot)
    },
  })
}

/** Aggregate detail actions always target the job's owning canonical project, never the session anchor. */
export function createAggregateJobActions(input: {
  readonly rpc: TaskfeedActionRpc
  readonly directory: string
  readonly ui: TaskfeedActionUI
  readonly onSnapshot: (snapshot: TaskfeedSnapshot) => void
  readonly scopeCurrent?: () => boolean
}): TaskfeedDesktopActions {
  return new TaskfeedDesktopActions({
    rpc: () => input.rpc,
    directory: input.directory,
    ui: input.ui,
    scopeCurrent: input.scopeCurrent,
    onSnapshot: input.onSnapshot,
  })
}
