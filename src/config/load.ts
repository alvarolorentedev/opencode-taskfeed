import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import YAML from "yaml"
import { ZodError } from "zod"
import type { CommandRunner } from "../util/process.js"
import { stableHash } from "../util/ids.js"
import { discoverRepository } from "./repository.js"
import { TaskfeedConfigSchema, type TaskfeedConfig } from "./schema.js"

export const CONFIG_RELATIVE_PATH = ".taskfeed/config.yaml"
const MAX_CONFIG_BYTES = 256 * 1024

export interface LoadedConfig {
  readonly status: "valid"
  readonly path: string
  readonly canonicalDirectory: string
  readonly contentHash: string
  readonly repository: string
  readonly config: TaskfeedConfig
  readonly enqueueUsers: readonly string[]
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
}

export type ConfigState = LoadedConfig | MissingConfig | InvalidConfig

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
  const directory = path.join(input.canonicalDirectory, ".taskfeed")
  let directoryInfo
  try {
    directoryInfo = await lstat(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        status: "missing",
        path: path.join(directory, "config.yaml"),
        canonicalDirectory: input.canonicalDirectory,
      }
    }
    return {
      status: "invalid",
      path: path.join(directory, "config.yaml"),
      canonicalDirectory: input.canonicalDirectory,
      error: "cannot inspect configuration directory: " + (error instanceof Error ? error.message : String(error)),
    }
  }
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    return {
      status: "invalid",
      path: path.join(directory, "config.yaml"),
      canonicalDirectory: input.canonicalDirectory,
      error: ".taskfeed must be a regular directory, not a symlink",
    }
  }
  const file = path.join(input.canonicalDirectory, CONFIG_RELATIVE_PATH)
  let info
  try {
    info = await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", path: file, canonicalDirectory: input.canonicalDirectory }
    }
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: `cannot inspect configuration: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: "configuration must be a regular file, not a symlink",
    }
  }
  if (info.size > MAX_CONFIG_BYTES) {
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: `configuration exceeds ${MAX_CONFIG_BYTES} bytes`,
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
    }
  }

  try {
    const document = YAML.parse(source, { schema: "core" })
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
    }
  } catch (error) {
    return {
      status: "invalid",
      path: file,
      canonicalDirectory: input.canonicalDirectory,
      error: formatConfigError(error),
    }
  }
}

export function isEnabled(state: ConfigState): boolean {
  return state.status === "valid" && state.config.scheduler.enabled
}
