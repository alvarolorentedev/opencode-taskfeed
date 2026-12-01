import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { ProjectRefSchema, type ProjectInspection, type ProjectRef } from "../project-contract.js"
import { loadConfig } from "../config/load.js"
import type { KVPort } from "../storage/jobs.js"
import { ProjectStore, projectKeyFor } from "../storage/jobs.js"
import type { Settings } from "../core/types.js"
import { FileMutex, projectLockPath } from "../storage/locks.js"
import type { CommandRunner } from "../util/process.js"
import { stableHash } from "../util/ids.js"

const IdentityPinSchema = z.object({ projectID: z.string().min(1), canonical: z.string().min(1) }).strict()

function isAbsolutePath(value: string): boolean {
  return path.posix.isAbsolute(value) || path.win32.isAbsolute(value)
}

export interface ProjectCatalogOptions {
  readonly listWorktrees: (input: { projectID: string }) => Promise<readonly { directory: string; strategy?: string }[]>
  readonly kv: KVPort
  readonly runner: CommandRunner
}

/** Reads native project identity and the existing per-project Taskfeed keys. */
export class ProjectCatalog {
  private readonly listWorktrees: ProjectCatalogOptions["listWorktrees"]
  private readonly kv: KVPort
  private readonly runner: CommandRunner

  constructor(options: ProjectCatalogOptions) {
    this.listWorktrees = options.listWorktrees
    this.kv = options.kv
    this.runner = options.runner
  }

  async inspect(input: ProjectRef): Promise<ProjectInspection> {
    const ref = ProjectRefSchema.parse(input)
    if (!isAbsolutePath(ref.canonical)) return this.result(ref, "unknown", null, null, false, "stale_project")

    let rows
    try {
      rows = await this.listWorktrees({ projectID: ref.id })
    } catch {
      return this.result(ref, "unknown", null, null, false, "checkout_unavailable")
    }
    const canonicalRows = rows.filter((row) => row.strategy === undefined)
    if (canonicalRows.length !== 1 || canonicalRows[0]?.directory !== ref.canonical) {
      return this.result(ref, "unknown", null, null, false, "stale_project")
    }

    try {
      const actual = await realpath(ref.canonical)
      const info = await lstat(ref.canonical)
      if (!info.isDirectory() || !path.isAbsolute(actual)) {
        return this.result(ref, "unknown", null, null, false, "checkout_unavailable")
      }
    } catch {
      return this.result(ref, "unknown", null, null, false, "checkout_unavailable")
    }

    const config = await loadConfig({ canonicalDirectory: ref.canonical, runner: this.runner })
    const identity = await this.identityFor(ref)
    if (identity.issue) {
      return this.result(ref, config.status, config.status === "valid" ? config.repository : null, null, false, identity.issue)
    }
    if (config.status === "missing" && !identity.exists) {
      return this.result(ref, "missing", null, { enabled: false, paused: false }, false, null)
    }
    if (config.status === "invalid" && !identity.exists) {
      return this.result(ref, "invalid", null, { enabled: false, paused: false }, false, "invalid_config")
    }

    if (config.status === "valid" && !(await this.verifyCanonicalGit(ref.canonical))) {
      return this.result(ref, "valid", config.repository, null, false, "checkout_unavailable")
    }

    const store = await this.projectStore(ref)
    let settings: Settings = { paused: false, updatedAt: 0, updatedBy: "default" }
    let recoverable = false
    let hasSettings = false
    try {
      ;[settings, recoverable, hasSettings] = await Promise.all([
        store.settings(),
        store.hasRecoverableState(),
        store.hasSettings(),
      ])
    } catch {
      return this.result(ref, "unknown", null, null, false, "state_unavailable")
    }

    if (config.status === "valid" || hasSettings || recoverable || identity.exists) {
      const pinIssue = await this.pinCanonical(ref)
      if (pinIssue) {
        return this.result(
          ref,
          config.status,
          config.status === "valid" ? config.repository : null,
          {
            enabled: settings.enabledOverride ?? (config.status === "valid" && config.config.scheduler.enabled),
            paused: settings.paused,
          },
          false,
          pinIssue,
        )
      }
    }
    const automationEnabled =
      settings.enabledOverride ?? (config.status === "valid" ? config.config.scheduler.enabled : false)
    const enabled = config.status === "valid" && automationEnabled
    const shouldActivate = enabled || recoverable
    const issue = config.status === "invalid" ? "invalid_config" : null
    return this.result(
      ref,
      config.status,
      config.status === "valid" ? config.repository : null,
      { enabled: automationEnabled, paused: settings.paused },
      shouldActivate,
      issue,
    )
  }

