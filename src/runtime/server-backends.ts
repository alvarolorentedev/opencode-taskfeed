import path from "node:path"
import type { BackendsProvider, BackendsResult, ReadyBackends } from "./backends.js"
import { loadConfig, type ConfigState } from "../config/load.js"
import type { Logger } from "../util/logger.js"
import type { CommandRunner } from "../util/process.js"
import type { OpenCodePluginContext, NativeBridge } from "../executors/native/bridge.js"
import { NativeExecutor } from "../executors/native/executor.js"
import { FlowgraphExecutor, type FlowgraphClient } from "../executors/flowgraph/executor.js"
import { changedKeys, policyDifferences, trustedAgentsKey, trustedAgentsReadyKey } from "../executors/native/trust.js"
import { WorkerFlowgraphClient } from "../executors/flowgraph/worker.js"
import { FlowgraphRpc } from "../executors/flowgraph/rpc.js"
import { JobSchema } from "../core/types.js"
import { WorkspacePreparationError, type CapacityPort } from "../core/ports.js"
import type { KVPort } from "../storage/jobs.js"
import { GitHubClient } from "../sources/github/client.js"
import { GitHubSource } from "../sources/github/source.js"
import { GitHubRateLimitStore, githubRateLimitPath } from "../storage/github-rate-limit.js"
import { GitHubPublisher } from "../workspaces/publication.js"
import { NativeWorkspaceProvider } from "../workspaces/native.js"
import { readPolicyFiles } from "../workspaces/execution-policy.js"

export interface ServerBackendsOptions {
  readonly ctx: OpenCodePluginContext
  readonly bridge: NativeBridge
  readonly runner: CommandRunner
  readonly logger: Logger
  readonly projectID: string
  readonly projectKey: string
  readonly canonicalDirectory: string
  readonly kv: KVPort
  readonly capacity: CapacityPort
  readonly schedulerOwnsLocation?: () => Promise<boolean>
  readonly schedulerGeneration?: () => string | undefined
}

export class ServerBackendsProvider implements BackendsProvider {
  private cached?: { hash: string; backends: ReadyBackends }
  private lastMigrationWarning?: string

  constructor(private readonly options: ServerBackendsOptions) {}

