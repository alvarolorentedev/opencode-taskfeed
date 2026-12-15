import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { GitHubClient, repositoryPath } from "../../src/sources/github/client.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { GitHubRepository } from "../../src/sources/github/repository.js"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { createJob, type Job } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { GitHubPublisher } from "../../src/workspaces/publication.js"
import { ExecaCommandRunner } from "../../src/util/process.js"
import { MemoryLogger } from "../helpers/memory.js"

const repository = process.env.TASKFEED_TEST_REPOSITORY ?? ""
const allowed = (process.env.TASKFEED_GITHUB_ALLOWLIST ?? "").split(",").map((name) => name.trim())
const enabled = process.env.RUN_REAL_GITHUB === "1"

function run(cwd: string, command: string, ...args: string[]) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${result.stderr}`)
  return result.stdout.trim()
}

describe.skipIf(!enabled)("GitHub playground", () => {
  it("verifies authorized intake, exact publication, and authorized review feedback", async () => {
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repository) || !allowed.includes(repository) || repository === "alvarolorentedev/opencode-taskfeed") {
      throw new Error("Specify an allowlisted disposable GitHub repository")
    }
    const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-playground-"))
    const clone = path.join(root, "clone"), tree = path.join(root, "worktree")
    const suffix = randomUUID().slice(0, 10)
    const base = `taskfeed-playground/${suffix}`
    const branch = `taskfeed/playground-${suffix}`
    let issue: number | undefined, pr: number | undefined
    let pushed = false
    const gh = (...args: string[]) => run(root, "gh", ...args)
    const git = (...args: string[]) => run(clone, "git", ...args)
    try {
      const token = gh("auth", "token")
      const actor = gh("api", "user", "--jq", ".login")
      run(root, "git", "clone", "--depth", "1", `https://github.com/${repository}.git`, clone)
      // Use the active gh account for disposable branch writes.
      git("config", "--add", "credential.https://github.com.helper", "")
      git("config", "--add", "credential.https://github.com.helper", "!gh auth git-credential")
      git("config", "user.name", "Taskfeed Playground")
      git("config", "user.email", "taskfeed-test@example.invalid")
      const baseSHA = git("rev-parse", "HEAD")
      git("push", "origin", `HEAD:refs/heads/${base}`)
      pushed = true
      const issueURL = gh("issue", "create", "--repo", repository,
        "--title", `Taskfeed v2 disposable validation ${suffix}`, "--body", "Exercise Taskfeed publication on temporary refs.")
      issue = Number(new URL(issueURL).pathname.split("/").at(-1))
      gh("issue", "comment", String(issue), "--repo", repository, "--body", "/taskfeed start\n\nImplement the disposable Taskfeed publication check.")

      const runner = new ExecaCommandRunner()
      const logger = new MemoryLogger()
      const client = new GitHubClient({ runner, cwd: clone, repository, logger, token })
      const reviewToken = process.env.TASKFEED_GITHUB_REVIEW_TOKEN
      const reviewer = reviewToken && new GitHubClient({ runner, cwd: clone, repository, logger, token: reviewToken })
      const reviewerLogin = reviewer ? (await reviewer.api<{ login: string }>("user")).login : undefined
      if (reviewerLogin?.toLowerCase() === actor.toLowerCase()) throw new Error("The playground reviewer must be independently authenticated")
      const source = new GitHubSource({ client, repository })
      const config = TaskfeedConfigSchema.parse({
        version: 4, source: { repository, enqueue_users: [actor] },
        execution: { type: "agent", name: "fixture" }, publication: { enabled: true },
        delivery: reviewerLogin ? { reviewers: [reviewerLogin] } : undefined,
      })
      const adapter = new GitHubRepository({
        status: "valid", config, canonicalDirectory: clone, path: "", contentHash: "", repository, enqueueUsers: [actor.toLowerCase()],
      }, client, source, () => new GitHubPublisher({
        client, runner, logger, repository, canonicalDirectory: clone, remote: "origin", branchPrefix: "taskfeed/",
      }))
      let candidates = await adapter.observe([], true)
      for (let attempt = 0; !candidates.ready.length && attempt < 12; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        candidates = await adapter.observe([], true)
      }
      expect(candidates.ready).toHaveLength(1)
      const admitted = await adapter.authorize(candidates.ready[0]!)
      expect(admitted.authorization.actor.toLowerCase()).toBe(actor.toLowerCase())
      await expect(adapter.authorize(candidates.ready[0]!)).resolves.toMatchObject({ authorization: { actor: admitted.authorization.actor } })
      git("worktree", "add", "-b", branch, tree, baseSHA)
      await writeFile(path.join(tree, `playground-${suffix}.txt`), "Taskfeed publication verification\n")
      run(tree, "git", "add", `playground-${suffix}.txt`)
      run(tree, "git", "commit", "-m", "Add disposable Taskfeed verification")
      const sha = run(tree, "git", "rev-parse", "HEAD")
      const initial = createJob(admitted, {
        id: `test-${suffix}`, project: "playground", now: Date.now(), selection: config.execution, publication: true,
      })
      const publishing: Job = {
        ...initial, phase: "publishing", candidate: sha, workspace: { directory: tree, baseSHA, baseBranch: base, branch, strategy: "git", createdAt: Date.now() },
      }
      const artifact = await adapter.publish(publishing, async () => {})
      pr = artifact.number
      expect(artifact.sha).toBe(sha)
      expect(await adapter.publish(publishing, async () => {})).toEqual(artifact)
      const review = change(publishing, Date.now(), { phase: "review", artifact })
      const openedAt = await adapter.openReviewWindow(review)
      const reviewWithWindow = { ...review, reviewWindow: { id: `test-window-${suffix}`, openedAt },
        reviewContext: { sha, openedAt } }
      expect((await adapter.observe([reviewWithWindow], false)).pulls.get(review.id)).toEqual({ kind: "open", sha })
      expect(await adapter.feedback(reviewWithWindow)).toBeUndefined()
      expect(gh("pr", "view", String(pr), "--repo", repository, "--json", "state", "--jq", ".state")).toBe("OPEN")
      if (reviewer) {
        const reviews = `${repositoryPath(repository)}/pulls/${pr}/reviews`
        const reviewAs = (commit: string, event: string) => reviewer.api(reviews, {
          method: "POST", body: { commit_id: commit, event, body: "Disposable Taskfeed review" },
        })
        await reviewAs(sha, "REQUEST_CHANGES")
        await reviewer.api(`${repositoryPath(repository)}/issues/${pr}/comments`, {
          method: "POST", body: { body: "/taskfeed rework" },
        })
        await adapter.observe([reviewWithWindow], true)
        const feedback = await adapter.feedback(reviewWithWindow)
        expect(feedback?.sha).toBe(sha)
        expect(await adapter.authorizeFeedback({ ...reviewWithWindow, feedback })).toBe(true)
        await writeFile(path.join(tree, `playground-${suffix}.txt`), "Taskfeed rework verification\n")
        run(tree, "git", "add", `playground-${suffix}.txt`)
        run(tree, "git", "commit", "-m", "Revise disposable Taskfeed verification")
        const candidate = run(tree, "git", "rev-parse", "HEAD")
        const revision = await adapter.publish({ ...review, phase: "publishing", candidate }, async () => {})
        expect(revision.number).toBe(pr)
        const revised = { ...review, candidate, artifact: revision }
        await adapter.observe([revised], false)
        expect((await adapter.observe([revised], false)).pulls.get(revised.id)).toEqual({ kind: "open" })
      }
    } finally {
      if (pr && gh("pr", "view", String(pr), "--repo", repository, "--json", "state", "--jq", ".state") === "OPEN") {
        gh("pr", "close", String(pr), "--repo", repository)
      }
      if (issue) gh("issue", "close", String(issue), "--repo", repository)
      if (pushed) {
        try { git("push", "origin", "--delete", branch) } catch { /* The candidate may never have been pushed. */ }
        git("push", "origin", "--delete", base)
      }
      await rm(root, { force: true, recursive: true })
    }
  }, 120_000)
})
