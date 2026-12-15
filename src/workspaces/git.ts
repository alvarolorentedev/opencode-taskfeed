import { lstat, mkdir, realpath } from "node:fs/promises"
import path from "node:path"
import { CommandFailure, ExecaCommandRunner, type CommandRunner } from "../util/process.js"
import type { NativeWorktreeApi } from "./native.js"

export interface GitWorktreeApiOptions {
  readonly canonicalDirectory: string
  readonly runner?: CommandRunner
  readonly worktreeRoot?: string
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u
const SAFE_REF = /^[A-Za-z0-9._/-]+$/u
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

function assertSafeName(value: string | undefined): string {
  if (!value || !SAFE_NAME.test(value) || value === "." || value === "..") {
    throw new Error(`Invalid Git worktree name: ${value ?? ""}`)
  }
  return value
}

function assertSafeRevision(value: string): string {
  if (SHA.test(value)) return value
  if (!SAFE_REF.test(value) || value.startsWith("-") || value.startsWith("/") ||
      value.endsWith("/") || value.includes("..") || value.endsWith(".lock")) {
    throw new Error(`Invalid Git worktree revision: ${value}`)
  }
  return value
}

function parseWorktrees(raw: string): Array<{ directory: string }> {
  return raw.split("\0\0").flatMap((record) => {
    const first = record.split("\0")[0]
    return first?.startsWith("worktree ") ? [{ directory: first.slice("worktree ".length) }] : []
  })
}

async function samePath(first: string, second: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    realpath(first).catch(() => path.resolve(first)),
    realpath(second).catch(() => path.resolve(second)),
  ])
  return left === right
}

export class GitWorktreeApi implements NativeWorktreeApi {
  private readonly runner: CommandRunner
  private readonly canonical: string
  private readonly root: string

  constructor(private readonly options: GitWorktreeApiOptions) {
    this.runner = options.runner ?? new ExecaCommandRunner()
    this.canonical = path.resolve(options.canonicalDirectory)
    this.root = path.resolve(
      options.worktreeRoot ?? path.join(path.dirname(this.canonical), ".taskfeed-worktrees", path.basename(this.canonical)),
    )
    if (!this.outsideCanonical(this.root)) {
      throw new Error("Git worktree root must be outside the canonical checkout")
    }
  }

  async create(input: { projectID: string; name?: string; branch?: string; from?: string }): Promise<{ directory: string }> {
    const name = assertSafeName(input.name)
    const revision = assertSafeRevision(input.from ?? input.branch ?? "HEAD")
    const directory = path.join(this.root, name)
    if (!this.outsideCanonical(directory)) throw new Error("Git worktree directory must be outside the canonical checkout")
    try {
      await lstat(directory)
      throw new Error(`Git worktree directory already exists: ${directory}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    await mkdir(this.root, { recursive: true })
    const realRoot = await realpath(this.root)
    const realCanonical = await realpath(this.canonical)
    const relative = path.relative(realCanonical, realRoot)
    if (!relative || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      throw new Error("Git worktree root must resolve outside the canonical checkout")
    }
    const result = await this.run(["worktree", "add", "--detach", directory, revision])
    if (result.exitCode !== 0 || result.truncated) throw new CommandFailure(result)
    return { directory }
  }

  async list(_input: { projectID: string }): Promise<readonly { directory: string }[]> {
    const result = await this.run(["worktree", "list", "--porcelain", "-z"])
    if (result.exitCode !== 0 || result.truncated) throw new CommandFailure(result)
    return parseWorktrees(result.stdout)
  }

  async remove(input: { projectID: string; directory: string; force: boolean }): Promise<void> {
    if (!input.directory.trim()) throw new Error("Refusing to remove an empty worktree path")
    const directory = path.resolve(input.directory)
    const [realDirectory, realRoot, realCanonical] = await Promise.all([
      realpath(directory).catch(() => directory),
      realpath(this.root).catch(() => this.root),
      realpath(this.canonical).catch(() => this.canonical),
    ])
    if (!insideRoot(realRoot, realDirectory)) {
      throw new Error("Refusing to remove a worktree outside the Taskfeed worktree root")
    }
    if (realDirectory === realCanonical) throw new Error("Refusing to remove the canonical checkout")
    const inventory = await this.list({ projectID: input.projectID })
    const entry = await findDirectory(inventory, directory)
    if (!entry) throw new Error("Refusing to remove a directory absent from worktree inventory")
    if (await samePath(entry.directory, this.canonical)) throw new Error("Refusing to remove the canonical checkout")
    const result = await this.run(["worktree", "remove", ...(input.force ? ["--force"] : []), entry.directory])
    if (result.exitCode !== 0 || result.truncated) throw new CommandFailure(result)
  }

  private outsideCanonical(target: string): boolean {
    const relative = path.relative(this.canonical, target)
    return relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative))
  }

  private async run(args: string[]) {
    return await this.runner.run("git", args, { cwd: this.canonical, timeoutMs: 30_000 })
  }
}

async function findDirectory(
  inventory: readonly { directory: string }[],
  directory: string,
): Promise<{ directory: string } | undefined> {
  for (const entry of inventory) {
    if (await samePath(entry.directory, directory)) return entry
  }
  return undefined
}

function insideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}
