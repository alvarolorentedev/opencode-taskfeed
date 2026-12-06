import { execFile } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { NativeWorkspaceProvider, type NativeWorktreeApi } from "../../src/workspaces/native.js"
import { NodeCommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"

const exec = promisify(execFile)
const dirs: string[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd })
  return result.stdout.trim()
}

async function fixture(createdDirectory?: (repo: string, worktree: string) => Promise<string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-workspace-"))
  dirs.push(root)
  const repo = path.join(root, "repo")
  const trees = path.join(root, "trees")
  await mkdir(repo)
  await mkdir(trees)
  const removed: string[] = []
  await git(repo, "init", "-q", "--initial-branch=main")
  await git(repo, "config", "user.name", "Test")
  await git(repo, "config", "user.email", "test@example.invalid")
  await writeFile(path.join(repo, "README.md"), "hello\n")
  await git(repo, "add", "README.md")
  await git(repo, "commit", "-q", "-m", "initial")
  const worktrees: NativeWorktreeApi = {
    async create(input) {
      const worktree = path.join(trees, input.name ?? "worktree")
      const directory = createdDirectory ? await createdDirectory(repo, worktree) : worktree
      if (!createdDirectory) await git(repo, "worktree", "add", "--detach", directory, input.branch ?? "HEAD")
      return { directory }
    },
    async list() {
      const output = await git(repo, "worktree", "list", "--porcelain")
      return output
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => ({ directory: line.slice("worktree ".length) }))
    },
    async remove(input) {
      removed.push(input.directory)
      await git(repo, "worktree", "remove", ...(input.force ? ["--force"] : []), input.directory)
    },
  }
  const provider = new NativeWorkspaceProvider({
    worktree: worktrees,
    runner: new NodeCommandRunner(),
    logger: new MemoryLogger(),
    projectID: "project",
    canonicalDirectory: repo,
    branchPrefix: "taskfeed/",
  })
  return { root, repo, provider, removed }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("native worktree isolation", () => {
  it.each(["canonical path", "canonical symlink alias"])("rejects OpenCode returning the %s without removing it", async (kind) => {
    const { repo, provider, removed } = await fixture(async (canonical) => {
      if (kind === "canonical path") return canonical
      const alias = `${canonical}-alias`
      await symlink(canonical, alias, "dir")
      return alias
    })

    await expect(provider.prepare({ jobID: "job-canonical", issueNumber: 9, title: "Protect checkout" }))
      .rejects.toThrow(/canonical checkout/)
    expect(await git(repo, "branch", "--show-current")).toBe("main")
    expect(removed).toHaveLength(0)
  })

  it("creates a branch in a linked worktree and preserves the canonical checkout", async () => {
    const { repo, provider } = await fixture()
    const before = await readFile(path.join(repo, "README.md"), "utf8")
    const workspace = await provider.prepare({ jobID: "job-1", issueNumber: 7, title: "Fix timeout" })
    expect(workspace.branch).toMatch(/^taskfeed\/issue-7-/)
    expect(workspace.directory).not.toBe(repo)
    expect(await git(workspace.directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe(workspace.branch)
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe(before)
    expect((await provider.state(workspace)).clean).toBe(true)
  })

  it("adopts a partially persisted dirty worktree by its assigned branch and preserves its history", async () => {
    const { provider } = await fixture()
    const request = { jobID: "interrupted", issueNumber: 8, title: "Test restart" }
    const original = await provider.prepare(request)
    await writeFile(path.join(original.directory, "committed.txt"), "preserved commit\n")
    await git(original.directory, "add", "committed.txt")
    await git(original.directory, "commit", "-qm", "implementation checkpoint")
    const commit = await git(original.directory, "rev-parse", "HEAD")
    await writeFile(path.join(original.directory, "untracked.txt"), "preserved user work\n")
    const recovered = await provider.prepare(request)
    expect(recovered).toMatchObject({ directory: original.directory, branch: original.branch, baseSHA: original.baseSHA })
    expect(await provider.state(recovered)).toMatchObject({ clean: false, headSHA: commit, dirtyFiles: ["untracked.txt"] })
    expect(await readFile(path.join(recovered.directory, "untracked.txt"), "utf8")).toBe("preserved user work\n")
  })

  it("refuses to delete a dirty worktree and deletes a clean one without deleting the branch", async () => {
    const { repo, provider } = await fixture()
    const workspace = await provider.prepare({ jobID: "job-2", issueNumber: 8, title: "Dirty safety" })
    await writeFile(path.join(workspace.directory, "new.txt"), "uncommitted\n")
    await expect(provider.cleanup(workspace)).rejects.toThrow(/uncommitted/)
    await rm(path.join(workspace.directory, "new.txt"))
    await provider.cleanup(workspace)
    expect(await git(repo, "branch", "--list", workspace.branch)).toContain(workspace.branch)
    await expect(provider.cleanup(workspace)).rejects.toThrow(/no longer exists/)
  })
})
