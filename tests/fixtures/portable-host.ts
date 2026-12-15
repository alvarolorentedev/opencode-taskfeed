import type { Artifact, Intake, Job } from "../../src/core/job.js"
import type { Delivery, WorkspacePort } from "../../src/core/scheduler.js"
import type { Workspace } from "../../src/core/types.js"
import type {
  NativeBridge,
  NativeMessage,
  NativeSession,
} from "../../src/executors/native/bridge.js"
import type { TaskfeedHostContext } from "../../src/runtime/host.js"
import type { TaskfeedBackends, TaskfeedBackendsFactory, TaskfeedSource } from "../../src/runtime/server-backends.js"

export function portableHost(input: {
  directory: string
  canonical?: string
  projectID?: string
  harness?: string
  globalConcurrency?: number
}): TaskfeedHostContext {
  return {
    harness: input.harness ?? "opencode",
    location: {
      directory: input.directory,
      project: {
        id: input.projectID ?? "portable-project",
        canonical: input.canonical ?? input.directory,
      },
    },
    ...(input.globalConcurrency === undefined ? {} : { globalConcurrency: input.globalConcurrency }),
  }
}

interface MutableSession {
  id: string
  location: { directory: string }
  time: { busy?: number; idle?: number }
  outcome?: "succeeded" | "failed" | "interrupted"
  metadata?: Record<string, unknown>
  agent?: string
}

export interface InMemoryAgent {
  readonly bridge: NativeBridge
  readonly sessions: Map<string, NativeSession>
  readonly messages: Map<string, NativeMessage[]>
  readonly prompts: Array<{ sessionID: string; jobID: string; attempt: number; kind: string; requestID: string; text: string }>
}

export function inMemoryAgent(options: { summary?: string; fail?: boolean; agents?: string[] } = {}): InMemoryAgent {
  const sessions = new Map<string, MutableSession>()
  const messages = new Map<string, NativeMessage[]>()
  const prompts: InMemoryAgent["prompts"] = []
  const idle = new Map<string, readonly string[]>()
  let count = 0
  let messageCount = 0

  const bridge: NativeBridge = {
    async createSession(input) {
      const id = `ses_portable_${++count}`
      const session: MutableSession = {
        id,
        location: { directory: input.directory },
        time: {},
        agent: input.agent,
        metadata: {
          taskfeed: {
            managed: true,
            jobID: input.jobID,
            attempt: input.attempt,
            ...(input.executionID ? { executionID: input.executionID } : {}),
          },
        },
      }
      sessions.set(id, session)
      messages.set(id, [])
      return session
    },
    async ensureLocation() {},
    async agents() {
      return (options.agents ?? ["build", "conflict"]).map((id) => ({ id, name: id }))
    },
    async prompt(input) {
      prompts.push({
        sessionID: input.sessionID, jobID: input.jobID, attempt: input.attempt,
        kind: input.kind, requestID: input.requestID, text: input.text,
      })
      const list = messages.get(input.sessionID) ?? []
      list.push({
        id: input.requestID,
        type: "user",
        metadata: {
          taskfeed: {
            jobID: input.jobID,
            attempt: input.attempt,
            kind: input.kind,
            ...(input.metadata ?? {}),
          },
        },
      })
      list.push({
        id: `msg_portable_${++messageCount}`,
        type: "assistant",
        content: [{ type: "text", text: options.fail ? "Portable agent failed" : options.summary ?? "Portable agent completed the task." }],
      })
      messages.set(input.sessionID, list)
      const session = sessions.get(input.sessionID)
      if (session) {
        session.time = { idle: Date.now() }
        session.outcome = options.fail ? "failed" : "succeeded"
      }
      return { messageID: input.requestID, recovered: false }
    },
    async getSession(sessionID) { return sessions.get(sessionID) },
    async messages(sessionID) { return messages.get(sessionID) ?? [] },
    async permissions() { return [] },
    async interrupt(sessionID) {
      const session = sessions.get(sessionID)
      if (session) session.outcome = "interrupted"
      return Boolean(session)
    },
    async findJobSessions(directory, jobID) {
      return [...sessions.values()].filter((session) =>
        session.location.directory === directory &&
        (session.metadata?.taskfeed as { jobID?: string } | undefined)?.jobID === jobID)
    },
    recordIdle(sessionID, background) { idle.set(sessionID, background) },
    idleBackground(sessionID) { return idle.get(sessionID) },
  }

  return { bridge, sessions: sessions as unknown as Map<string, NativeSession>, messages, prompts }
}

export interface PortableBackendsOptions {
  readonly workspace: Workspace
  readonly intake?: Intake
  readonly intakes?: readonly Intake[]
  readonly workspaceFor?: (job: Job) => Workspace
  readonly candidate?: { sha: string; unchanged: boolean; dirty: boolean }
}

export function portableBackends(options: PortableBackendsOptions): {
  factory: TaskfeedBackendsFactory
  prepared: Job[]
} {
  const prepared: Job[] = []
  const sha = options.candidate?.sha ?? "a".repeat(40)
  const artifact: Artifact = {
    number: 1, sha, url: "https://example.test/pull/1",
    branch: options.workspace.branch, base: options.workspace.baseBranch ?? "main",
  }
  const intakes = options.intakes ?? (options.intake ? [options.intake] : [])
  const source: TaskfeedSource = {
    async observe(jobs) {
      const ready = intakes.filter((intake) => !jobs.some((job) => job.issue.key === intake.issue.key))
      const issues = new Map<string, "open" | "closed">()
      for (const job of jobs) issues.set(job.issue.key, "open")
      for (const intake of intakes) issues.set(intake.issue.key, "open")
      return { ready, issues, pulls: new Map(), waiting: new Map(), controls: [] }
    },
    async authorize(intake) { return intake },
    async authorizeStart() { return true },
    async requirements() { return "Implement the portable runtime task" },
    async candidate(issueNumber) {
      const intake = intakes.find((item) => item.issue.number === issueNumber)
      if (intake) return intake
      throw new Error(`No portable issue fixture for #${issueNumber}`)
    },
  }
  const delivery: Delivery = {
    async publish(job) {
      return { ...artifact, sha: job.candidate ?? artifact.sha }
    },
    async feedback() { return undefined },
    async authorizeFeedback() { return true },
    async completion() { return undefined },
    async authorizeCompletion() { return false },
    async merge() { return { kind: "rejected", message: "not used" } },
    async openReviewWindow() { return Date.now() },
    async notifyReview() { return 1 },
    async findReviewNotice() { return undefined },
  }
  const workspace: WorkspacePort = {
    async prepare(job) {
      prepared.push(job)
      return options.workspaceFor ? options.workspaceFor(job) : options.workspace
    },
    async candidate() {
      return options.candidate ?? { sha: artifact.sha, unchanged: false, dirty: false }
    },
  }
  const backends: TaskfeedBackends = {
    source,
    delivery,
    workspace,
    async cleanup() {},
    async status() { return undefined },
  }
  return { factory: async () => backends, prepared }
}
