import type { ProjectDatabase } from "../storage/database.js"
import type { LoadedConfig } from "../config/load.js"
import type { Job } from "../core/job.js"
import { ActionError, type WorkspacePort } from "../core/scheduler.js"
import { WorkspacePreparationError } from "../core/ports.js"
import { GitHubClient } from "../sources/github/client.js"
import { GitHubRepository } from "../sources/github/repository.js"
import { GitHubSource } from "../sources/github/source.js"
import { GitHubRateLimitStore } from "../storage/github-rate-limit.js"
import { GitHubPublisher } from "../workspaces/publication.js"
import { NativeWorkspaceProvider } from "../workspaces/native.js"
import type { OpenCodePluginContext } from "../executors/native/bridge.js"
import type { Logger } from "../util/logger.js"
import type { CommandRunner } from "../util/process.js"

export async function serverBackends(state: LoadedConfig, ctx: OpenCodePluginContext, runner: CommandRunner, logger: Logger, database: ProjectDatabase) {
  const { config, canonicalDirectory, repository } = state
  const githubHost = "github.com"
  const rateLimit = new GitHubRateLimitStore(githubHost, database)
  const client = new GitHubClient({ runner, cwd: canonicalDirectory, repository, logger, rateLimit })
  const source = new GitHubSource({ client, repository, logger })
  const git = new NativeWorkspaceProvider({
    worktree: ctx.worktree, runner, logger, projectID: ctx.location.project.id, canonicalDirectory,
    branchPrefix: config.workspace.branch_prefix, remote: config.workspace.remote, localOnly: config.workspace.local_only,
  })
  const repositoryAdapter = new GitHubRepository(state, client, source, () => new GitHubPublisher({
    runner, client, logger, repository, canonicalDirectory,
    remote: config.workspace.remote, branchPrefix: config.workspace.branch_prefix,
  }), database)
  const workspace: WorkspacePort = {
    async prepare(job, savePlan) {
      if (job.issue.repository !== repository) throw new ActionError("The configured repository changed")
      try {
        return await git.prepare({ jobID: job.id, issueNumber: job.issue.number, title: job.issue.title,
          baseBranch: config.workspace.base_branch, plan: job.plan,
          onPlan: async (plan) => savePlan(plan),
        })
      } catch (error) {
        if (error instanceof WorkspacePreparationError) throw new ActionError(error.message, error.transient)
        throw error
      }
    },
    async candidate(job) {
      const current = await git.state(job.workspace!)
      if (!current.exists || !current.headSHA) throw new ActionError("The recorded worktree is unavailable")
      const base = job.artifact?.sha ?? job.workspace!.baseSHA
      return { sha: current.headSHA, unchanged: current.headSHA === base || await git.sameTree(base, current.headSHA), dirty: !current.clean }
    },
    async syncRevision(job) {
      try { await git.syncRevision(job) }
      catch (error) {
        if (error instanceof WorkspacePreparationError) throw new ActionError(error.message, error.transient)
        throw error
      }
    },
    async prepareConflict(job, saveTarget) {
      try { await git.prepareConflict(job, saveTarget) }
      catch (error) {
        if (error instanceof WorkspacePreparationError) throw new ActionError(error.message, error.transient)
        throw error
      }
    },
    async validateConflict(job, candidate) {
      await git.validateConflict(job, candidate)
    },
    async canReplaceConflict(job) {
      return await git.canReplaceConflict(job)
    },
  }
  return {
    source: repositoryAdapter, delivery: repositoryAdapter, workspace,
    async cleanup(job: Job) {
      const current = await git.state(job.workspace!)
      if (current.headSHA !== job.workspace!.baseSHA && (!job.mergeCommit || current.headSHA !== job.artifact?.sha)) {
        throw new ActionError("Preserve the current worktree commit before cleanup")
      }
      await git.cleanup(job.workspace!)
    },
    status: () => source.remoteStatus(),
  }
}
