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
import { CommandFailure, isTransientCommandFailure, type CommandRunner } from "../util/process.js"

/** Routes transient Git failures through the scheduler's existing bounded backoff. */
export function workspaceFailure(error: unknown): unknown {
  if (error instanceof WorkspacePreparationError) return new ActionError(error.message, error.transient)
  if (error instanceof CommandFailure) return new ActionError(error.message, isTransientCommandFailure(error))
  return error
}

async function attempt<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    throw workspaceFailure(error)
  }
}

export async function serverBackends(state: LoadedConfig, ctx: OpenCodePluginContext, runner: CommandRunner, logger: Logger, database: ProjectDatabase) {
  const { config, canonicalDirectory, repository } = state
  const githubHost = "github.com"
  const rateLimit = new GitHubRateLimitStore(githubHost, database)
  const client = new GitHubClient({ runner, cwd: canonicalDirectory, repository, logger, rateLimit })
  const source = new GitHubSource({ client, repository, logger })
  const git = new NativeWorkspaceProvider({
    worktree: ctx.worktree, runner, logger, projectID: ctx.location.project.id, projectKey: database.project,
    canonicalDirectory, branchPrefix: config.workspace.branch_prefix, remote: config.workspace.remote,
    localOnly: config.workspace.local_only,
  })
  const repositoryAdapter = new GitHubRepository(state, client, source, () => new GitHubPublisher({
    runner, client, logger, repository, canonicalDirectory,
    remote: config.workspace.remote, branchPrefix: config.workspace.branch_prefix,
  }), database)
  const workspace: WorkspacePort = {
    async prepare(job, savePlan) {
      if (job.issue.repository !== repository) throw new ActionError("The configured repository changed")
      return await attempt(async () => await git.prepare({ jobID: job.id, issueNumber: job.issue.number, title: job.issue.title,
        baseBranch: config.workspace.base_branch, plan: job.plan,
        onPlan: async (plan) => savePlan(plan),
      }))
    },
    async candidate(job) {
      return await attempt(async () => {
        const current = await git.state(job.workspace!)
        if (!current.exists || !current.headSHA) throw new ActionError("The recorded worktree is unavailable")
        const base = job.artifact?.sha ?? job.workspace!.baseSHA
        return { sha: current.headSHA, unchanged: current.headSHA === base || await git.sameTree(base, current.headSHA), dirty: !current.clean }
      })
    },
    async syncRevision(job) {
      await attempt(async () => await git.syncRevision(job))
    },
    async prepareConflict(job, saveTarget) {
      await attempt(async () => await git.prepareConflict(job, saveTarget))
    },
    async validateConflict(job, candidate) {
      await attempt(async () => await git.validateConflict(job, candidate))
    },
    async canReplaceConflict(job) {
      return await git.canReplaceConflict(job)
    },
  }
  return {
    source: repositoryAdapter, delivery: repositoryAdapter, workspace,
    async cleanup(job: Job) {
      const current = await attempt(async () => await git.state(job.workspace!))
      if (current.headSHA !== job.workspace!.baseSHA && (!job.mergeCommit || current.headSHA !== job.artifact?.sha)) {
        throw new ActionError("Preserve the current worktree commit before cleanup")
      }
      await attempt(async () => await git.cleanup(job.workspace!))
    },
    status: () => source.remoteStatus(),
  }
}
