import { execFile } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { ActionError, Scheduler, type ExecutionStatus, type SchedulePolicy } from "../../src/core/scheduler.js"
import { ProjectDatabase } from "../../src/storage/database.js"
import { NativeWorkspaceProvider } from "../../src/workspaces/native.js"
import { ExecaCommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"

const exec = promisify(execFile)
const directories: string[] = []
const databases: ProjectDatabase[] = []

async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd })).stdout.trim()
}

afterEach(async () => {
  for (const database of databases.splice(0)) database.close(true)
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("candidate recovery in a real worktree", () => {
  it("publishes the operator-repaired commit without admitting execution again", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-candidate-recovery-"))
    directories.push(root)
    const repository = path.join(root, "repository")
    const tree = path.join(root, "task-worktree")
    await mkdir(repository)
    await git(repository, "init", "-q")
    await git(repository, "branch", "-M", "main")
    await git(repository, "config", "user.name", "Taskfeed Test")
    await git(repository, "config", "user.email", "taskfeed@example.invalid")
    await writeFile(path.join(repository, "README.md"), "base\n")
    await git(repository, "add", "README.md")
    await git(repository, "commit", "-qm", "base")
    const baseSHA = await git(repository, "rev-parse", "HEAD")
    const branch = "taskfeed/issue-1-candidate-recovery"
    await git(repository, "worktree", "add", "-q", "-b", branch, tree, baseSHA)
    const nativeWorkspace = new NativeWorkspaceProvider({
      worktree: { create: async () => { throw new Error("not used") }, list: async () => [], remove: async () => {} },
      runner: new ExecaCommandRunner(), logger: new MemoryLogger(), projectID: "fixture", canonicalDirectory: repository,
      branchPrefix: "taskfeed/", localOnly: true,
    })

    const intake = {
      issue: { key: "fixture:issue#1", repository: "fixture/repo", number: 1, title: "Repair candidate", url: "https://example.test/issues/1" },
      authorization: { id: "ready-event", actor: "maintainer", at: 1 }, priority: 1,
    }
    const db = new ProjectDatabase("fixture", 1, ":memory:")
    databases.push(db)
    db.lease()
    let status: ExecutionStatus = { kind: "active" }
    let admissions = 0
    const published: string[] = []
    const policy: SchedulePolicy = { enabled: true, concurrency: 1, publication: true, deliveryMode: "manual",
      selection: { type: "fixture", name: "work" }, attempts: 2, pollMs: 1 }
    const scheduler = new Scheduler({
      store: db, project: "fixture", id: () => "candidate-job", clock: Date.now, policy: () => policy,
      ownership: () => ({ harness: "fixture", instance: "test-runtime" }),
      report: (error) => String(error),
      source: {
        observe: async (jobs) => ({ ready: jobs.length ? [] : [intake], issues: new Map([[intake.issue.key, "open"]]),
          pulls: new Map(), waiting: new Map(), controls: [] }),
        authorize: async (candidate) => candidate, authorizeStart: async () => true,
        requirements: async () => "Commit the requested implementation",
      },
      workspace: {
        prepare: async () => ({ directory: tree, branch, baseSHA, baseBranch: "main", strategy: "git", createdAt: Date.now() }),
        candidate: async (job) => {
          const workspace = job.workspace!
          const current = await nativeWorkspace.state(workspace)
          if (!current.exists || !current.headSHA) throw new ActionError("The recorded worktree is unavailable")
          const base = job.artifact?.sha ?? workspace.baseSHA
          return { sha: current.headSHA, unchanged: current.headSHA === base || await nativeWorkspace.sameTree(base, current.headSHA), dirty: !current.clean }
        },
      },
      execution: () => ({
        requestID: (job, attempt = job.attempt) => `admit-${attempt}`,
        admit: async (_job, verify, save) => { await verify(); admissions++; const handle = { runID: "fixture-run" }; save(handle); return handle },
        observe: async () => status, cancel: async () => {},
      }),
      delivery: {
        publish: async (job, verify) => {
          await verify()
          const sha = job.candidate!
          published.push(sha)
          return { number: 1, url: "https://example.test/pull/1", sha, branch, base: "main" }
        },
        feedback: async () => undefined, authorizeFeedback: async () => false,
        completion: async () => undefined, authorizeCompletion: async () => false,
        merge: async () => ({ kind: "rejected", message: "not used" }),
        openReviewWindow: async () => Date.now(), notifyReview: async () => 1, findReviewNotice: async () => undefined,
      },
    })

    await scheduler.tick()
    expect(db.get("candidate-job")?.phase).toBe("executing")
    expect(admissions).toBe(1)
    await writeFile(path.join(tree, "feature.txt"), "provider changes\n")
    status = { kind: "success", summary: "Implementation complete" }
    await scheduler.tick()
    expect(db.get("candidate-job")).toMatchObject({ phase: "publishing", reserved: false,
      health: { kind: "waiting", code: "uncommitted_work" } })
    expect(db.get("candidate-job")?.candidate).toBeUndefined()
    expect(db.capacity().used).toBe(0)

    await git(tree, "add", "feature.txt")
    await git(tree, "commit", "-qm", "operator repairs candidate")
    const repairedSHA = await git(tree, "rev-parse", "HEAD")
    await scheduler.tick()
    expect(db.get("candidate-job")).toMatchObject({ phase: "review", candidate: repairedSHA, artifact: { sha: repairedSHA } })
    expect(published).toEqual([repairedSHA])
    expect(admissions).toBe(1)
    expect(db.capacity().used).toBe(0)
  })
})
