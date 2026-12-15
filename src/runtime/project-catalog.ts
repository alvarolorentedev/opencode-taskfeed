import path from "node:path"
import { ProjectRefSchema, type ProjectInspection, type ProjectRef } from "../project-contract.js"
import { ProjectDatabase, ProjectKeyMigrationError } from "../storage/database.js"
import { loadConfig } from "../config/load.js"
import type { CommandRunner } from "../util/process.js"
import {
  isWorktreeRoot,
  legacyProjectKeyCandidates,
  resolveProjectIdentity,
} from "./project-identity.js"

export { projectKeyFor } from "./project-identity.js"

export class ProjectCatalog {
  constructor(private readonly options: {
    runner: CommandRunner
    globalLimit: number
  }) {}

  async inspect(input: ProjectRef): Promise<ProjectInspection> {
    const project = ProjectRefSchema.parse(input)
    const unavailable = (ref: ProjectRef, issue: ProjectInspection["issue"]): ProjectInspection =>
      ({ project: ref, config: "unknown", repository: null, automation: null, shouldActivate: false, issue })
    if (!path.isAbsolute(project.canonical)) return unavailable(project, "stale_project")
    let identity
    let config
    try {
      identity = await resolveProjectIdentity({ directory: project.canonical, runner: this.options.runner })
      if (identity.kind === "git" && !(await isWorktreeRoot(project.canonical, this.options.runner))) {
        return unavailable({ ...project, canonical: identity.canonical }, "stale_project")
      }
      config = await loadConfig({ canonicalDirectory: identity.canonical, runner: this.options.runner })
    } catch {
      return unavailable(project, "checkout_unavailable")
    }
    const normalized: ProjectRef = { ...project, canonical: identity.canonical }
    const legacyKeys = await legacyProjectKeyCandidates({
      id: project.id,
      paths: [project.canonical, identity.canonical],
      identity,
      runner: this.options.runner,
    })
    let db: ProjectDatabase
    try {
      db = new ProjectDatabase(identity.key, this.options.globalLimit, undefined, {
        checkout: identity.canonical,
        legacyKeys,
      })
    } catch (error) {
      if (error instanceof ProjectKeyMigrationError) throw error
      return unavailable(normalized, "state_unavailable")
    }
    try {
      const settings = db.settings()
      const enabled = config.status === "valid" && config.config.scheduler.enabled
      return {
        project: normalized,
        config: config.status,
        repository: config.status === "valid" ? config.repository : null,
        automation: { enabled, paused: settings.paused },
        shouldActivate: enabled || db.jobs().some((job) => job.phase !== "done"),
        issue: config.status === "invalid" ? "invalid_config" : null,
      }
    } catch {
      return unavailable(normalized, "state_unavailable")
    } finally {
      db.close()
    }
  }
}
