import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import YAML from "yaml"
import { ZodError } from "zod"
import type { CommandRunner } from "../util/process.js"
import { stableHash } from "../util/ids.js"
import { discoverRepository } from "./repository.js"
import { TaskfeedConfigSchema, type TaskfeedConfig } from "./schema.js"

export const CONFIG_RELATIVE_PATH = ".taskfeed.yaml"
export const LEGACY_CONFIG_RELATIVE_PATH = ".taskfeed/config.yaml"
const MAX_CONFIG_BYTES = 256 * 1024

export interface LoadedConfig {
  readonly status: "valid"
  readonly path: string
  readonly canonicalDirectory: string
  readonly contentHash: string
  readonly repository: string
  readonly config: TaskfeedConfig
  readonly enqueueUsers: readonly string[]
  readonly migrationWarning?: string
}

export interface MissingConfig {
  readonly status: "missing"
  readonly path: string
  readonly canonicalDirectory: string
}

export interface InvalidConfig {
  readonly status: "invalid"
  readonly path: string
  readonly canonicalDirectory: string
  readonly error: string
  readonly migrationWarning?: string
}

export type ConfigState = LoadedConfig | MissingConfig | InvalidConfig

async function hasLegacyConfig(canonicalDirectory: string): Promise<boolean> {
  const directory = path.join(canonicalDirectory, ".taskfeed")
  try {
    const directoryInfo = await lstat(directory)
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) return false
    await lstat(path.join(canonicalDirectory, LEGACY_CONFIG_RELATIVE_PATH))
    return true
  } catch {
    return false
  }
}

export function formatConfigError(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues
      .map((issue) => `${issue.path.length === 0 ? "config" : issue.path.join(".")}: ${issue.message}`)
      .join("; ")
  }
  return error instanceof Error ? error.message : String(error)
}

export async function loadConfig(input: {
  canonicalDirectory: string
  runner: CommandRunner
}): Promise<ConfigState> {
  const canonicalFile = path.join(input.canonicalDirectory, CONFIG_RELATIVE_PATH)
  const legacyFile = path.join(input.canonicalDirectory, LEGACY_CONFIG_RELATIVE_PATH)
  let file = canonicalFile
  let info
  try {
    info = await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        status: "invalid",
        path: canonicalFile,
        canonicalDirectory: input.canonicalDirectory,
        error: "cannot inspect configuration: " + (error instanceof Error ? error.message : String(error)),
      }
    }

    const directory = path.join(input.canonicalDirectory, ".taskfeed")
    let directoryInfo
    try {
      directoryInfo = await lstat(directory)
    } catch (directoryError) {
      if ((directoryError as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing", path: canonicalFile, canonicalDirectory: input.canonicalDirectory }
      }
      return {
        status: "invalid",
        path: legacyFile,
        canonicalDirectory: input.canonicalDirectory,
        error: "cannot inspect configuration directory: " +
          (directoryError instanceof Error ? directoryError.message : String(directoryError)),
      }
    }

    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
      return {
        status: "invalid",
        path: legacyFile,
        canonicalDirectory: input.canonicalDirectory,
        error: ".taskfeed must be a regular directory, not a symlink",
      }
    }

    file = legacyFile
    try {
      info = await lstat(file)
    } catch (legacyError) {
      if ((legacyError as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing", path: canonicalFile, canonicalDirectory: input.canonicalDirectory }
      }
      return {
        status: "invalid",
        path: file,
        canonicalDirectory: input.canonicalDirectory,
        error: `cannot inspect configuration: ${legacyError instanceof Error ? legacyError.message : String(legacyError)}`,
      }
    }
  }

  const migrationWarning =
    file === canonicalFile && (await hasLegacyConfig(input.canonicalDirectory))
      ? "Both .taskfeed.yaml and .taskfeed/config.yaml exist; Taskfeed is using .taskfeed.yaml. Move any needed settings into .taskfeed.yaml and remove the legacy file manually."
      : undefined
  const warning = migrationWarning === undefined ? {} : { migrationWarning }
  if (info.isSymbolicLink() || !info.isFile()) {
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: "configuration must be a regular file, not a symlink",
      ...warning,
    }
  }
  if (info.size > MAX_CONFIG_BYTES) {
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: `configuration exceeds ${MAX_CONFIG_BYTES} bytes`,
      ...warning,
    }
  }

  let source: string
  try {
    source = await readFile(file, "utf8")
  } catch (error) {
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: `cannot read configuration: ${error instanceof Error ? error.message : String(error)}`,
      ...warning,
    }
  }

  try {
    const document = YAML.parse(source, { schema: "core" })
    const legacyValidator = document !== null && typeof document === "object" && !Array.isArray(document) &&
      document.version === 1 && Object.hasOwn(document, "blocker_validation")
    if (legacyValidator) delete document.blocker_validation
    const config = TaskfeedConfigSchema.parse(document)
    const repository = await discoverRepository(input.runner, input.canonicalDirectory, config.source.repository)
    return {
      status: "valid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      contentHash: stableHash(source, 64),
      repository,
      config,
      enqueueUsers: (config.approvals.enqueue_users ?? config.approvals.authorized_users).map((value) =>
        value.toLowerCase(),
      ),
      ...(legacyValidator ? { migrationWarning: [migrationWarning, "blocker_validation was removed. Remove the obsolete setting from .taskfeed.yaml."].filter(Boolean).join(" ") } : warning),
    }
  } catch (error) {
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: formatConfigError(error),
      ...warning,
    }
  }
}

export function isEnabled(state: ConfigState): boolean {
  return state.status === "valid" && state.config.scheduler.enabled
}
