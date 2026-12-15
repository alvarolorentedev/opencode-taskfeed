#!/usr/bin/env node
import { pathToFileURL } from "node:url"
// Initialize Zod before the MCP SDK's types module constructs its schemas.
import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import type { CallToolResult, ServerCapabilities } from "@modelcontextprotocol/sdk/types.js"
import { SERVER_STATUS_COMMAND } from "../commands.js"
import { executeServerCommand } from "../runtime/server-commands.js"
import { TaskfeedService } from "../runtime/service.js"
import { ConsoleLogger, type Logger } from "../util/logger.js"
import { redact } from "../util/redact.js"
import { PLUGIN_VERSION } from "../version.js"
import { CODEX_MCP_CAPABILITIES, resolveCodexContext, type CodexProjectContext } from "./context.js"
import { codexHost } from "./host.js"
import { createCodexHarnessSource, type CodexHarnessSourceOptions } from "./harness.js"
import { createCodexWorkflowHarness } from "./workflow-harness.js"

export interface TaskfeedMcpServerOptions {
  readonly resolveContext?: (params: unknown) => Promise<CodexProjectContext>
  readonly createService?: (context: CodexProjectContext) => Promise<TaskfeedService>
  readonly logger?: Logger
  readonly pluginID?: string
  readonly importer?: CodexHarnessSourceOptions["importer"]
}

export interface TaskfeedMcpRuntime {
  readonly server: McpServer
  shutdown(): Promise<void>
}

const issueNumber = z.number().int().positive()
const sha = z.string().regex(/^[0-9a-f]{40}$/u, "must be a 40-character lowercase commit SHA")

