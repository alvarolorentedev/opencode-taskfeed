import type { RpcClient } from "@opencode/client/promise"
import { usePlugin } from "@opencode/plugin/tui"
import { TaskfeedRpc, type TaskfeedRpcDefinition } from "../rpc.js"
import { TUI_COMMAND, TUI_DASHBOARD_PAGE } from "../commands.js"
import type { MaintenanceFinding, ResetReport } from "../core/types.js"

const PAGE = TUI_COMMAND
export type TaskfeedRpcClient = RpcClient<TaskfeedRpcDefinition>
export type TaskfeedTuiContext = ReturnType<typeof usePlugin>

function resetPreview(report: ResetReport): string {
  const lines = [
    `Project: ${report.projectKey}`,
    `Automation: ${report.automationEnabled ? "ENABLED (must be disabled)" : "disabled"}`,
    `Jobs: ${report.jobs.length}`,
    ...report.jobs.slice(0, 12).map(
      (job) =>
        `- ${job.jobID} · #${job.issueNumber} · ${job.status} · session/run ${job.sessionID ?? "none"} · worktree ${job.workspaceDirectory ?? "none"}`,
    ),
    ...(report.jobs.length > 12 ? [`- … ${report.jobs.length - 12} more jobs`] : []),
    `Issue indexes: ${report.indexes.length}`,
    `Pending controls: ${report.controls.length}`,
    `Removal tombstones: ${report.tombstones.length}`,
    `Runtime settings override: ${report.settings ? "yes" : "no"}`,
    `Capacity reservations: ${report.capacity.length}`,
    ...report.capacity.slice(0, 12).map((slot) => `- ${slot.jobID} · ${slot.state} · generation ${slot.generation}`),
    ...(report.capacity.length > 12 ? [`- … ${report.capacity.length - 12} more reservations`] : []),
  ]
  if (report.blocked.length > 0) lines.push("", "Blocked:", ...report.blocked.map((reason) => `- ${reason}`))
  if (report.warnings.length > 0) lines.push("", "Warnings:", ...report.warnings.map((warning) => `- ${warning}`))
  return lines.join("\n")
}

function maintenanceLine(finding: MaintenanceFinding): string {
  const suffix = finding.active ? " · ACTIVE" : finding.requiresOverride ? " · override required" : ""
  return `${finding.title}${suffix}\n${finding.detail}`
}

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
          if (report.findings.length === 0) {
            await context.ui.dialog.alert({
              title: "Taskfeed maintenance",
              message: "No inconsistent Taskfeed state was found for this project.",
            })
            return
          }
          const finding = await context.ui.dialog.select<MaintenanceFinding>({
            title: "Taskfeed maintenance",
            placeholder: "Select a finding to remove",
            options: report.findings.map((item) => ({
              title: item.title,
              value: item,
              description: maintenanceLine(item),
              footer: item.kind,
            })),
          })
          if (!finding) return
          if (finding.kind === "job") {
            if (finding.active) {
              await context.ui.dialog.alert({
                title: "Taskfeed maintenance",
                message: `${finding.title} may still be executing. Resolve or cancel it before deleting the job record.`,
              })
              return
            }
            const confirmed = await context.ui.dialog.confirm({
              title: "Delete inconsistent Taskfeed job",
              message: `${finding.title}\n${finding.detail}\n\nThis removes the job record and its Taskfeed state. Git branches, commits, worktrees, pull requests and native OpenCode sessions are preserved.`,
              label: { confirm: "Delete job", cancel: "Cancel" },
            })
            if (!confirmed) return
            if (finding.requiresOverride) {
              const override = await context.ui.dialog.confirm({
                title: "Administrative override",
                message: "Execution inactivity is ambiguous. Taskfeed will check the exact job and attempt for a discoverable active execution and will refuse if one may still be running. If it proceeds, you accept responsibility for any execution it cannot discover.",
                label: { confirm: "Accept override", cancel: "Cancel" },
              })
              if (!override) return
            }
            await rpc().deleteJob(
              { jobID: finding.id, ...(finding.requiresOverride ? { authorizeAmbiguous: true } : {}) },
              { location: { directory: location().directory } },
            )
            toast("Taskfeed job deleted", "success")
            return
          }
          const confirmed = await context.ui.dialog.confirm({
            title: finding.kind === "capacity" ? "Remove orphaned capacity reservation" : "Remove inconsistent Taskfeed record",
            message: `${finding.title}\n${finding.detail}\n\nOnly this project's Taskfeed record is removed. No Git or OpenCode data is changed.`,
            label: { confirm: "Remove", cancel: "Cancel" },
          })
          if (!confirmed) return
          await rpc().maintenanceAction(
            {
              kind: finding.kind,
              id: finding.id,
              ...(finding.kind === "capacity" ? { authorizeAmbiguous: true } : {}),
            },
            { location: { directory: location().directory } },
          )
          toast("Taskfeed maintenance record removed", "success")
          return
        }
        if (command === "reset" || command === "reset --dry-run" || command === "reset preview") {
          const preview = await rpc().reset({ dryRun: true }, { location: { directory: location().directory } })
          if (command !== "reset") {
            await context.ui.dialog.alert({ title: "Taskfeed reset preview", message: resetPreview(preview) })
            return
          }
          if (preview.blocked.length > 0) {
            await context.ui.dialog.alert({
              title: "Taskfeed reset is blocked",
              message: resetPreview(preview),
            })
            return
          }
          const confirmed = await context.ui.dialog.confirm({
            title: "Reset Taskfeed project state",
            message: `${resetPreview(preview)}\n\nThis removes only this project's Taskfeed job records, indexes, controls, removal tombstones and runtime settings, and releases only verified inactive capacity reservations. Git branches, commits, worktrees, configuration, pull requests, native OpenCode sessions and other Taskfeed projects are preserved.`,
            label: { confirm: "Reset Taskfeed", cancel: "Cancel" },
          })
          if (!confirmed) return
          const result = await rpc().reset({ dryRun: false }, { location: { directory: location().directory } })
          await context.ui.dialog.alert({
            title: result.executed ? "Taskfeed reset complete" : "Taskfeed reset blocked",
            message: resetPreview(result),
          })
          toast(result.executed ? "Taskfeed project state reset" : "Taskfeed reset was blocked", result.executed ? "success" : "warning")
          return
        }
        if (command.startsWith("enqueue ")) {
          const issueNumber = Number(raw.slice("enqueue ".length).trim())
          if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
            toast("Enter a positive GitHub issue number", "warning")
            return
          }
          await rpc().reEnqueue({ issueNumber }, { location: { directory: location().directory } })
          toast(`Issue #${issueNumber} explicitly re-enqueued`, "success")
          return
        }
      } catch (cause) {
        toast(cause instanceof Error ? cause.message : String(cause), "error")
        return
      }
      context.ui.router.navigate({ type: "plugin", name: PAGE })
    }
  }
