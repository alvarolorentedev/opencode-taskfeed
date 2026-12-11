import { realpath } from "node:fs/promises"
import path from "node:path"
import { ProjectRefSchema, type ProjectInspection, type ProjectRef } from "../project-contract.js"
import { ProjectDatabase } from "../storage/database.js"
import { loadConfig } from "../config/load.js"
import { stableHash } from "../util/ids.js"
import type { CommandRunner } from "../util/process.js"

export function projectKeyFor(id: string, canonical: string) { return stableHash(`${id}\0${canonical}`, 40) }

export class ProjectCatalog {
  constructor(private readonly options: {
    listWorktrees: (input: { projectID: string }) => Promise<readonly { directory: string; strategy?: string }[]>
    runner: CommandRunner
    globalLimit: number
  }) {}

  async inspect(input: ProjectRef): Promise<ProjectInspection> {
    const project = ProjectRefSchema.parse(input)
    const unavailable = (issue: ProjectInspection["issue"]): ProjectInspection =>
      ({ project, config: "unknown", repository: null, automation: null, shouldActivate: false, issue })
    if (!path.isAbsolute(project.canonical)) return unavailable("stale_project")
    let config
    try {
      const rows = (await this.options.listWorktrees({ projectID: project.id })).filter((row) => row.strategy === undefined)
      if (rows.length !== 1 || rows[0]?.directory !== project.canonical ||
          await realpath(project.canonical) !== project.canonical) return unavailable("stale_project")
      config = await loadConfig({ canonicalDirectory: project.canonical, runner: this.options.runner })
    } catch { return unavailable("checkout_unavailable") }
    try {
      const db = new ProjectDatabase(projectKeyFor(project.id, project.canonical), this.options.globalLimit)
      try {
        const settings = db.settings()
        const enabled = config.status === "valid" && (settings.enabled ?? config.config.scheduler.enabled)
        return {
          project, config: config.status, repository: config.status === "valid" ? config.repository : null,
          automation: { enabled, paused: settings.paused },
          shouldActivate: enabled || db.jobs().some((job) => job.phase !== "done"),
          issue: config.status === "invalid" ? "invalid_config" : null,
        }
      } finally { db.close() }
    } catch { return unavailable("state_unavailable") }
  }
}