  private async verifyCanonicalGit(directory: string): Promise<boolean> {
    try {
      const result = await this.runner.run(
        "git",
        ["-C", directory, "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
        { timeoutMs: 3_000, maxBytes: 8_192 },
      )
      if (result.exitCode !== 0 || result.truncated) return false
      const [topLevel, gitDirectory, commonDirectory] = result.stdout.trim().split(/\r?\n/u)
      if (!topLevel || !gitDirectory || !commonDirectory) return false
      return (await realpath(topLevel)) === (await realpath(directory)) &&
        (await realpath(gitDirectory)) === (await realpath(commonDirectory))
    } catch {
      return false
    }
  }

  private async projectStore(ref: ProjectRef): Promise<ProjectStore> {
    const projectKey = projectKeyFor(ref.id, ref.canonical)
    return new ProjectStore({
      kv: this.kv,
      projectKey,
      lock: new FileMutex(await projectLockPath(projectKey, "state"), { staleMs: 30_000, waitMs: 10_000 }),
    })
  }

  private async identityFor(ref: ProjectRef): Promise<{
    readonly exists: boolean
    readonly issue: "moved_project" | "state_unavailable" | null
  }> {
    try {
      const current = await this.kv.get("identity/" + stableHash(ref.id, 40))
      if (current === undefined) return { exists: false, issue: null }
      const parsed = IdentityPinSchema.safeParse(current)
      if (!parsed.success || parsed.data.projectID !== ref.id) {
        return { exists: true, issue: "state_unavailable" }
      }
      return {
        exists: true,
        issue: parsed.data.canonical === ref.canonical ? null : "moved_project",
      }
    } catch {
      return { exists: false, issue: "state_unavailable" }
    }
  }

  /**
   * This path pin is not a project registry. It records only the last verified
   * canonical directory for a native project ID so a move cannot orphan and
   * silently recreate a second Taskfeed state key.
   */
  private async pinCanonical(ref: ProjectRef): Promise<"moved_project" | "state_unavailable" | null> {
    const key = "identity/" + stableHash(ref.id, 40)
    try {
      const mutex = new FileMutex(await projectLockPath(stableHash(ref.id, 40), "identity"), {
        staleMs: 30_000,
        waitMs: 10_000,
      })
      const lock = await mutex.acquire()
      if (!lock) return "state_unavailable"
      try {
        const current = await this.kv.get(key)
        if (current !== undefined) {
          const parsed = IdentityPinSchema.safeParse(current)
          if (!parsed.success || parsed.data.projectID !== ref.id) return "state_unavailable"
          if (parsed.data.canonical !== ref.canonical) return "moved_project"
          return null
        }
        await this.kv.set(key, { projectID: ref.id, canonical: ref.canonical } as never)
        return null
      } finally {
        await lock.release()
      }
    } catch {
      return "state_unavailable"
    }
  }

  private result(
    project: ProjectRef,
    config: ProjectInspection["config"],
    repository: string | null,
    automation: ProjectInspection["automation"],
    shouldActivate: boolean,
    issue: ProjectInspection["issue"],
  ): ProjectInspection {
    return { project, config, repository, automation, shouldActivate, issue }
  }
}