  async get(): Promise<BackendsResult> {
    const state = await loadConfig({
      canonicalDirectory: this.options.canonicalDirectory,
      runner: this.options.runner,
    })
    const migrationWarning = "migrationWarning" in state ? state.migrationWarning : undefined
    if (migrationWarning !== this.lastMigrationWarning) {
      if (migrationWarning) this.options.logger.warn(migrationWarning)
      this.lastMigrationWarning = migrationWarning
    }
    if (state.status !== "valid") {
      this.cached = undefined
      return { kind: "unavailable", configState: state }
    }
    if (this.cached?.hash === state.contentHash) {
      return { kind: "ready", configState: state, backends: this.cached.backends }
    }
    try {
      const backends = await this.build(state)
      this.cached = { hash: state.contentHash, backends }
      return { kind: "ready", configState: state, backends }
    } catch (error) {
      this.cached = undefined
      return {
        kind: "unavailable",
        configState: state,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async build(state: Extract<ConfigState, { status: "valid" }>): Promise<ReadyBackends> {
    const config = state.config
    const githubHost = "github.com"
    const rateLimit = new GitHubRateLimitStore(githubHost, await githubRateLimitPath(githubHost))
    const client = new GitHubClient({
      runner: this.options.runner,
      cwd: this.options.canonicalDirectory,
      repository: state.repository,
      logger: this.options.logger,
      rateLimit,
    })
    const source = new GitHubSource({
      client,
      repository: state.repository,
      logger: this.options.logger,
      snapshotCacheMs: config.scheduler.poll_interval_seconds * 1_000,
    })
    const workspace = new NativeWorkspaceProvider({
      worktree: this.options.ctx.worktree,
      runner: this.options.runner,
      logger: this.options.logger,
      projectID: this.options.projectID,
      canonicalDirectory: this.options.canonicalDirectory,
      branchPrefix: config.publication.branch_prefix,
      remote: config.publication.remote,
      localOnly: config.workspace.local_only,
    })
    const publisher = new GitHubPublisher({
      enabled: config.publication.enabled,
      isLeader: this.options.schedulerOwnsLocation,
      runner: this.options.runner,
      client,
      logger: this.options.logger,
      repository: state.repository,
      canonicalDirectory: this.options.canonicalDirectory,
      ...(config.publication.base_branch === undefined ? {} : { baseBranch: config.publication.base_branch }),
      remote: config.publication.remote,
      draftPullRequest: config.publication.draft_pull_request,
      branchPrefix: config.publication.branch_prefix,
      protectedPaths: config.publication.protected_paths,
      generatedArtifacts: config.publication.generated_artifacts,
      maxFileBytes: config.publication.max_file_bytes,
    })
    const localFlowgraph = this.options.ctx.rpc(FlowgraphRpc) as never
    const trust = {
      snapshot: async (directory: string) => {
        const snapshot = await this.options.bridge.trustedContext(directory)
        // Only the canonical checkout may publish executable policy. A worktree
        // snapshot is compared, never adopted as the trusted source.
        if (
          snapshot.agentDefinitions &&
          path.resolve(directory) === path.resolve(this.options.canonicalDirectory)
        ) {
          await this.options.kv.set(trustedAgentsKey(this.options.projectKey, snapshot), snapshot.agentDefinitions as never)

        }
        return snapshot
      },
      configSnapshot: (directory: string, expected?: string) => this.options.bridge.executionConfig(directory, expected),
    }
    const workerFlowgraph = new WorkerFlowgraphClient({
      kv: this.options.kv,
      projectKey: this.options.projectKey,
      canonicalDirectory: this.options.canonicalDirectory,
      localClient: localFlowgraph,
      logger: this.options.logger,
      generation: this.options.schedulerGeneration ?? (() => undefined),
      trust: () => trust.snapshot(this.options.canonicalDirectory),
    }) as unknown as FlowgraphClient
    const executors = {
      agent: new NativeExecutor(this.options.bridge, this.options.logger, trust),
      workflow: new FlowgraphExecutor({
        client: workerFlowgraph,
        canonicalDirectory: this.options.canonicalDirectory,
        verifyCancellation: async (input) => {
          const job = JobSchema.parse(await this.options.kv.get(`${this.options.projectKey}/jobs/${input.jobID}`))
          if (job.workspace?.directory !== input.workspaceDirectory ||
              job.executionRef?.runID !== input.runID || !job.cancellation ||
              (job.capacity && !await this.options.capacity.heartbeat({
                projectKey: this.options.projectKey,
                jobID: job.jobID,
                token: job.capacity.token,
                generation: job.capacity.generation,
              })) || !await this.options.schedulerOwnsLocation?.()) {
            throw new Error("Flowgraph cancellation no longer matches an owned Taskfeed execution")
          }
        },
        sessions: this.options.bridge,
        trust,
        logger: this.options.logger,
      }),
    } as const
    return {
      config: state,
      source,
      executors,
      workspace,
      publisher,
      refreshCanonicalAgents: () => this.options.ctx.agent.reload(),
      prepareRefreshedContext: async ({ jobID, directory, context, capacity, workflow }) => {
        const files = Object.fromEntries([...await readPolicyFiles(directory, workflow)].map(([file, value]) => [file, value.digest]))
        const changed = changedKeys(context.policyFiles ?? {}, files)
        if (changed.length) {
          throw new WorkspacePreparationError("workspace_conflict", `Worktree execution policy changed at ${changed.join(", ")}`)
        }
        if (await trust.configSnapshot(directory, context.configHash) !== context.configHash) {
          throw new WorkspacePreparationError("execution_preflight", "Worktree executable policy differs from the authorized snapshot before location activation")
        }
        await this.options.bridge.ensureLocation(directory)
        const deadline = Date.now() + 10_000
        const readyKey = trustedAgentsReadyKey(this.options.projectKey, jobID)
        let mismatches = ["worktree agent registry readiness"]
        for (;;) {
          if (await this.options.kv.get(readyKey) === capacity.token) {
            const differences = policyDifferences(context, await trust.snapshot(directory))
            mismatches = [...differences.agents, ...differences.plugins, ...(differences.config ? ["OpenCode configuration"] : [])]
            if (!mismatches.length) return
          }
          if (Date.now() >= deadline) {
            throw new WorkspacePreparationError("execution_preflight", `Effective worktree policy differs from the authorized definitions (${mismatches.join(", ")})`)
          }
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
      },
    }
  }
}
