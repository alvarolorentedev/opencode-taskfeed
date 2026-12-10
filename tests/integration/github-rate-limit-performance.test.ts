import { describe, expect, it } from "vitest"
import type { CommandOptions, CommandResult, CommandRunner } from "../../src/util/process.js"
import { GitHubClient, issuePath, repositoryPath } from "../../src/sources/github/client.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { MemoryLogger } from "../helpers/memory.js"
import { ghTransport } from "../helpers/github-transport.js"

const START = 1_800_000_000_000
const HOUR = 3_600_000
const ROUTINE = 300_000
const APPROVAL = 60_000
const REPOSITORIES = Array.from({ length: 6 }, (_, index) => `owner/repo-${index}`)

class InstrumentedRunner implements CommandRunner {
  readonly requests: string[] = []

  async run(command: string, args: readonly string[], _options?: CommandOptions): Promise<CommandResult> {
    const endpoint = args.find((item) => item.startsWith("repos/")) ?? ""
    this.requests.push(endpoint)
    let response: unknown = []
    const repo = REPOSITORIES.find((name) => endpoint.startsWith(`${repositoryPath(name)}/`))
    if (repo) {
      const base = repositoryPath(repo)
      if (endpoint.startsWith(`${base}/issues?`)) response = []
      else if (endpoint.startsWith(`${base}/issues/comments?`)) response = []
      else if (endpoint.startsWith(`${base}/pulls/`)) {
        const number = Number(endpoint.slice(`${base}/pulls/`.length).split("?")[0])
        response = {
          number,
          html_url: `https://github.com/${repo}/pull/${number}`,
          state: "open",
          head: { sha: "a".repeat(40), ref: `taskfeed/issue-${number}` },
          draft: false,
        }
      } else {
        const match = new RegExp(`^${base}/issues/(\\d+)$`, "u").exec(endpoint)
        const number = match ? Number(match[1]) : undefined
        if (number !== undefined) {
          response = {
            number,
            title: `Issue ${number}`,
            html_url: `https://github.com/${repo}/issues/${number}`,
            body: number >= 900 ? "Prerequisite" : "Depends on: #900",
            state: "open",
            updated_at: new Date(START).toISOString(),
            labels: [],
          }
        }
      }
    }
    return {
      command,
      args,
      exitCode: 0,
      stdout: JSON.stringify(response),
      stderr: "",
    }
  }
}

interface WorkloadJob {
  readonly repository: string
  readonly issueNumber: number
  readonly status: "awaiting_approval" | "queued" | "running" | "blocked"
  readonly dependency?: number
}

function workload(): WorkloadJob[] {
  return [
    { repository: REPOSITORIES[0]!, issueNumber: 1, status: "awaiting_approval" },
    { repository: REPOSITORIES[0]!, issueNumber: 2, status: "awaiting_approval" },
    { repository: REPOSITORIES[1]!, issueNumber: 3, status: "queued", dependency: 900 },
    { repository: REPOSITORIES[1]!, issueNumber: 4, status: "queued", dependency: 900 },
    ...Array.from({ length: 16 }, (_, index) => ({
      repository: REPOSITORIES[(index + 2) % REPOSITORIES.length]!,
      issueNumber: index + 5,
      status: index % 2 === 0 ? "running" as const : "blocked" as const,
    })),
  ]
}

function terminalJobs(): WorkloadJob[] {
  return Array.from({ length: 100 }, (_, index) => ({
    repository: REPOSITORIES[index % REPOSITORIES.length]!,
    issueNumber: 1_000 + index,
    status: "blocked" as const,
  }))
}

function endpointTask(job: WorkloadJob) {
  return {
    repository: job.repository,
    issueNumber: job.issueNumber,
    issueURL: `https://github.com/${job.repository}/issues/${job.issueNumber}`,
  }
}