function result(value: Record<string, unknown>, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function defaultService(context: CodexProjectContext, options: TaskfeedMcpServerOptions): Promise<TaskfeedService> {
  const logger = options.logger ?? new ConsoleLogger("taskfeed", true)
  const pluginID = options.pluginID ?? process.env.TASKFEED_PLUGIN_ID
  const common = {
    codex: context.codex,
    codexHome: context.codexHome,
    canonicalDirectory: context.project,
    ...(pluginID === undefined ? {} : { pluginID }),
    ...(options.importer === undefined ? {} : { importer: options.importer }),
  }
  return await TaskfeedService.create({
    host: codexHost({ directory: context.project, canonical: context.project }),
    harness: createCodexHarnessSource(common),
    workflowHarness: async (workflow) => await createCodexWorkflowHarness({
      ...common,
      workspace: workflow.project.directory,
      context: workflow,
    }),
    logger,
  })
}

export function createTaskfeedMcpServer(options: TaskfeedMcpServerOptions = {}): TaskfeedMcpRuntime {
  const logger = options.logger ?? new ConsoleLogger("taskfeed", true)
  const resolveContext = options.resolveContext ?? ((params: unknown) => resolveCodexContext(params))
  const createService = options.createService ?? ((context: CodexProjectContext) => defaultService(context, options))
  const services = new Map<string, Promise<TaskfeedService>>()
  let shuttingDown = false

  const serviceFor = async (params: unknown): Promise<TaskfeedService> => {
    if (shuttingDown) throw new Error("Taskfeed Codex host is shutting down")
    const context = await resolveContext(params)
    const key = context.project
    const existing = services.get(key)
    if (existing) return await existing
    const pending = (async () => {
      const service = await createService(context)
      try {
        if (typeof service.start === "function") await service.start()
        return service
      } catch (error) {
        if (typeof service.stop === "function") await service.stop().catch(() => undefined)
        throw error
      }
    })()
    services.set(key, pending)
    pending.catch(() => {
      if (services.get(key) === pending) services.delete(key)
    })
    return await pending
  }

  const run = async (handler: () => Promise<Record<string, unknown>>): Promise<CallToolResult> => {
    try {
      return result({ ok: true, ...await handler() })
    } catch (error) {
      return result({ error: redact(errorText(error)) }, true)
    }
  }

  const status = async (params: unknown, issue?: number): Promise<CallToolResult> => await run(async () => {
    const service = await serviceFor(params)
    const output = await executeServerCommand(service, SERVER_STATUS_COMMAND, issue === undefined ? "" : String(issue))
    return { status: redact(output) }
  })

  const command = async (params: unknown, name: string, argument: string, field: "result" | "status"): Promise<CallToolResult> =>
    await run(async () => {
      const service = await serviceFor(params)
      const output = await executeServerCommand(service, name, argument)
      return { [field]: redact(output) }
    })

  const server = new McpServer(
    { name: "taskfeed", version: PLUGIN_VERSION },
    { capabilities: CODEX_MCP_CAPABILITIES as ServerCapabilities },
  )

  const readOnly = { readOnlyHint: true, destructiveHint: false }
  const control = { readOnlyHint: false, destructiveHint: false }
  const destructive = { readOnlyHint: false, destructiveHint: true }

  server.registerTool("taskfeed_status", {
    description: "Show read-only Taskfeed project status, capacity, queued jobs or one GitHub issue status for the open trusted Codex project. First use activates the Taskfeed scheduler for this host lifetime.",
    inputSchema: { issueNumber: issueNumber.optional().describe("Optional GitHub issue number to inspect instead of the whole project.") },
    annotations: readOnly,
  }, async (args, extra) => await status(extra, args.issueNumber))

  server.registerTool("taskfeed_refresh", {
    description: "Refresh the Taskfeed queue for the open trusted Codex project.",
    inputSchema: {},
    annotations: control,
  }, async (_args, extra) => await command(extra, "taskfeed-refresh", "", "result"))

  server.registerTool("taskfeed_pause", {
    description: "Pause Taskfeed scheduling for the open trusted Codex project.",
    inputSchema: {},
    annotations: control,
  }, async (_args, extra) => await command(extra, "taskfeed-pause", "", "result"))

  server.registerTool("taskfeed_resume", {
    description: "Resume Taskfeed scheduling for the open trusted Codex project.",
    inputSchema: {},
    annotations: control,
  }, async (_args, extra) => await command(extra, "taskfeed-resume", "", "result"))

  server.registerTool("taskfeed_enqueue", {
    description: "Enqueue an authorized GitHub issue by number in the open trusted Codex project.",
    inputSchema: { issueNumber: issueNumber.describe("Authorized GitHub issue number.") },
    annotations: control,
  }, async (args, extra) => await command(extra, "taskfeed-enqueue", String(args.issueNumber), "result"))

  server.registerTool("taskfeed_cancel", {
    description: "Cancel a Taskfeed job by GitHub issue number in the open trusted Codex project.",
    inputSchema: { issueNumber: issueNumber.describe("GitHub issue number of the job to cancel.") },
    annotations: control,
  }, async (args, extra) => await command(extra, "taskfeed-cancel", String(args.issueNumber), "result"))

  server.registerTool("taskfeed_retry", {
    description: "Retry a Taskfeed job by GitHub issue number in the open trusted Codex project.",
    inputSchema: { issueNumber: issueNumber.describe("GitHub issue number of the job to retry.") },
    annotations: control,
  }, async (args, extra) => await command(extra, "taskfeed-retry", String(args.issueNumber), "result"))

  server.registerTool("taskfeed_adopt_candidate", {
    description: "Adopt an exact replacement commit for a blocked publication job.",
    inputSchema: {
      issueNumber: issueNumber.describe("GitHub issue number of the blocked publication job."),
      expectedHeadSHA: sha.describe("Currently recorded candidate commit SHA."),
      candidateSHA: sha.describe("Replacement commit SHA in the assigned worktree."),
    },
    annotations: control,
  }, async (args, extra) => await command(
    extra, "taskfeed-adopt-candidate",
    `${args.issueNumber} ${args.expectedHeadSHA} ${args.candidateSHA}`, "result",
  ))

  server.registerTool("taskfeed_recover_orphan", {
    description: "Inspect an ambiguous orphaned execution, or confirm/attest its retirement with an explicit job ID and reason.",
    inputSchema: {
      issueNumber: issueNumber.optional().describe("Inspect the orphan candidate for this GitHub issue number."),
      jobID: z.string().min(1).optional().describe("Exact job ID to confirm or attest after preflight."),
      confirm: z.boolean().optional().describe("Confirm retirement after inspection concluded the execution is inactive."),
      attest: z.boolean().optional().describe("Retire with explicit operator attestation after reviewing the duplicate-execution warning."),
      reason: z.string().max(4000).optional().describe("Required non-empty attestation reason."),
    },
    annotations: destructive,
  }, async (args, extra) => {
    return await run(async () => {
      const service = await serviceFor(extra)
      if (args.issueNumber !== undefined) {
        const output = await executeServerCommand(service, "taskfeed-recover-orphan", String(args.issueNumber))
        return { result: redact(output) }
      }
      if (!args.jobID) throw new Error("Usage: provide issueNumber for preflight or jobID with confirm or attest.")
      if (args.confirm && args.attest) throw new Error("Choose either confirm or attest, not both.")
      if (args.confirm) {
        await service.requireCommandOwner()
        const operation = await service.recoverOrphan({ jobID: args.jobID, mode: "confirm" })
        return { result: redact(operation.message ?? "Orphan retirement recorded") }
      }
      if (args.attest) {
        const reason = args.reason?.trim()
        if (!reason) throw new Error("Attestation requires a non-empty reason.")
        await service.requireCommandOwner()
        const operation = await service.recoverOrphan({ jobID: args.jobID, mode: "attest", reason: redact(reason).slice(0, 1000) })
        return { result: redact(operation.message ?? "Orphan retirement recorded") }
      }
      throw new Error("Usage: provide issueNumber for preflight or jobID with confirm or attest.")
    })
  })

  server.registerTool("taskfeed_delete", {
    description: "Inspect a settled local Taskfeed job for permanent deletion, or delete it with explicit job ID confirmation.",
    inputSchema: {
      issueNumber: issueNumber.optional().describe("Inspect the deletable settled job for this GitHub issue number."),
      jobID: z.string().min(1).optional().describe("Exact job ID to permanently delete."),
      confirm: z.boolean().optional().describe("Explicit confirmation required to permanently delete the job."),
    },
    annotations: destructive,
  }, async (args, extra) => {
    return await run(async () => {
      const service = await serviceFor(extra)
      if (args.issueNumber !== undefined) {
        const output = await executeServerCommand(service, "taskfeed-delete", String(args.issueNumber))
        return { result: redact(output) }
      }
      if (!args.jobID) throw new Error("Usage: provide issueNumber for preflight or jobID with confirm: true.")
      if (args.confirm !== true) throw new Error("Permanent deletion requires explicit confirmation with confirm: true.")
      await service.requireCommandOwner()
      const operation = await service.deleteJob({ jobID: args.jobID, confirm: true })
      return { result: redact(operation.message ?? "Taskfeed job deleted") }
    })
  })

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    const pending = [...services.values()]
    services.clear()
    await Promise.allSettled(pending.map(async (entry) => {
      try {
        await (await entry).stop()
      } catch {
        // Failed service creation cleaned up already.
      }
    }))
  }

  return { server, shutdown }
}

async function main(): Promise<void> {
  const runtime = createTaskfeedMcpServer()
  let closing: Promise<void> | undefined
  const stop = () => {
    closing ??= (async () => {
      await runtime.server.close().catch(() => undefined)
      await runtime.shutdown()
      process.exit(0)
    })()
    return closing
  }
  process.stdin.once("end", () => { void stop() })
  process.once("SIGTERM", () => { void stop() })
  process.once("SIGINT", () => { void stop() })
  await runtime.server.connect(new StdioServerTransport())
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
