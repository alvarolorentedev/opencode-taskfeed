import type { TaskfeedSnapshot } from "../ui/contracts.js"
import type { ProjectBoardController } from "../client/project-board.js"
import { TaskfeedRpc } from "../rpc.js"
import { TaskfeedDesktopActions, type TaskfeedActionUI } from "./actions.js"

/**
 * Bind GUI actions to the client and project whose snapshot is currently validated. A reconnect or
 * project switch leaves an outstanding action inert instead of redirecting it to the new board.
 */
export function createProjectBoardActions(input: {
  readonly board: ProjectBoardController
  readonly ui: TaskfeedActionUI
  readonly onSnapshot: (snapshot: TaskfeedSnapshot) => void
}): TaskfeedDesktopActions | undefined {
  const scope = input.board.scope()
  if (!scope) return undefined
  const rpc = scope.client.rpc(TaskfeedRpc)
  return new TaskfeedDesktopActions({
    rpc: () => rpc,
    directory: scope.project.canonical,
    ui: input.ui,
    scopeCurrent: scope.actionable,
    onSnapshot: (snapshot) => {
      if (scope.apply(snapshot)) input.onSnapshot(snapshot)
    },
  })
}