async function measuredCurrentWorkload(): Promise<{ runners: InstrumentedRunner[]; sources: GitHubSource[] }> {
  let now = START
  const runners = REPOSITORIES.map(() => new InstrumentedRunner())
  const sources = REPOSITORIES.map((repository, index) => new GitHubSource({
    client: new GitHubClient({ runner: runners[index]!, cwd: "/tmp", repository, transport: ghTransport(runners[index]!) }),
    repository,
    logger: new MemoryLogger(),
    snapshotCacheMs: ROUTINE,
    now: () => now,
  }))
  const jobs = workload()
  const terminals = terminalJobs()

  for (let elapsed = 0; elapsed < HOUR; elapsed += APPROVAL) {
    now = START + elapsed
    if (elapsed % ROUTINE === 0) {
      for (let index = 0; index < sources.length; index++) {
        await sources[index]!.listReady({ triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] })
      }
      for (const job of jobs) {
        const source = sources[REPOSITORIES.indexOf(job.repository)]!
        await source.getIssueState(endpointTask(job))
        if (job.status === "awaiting_approval") await source.getPullRequest(job.repository, 9)
        if (job.dependency !== undefined) {
          await source.getDependencyIssue(job.repository, job.issueNumber)
          await source.getDependencyIssue(job.repository, job.dependency)
        }
      }
      for (const job of [...jobs, ...terminals]) {
        const source = sources[REPOSITORIES.indexOf(job.repository)]!
        const conversationNumber = job.status === "awaiting_approval" ? 9
          : job.status === "running" ? job.issueNumber + 100 : job.issueNumber
        await source.readDecisions({ repository: job.repository, conversationNumber }, "control")
      }
    }
    for (const job of jobs.filter((item) => item.status === "awaiting_approval")) {
      const source = sources[REPOSITORIES.indexOf(job.repository)]!
      await source.readDecisions({ repository: job.repository, conversationNumber: 9, since: now - 60_000 }, "approval")
    }
  }
  return { runners, sources }
}

async function measuredPreviousCadence(): Promise<InstrumentedRunner[]> {
  const runners = REPOSITORIES.map(() => new InstrumentedRunner())
  const clients = REPOSITORIES.map((repository, index) => new GitHubClient({
    runner: runners[index]!, cwd: "/tmp", repository, transport: ghTransport(runners[index]!),
  }))
  const jobs = workload()
  const terminals = terminalJobs()
  const listedRepositories = new Set(REPOSITORIES)

  for (let elapsed = 0; elapsed < HOUR; elapsed += 5_000) {
    for (const repository of listedRepositories) {
      const index = REPOSITORIES.indexOf(repository)
      const interval = repository === REPOSITORIES[0] ? 15_000 : 30_000
      if (elapsed % interval === 0) {
        await clients[index]!.api(`${repositoryPath(repository)}/issues?state=open&per_page=100&page=1`)
      }
    }
    if (elapsed % 30_000 === 0) {
      for (const job of jobs) {
        const client = clients[REPOSITORIES.indexOf(job.repository)]!
        await client.api(issuePath(job.repository, job.issueNumber))
        if (job.status === "awaiting_approval") await client.api(`${repositoryPath(job.repository)}/pulls/9`)
        if (job.dependency !== undefined) {
          await client.api(issuePath(job.repository, job.issueNumber))
          await client.api(issuePath(job.repository, job.dependency))
        }
      }
      for (const job of [...jobs, ...terminals]) {
        const client = clients[REPOSITORIES.indexOf(job.repository)]!
        await client.api(`${issuePath(job.repository, job.issueNumber)}/comments?per_page=100&page=1`)
      }
    }
    if (elapsed % 10_000 === 0) {
      for (const job of jobs.filter((item) => item.status === "awaiting_approval")) {
        const client = clients[REPOSITORIES.indexOf(job.repository)]!
        await client.api(`${issuePath(job.repository, job.issueNumber)}/comments?per_page=100&page=1`)
      }
    }
  }
  return runners
}

describe("GitHub polling request budget", () => {
  it("measures a one-hour six-repository workload and bounds terminal-job request growth", async () => {
    const before = await measuredPreviousCadence()
    const beforeRequests = before.reduce((total, runner) => total + runner.requests.length, 0)
    const { runners: after, sources } = await measuredCurrentWorkload()
    const afterRequests = after.reduce((total, runner) => total + runner.requests.length, 0)
    const perIssueCommentReads = after.flatMap((runner) => runner.requests)
      .filter((endpoint) => /\/issues\/\d+\/comments\?/u.test(endpoint)).length
    const restRequests = after.flatMap((runner) => runner.requests)
      .filter((endpoint) => !endpoint.includes("graphql")).length
    const graphQLRequests = after.flatMap((runner) => runner.requests)
      .filter((endpoint) => endpoint.includes("graphql")).length

    expect(workload()).toHaveLength(20)
    expect(terminalJobs()).toHaveLength(100)
    expect(beforeRequests).toBe(19_080)
    expect(afterRequests).toBe(492)
    expect((beforeRequests - afterRequests) / beforeRequests).toBeGreaterThanOrEqual(0.8)
    expect(afterRequests).toBeLessThan(500)
    expect(perIssueCommentReads).toBe(0)
    expect(restRequests).toBe(492)
    expect(graphQLRequests).toBe(0)
    expect(sources).toHaveLength(6)
  })
})
