import type { TaskfeedSnapshot } from "../ui/contracts.js"
import type { ProjectDatabase } from "../storage/database.js"
import type { LoadedConfig } from "../config/load.js"
import type { Intake, Job } from "../core/job.js"
import type { Delivery, TaskSource, WorkspacePort } from "../core/scheduler.js"
import { GitHubClient } from "../sources/github/client.js"
import { GitHubRepository } from "../sources/github/repository.js"
import { GitHubSource } from "../sources/github/source.js"
import { GitHubRateLimitStore } from "../storage/github-rate-limit.js"
import { GitHubPublisher } from "../workspaces/publication.js"
import type { WorkspaceLifecycle } from "../workspaces/lifecycle.js"
import type { Logger } from "../util/logger.js"
import type { CommandRunner } from "../util/process.js"
import type { TaskfeedHostContext } from "./host.js"

export { workspaceFailure } from "../workspaces/lifecycle.js"

export interface TaskfeedSource extends TaskSource {
  candidate(issueNumber: number): Promise<Intake>
}

export interface TaskfeedBackends {
  readonly source: TaskfeedSource
  readonly delivery: Delivery
  readonly workspace: WorkspacePort
  cleanup(job: Job): Promise<void>
  status(): Promise<TaskfeedSnapshot["scheduler"]["remote"]>
}

export interface TaskfeedBackendsOptions {
  readonly state: LoadedConfig
  readonly host: TaskfeedHostContext
  readonly runner: CommandRunner
  readonly logger: Logger
  readonly database: ProjectDatabase
  readonly workspace: WorkspaceLifecycle
}

export type TaskfeedBackendsFactory = (
  options: TaskfeedBackendsOptions,
) => TaskfeedBackends | Promise<TaskfeedBackends>

export async function serverBackends(options: TaskfeedBackendsOptions): Promise<TaskfeedBackends> {
  const { state, runner, logger, database, workspace } = options
  const { config, canonicalDirectory, repository } = state
  const githubHost = "github.com"
  const rateLimit = new GitHubRateLimitStore(githubHost, database)
  const client = new GitHubClient({ runner, cwd: canonicalDirectory, repository, logger, rateLimit })
  const source = new GitHubSource({ client, repository, logger })
  const repositoryAdapter = new GitHubRepository(state, client, source, () => new GitHubPublisher({
    runner, client, logger, repository, canonicalDirectory,
    remote: config.workspace.remote, branchPrefix: config.workspace.branch_prefix,
  }), database)
  return {
    source: repositoryAdapter, delivery: repositoryAdapter,
    workspace: workspace.workspace,
    cleanup: async (job: Job) => await workspace.cleanup(job),
    status: () => source.remoteStatus(),
  }
}
