import { describe, expect, it } from "vitest"
import { discoverRepository, RepositoryResolutionError } from "../../src/config/repository.js"
import { NativeWorkspaceProvider, type NativeWorktreeApi } from "../../src/workspaces/native.js"
import type { CommandResult, CommandRunner } from "../../src/util/process.js"
import { CommandFailure } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"

type Handler = (command: string, args: readonly string[]) => CommandResult

function result(command: string, args: readonly string[], exitCode: number, stdout = "", truncated = false): CommandResult {
  return {
    command, args: [...args], exitCode, stdout, stderr: truncated ? "command output exceeded" : "",
    ...(truncated ? { truncated: true } : {}),
  }
}

function stubRunner(handler: Handler): CommandRunner {
  return { async run(command, args) { return handler(command, args) } }
}

const worktree: NativeWorktreeApi = {
  async create() { throw new Error("worktree creation must not run") },
  async list() { return [] },
  async remove() {},
}

function provider(runner: CommandRunner): NativeWorkspaceProvider {
  return new NativeWorkspaceProvider({
    worktree, runner, logger: new MemoryLogger(), projectID: "project",
    canonicalDirectory: "/does/not/matter", branchPrefix: "taskfeed/", localOnly: true,
  })
}

const prepare = (workspace: NativeWorkspaceProvider) =>
  workspace.prepare({ jobID: "job", issueNumber: 1, title: "Incomplete observation" })

describe("incomplete Git observations fail closed", () => {
  it("rejects a truncated Git remote list", async () => {
    const runner = stubRunner((command, args) => result(command, args, 0, "origin\n", true))
    await expect(discoverRepository(runner, "/tmp", "auto")).rejects.toBeInstanceOf(RepositoryResolutionError)
  })

  it("rejects a truncated Git remote URL instead of skipping it", async () => {
    const runner = stubRunner((command, args) =>
      args[0] === "remote" && args.length === 1
        ? result(command, args, 0, "origin\n")
        : result(command, args, 0, "https://github.com/owner/repo.git", true))
    await expect(discoverRepository(runner, "/tmp", "auto")).rejects.toBeInstanceOf(RepositoryResolutionError)
  })

  it("refuses a truncated branch lookup instead of treating it as absent or present", async () => {
    const runner = stubRunner((command, args) =>
      args[0] === "worktree"
        ? result(command, args, 0, "")
        : result(command, args, 0, "refs/heads/taskfeed/issue-1\n", true))
    await expect(prepare(provider(runner))).rejects.toBeInstanceOf(CommandFailure)
  })

  it("refuses a truncated local branch observation instead of returning it", async () => {
    const runner = stubRunner((command, args) => {
      if (args[0] === "worktree") return result(command, args, 0, "")
      if (args[0] === "show-ref") return result(command, args, 1)
      return result(command, args, 0, "main\n", true)
    })
    const error = await prepare(provider(runner)).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CommandFailure)
    expect((error as CommandFailure).result.args[0]).toBe("symbolic-ref")
  })
})
