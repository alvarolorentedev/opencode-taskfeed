import type { RpcClient } from "@opencode/client/promise"
import { usePlugin } from "@opencode/plugin/tui"
import { TaskfeedRpc, type TaskfeedRpcDefinition } from "../rpc.js"
import { TUI_COMMAND, TUI_DASHBOARD_PAGE } from "../commands.js"

const PAGE = TUI_COMMAND
export type TaskfeedRpcClient = RpcClient<TaskfeedRpcDefinition>
export type TaskfeedTuiContext = ReturnType<typeof usePlugin>

export function createTaskfeedCommandHandler(
  context: TaskfeedTuiContext,
  rpc: () => TaskfeedRpcClient,
  location: () => { directory: string },
  toast: (message: string, variant?: "info" | "success" | "warning" | "error") => unknown,
): (input?: string) => Promise<void> {
  return async (input?: string) => {
      const raw = input?.trim() ?? ""
      const command = raw.toLowerCase()
      try {
        if (command === "") {
          context.ui.router.navigate({ type: "plugin", name: TUI_COMMAND })
          return
        }
        if (command === "dashboard") {
          context.ui.router.navigate({ type: "plugin", name: TUI_DASHBOARD_PAGE })
          return
        }
        if (command === "on" || command === "off") {
          await rpc().setAutomation({ enabled: command === "on" }, { location: { directory: location().directory } })
          toast(`Taskfeed automation ${command === "on" ? "enabled" : "disabled"}`, "success")
          return
        }
        if (command === "pause" || command === "resume") {
          await rpc().setPaused({ paused: command === "pause" }, { location: { directory: location().directory } })
          toast(`Taskfeed scheduling ${command === "pause" ? "paused" : "resumed"}`, "success")
          return
        }
        if (command === "refresh") {
          await rpc().refresh({}, { location: { directory: location().directory } })
          toast("Taskfeed refresh requested", "success")
          return
        }
        if (command === "maintenance") {
          const report = await rpc().maintenance({}, { location: { directory: location().directory } })
          await context.ui.dialog.alert({
            title: "Taskfeed maintenance",
            message: report.findings.map((item) => `${item.title}
${item.detail}`).join("\n\n") ||
              "All execution reservations have a known state.",
          })
          return
        }
        if (command.startsWith("enqueue ")) {
          const issueNumber = Number(raw.slice("enqueue ".length).trim())
          if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
            toast("Enter a positive GitHub issue number", "warning")
            return
          }
          await rpc().reEnqueue({ issueNumber }, { location: { directory: location().directory } })
          toast(`Taskfeed checked issue #${issueNumber} for admission`, "success")
          return
        }
      } catch (cause) {
        toast(cause instanceof Error ? cause.message : String(cause), "error")
        return
      }
      context.ui.router.navigate({ type: "plugin", name: PAGE })
    }
  }
