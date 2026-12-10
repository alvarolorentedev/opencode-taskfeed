import { describe, expect, it } from "vitest"
import type { CommandOptions, CommandResult, CommandRunner } from "../../src/util/process.js"
import { GitHubClient } from "../../src/sources/github/client.js"
import { GitHubSource } from "../../src/sources/github/source.js"
import { MemoryLogger } from "../helpers/memory.js"
import { ghTransport } from "../helpers/github-transport.js"

function result(command: string, args: readonly string[], stdout: unknown, exitCode = 0): CommandResult {
  return {
    command,
    args,
    exitCode,
    stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
    stderr: "",
  }
}

class FixtureRunner implements CommandRunner {
  readonly calls: string[][] = []
  readonly apiRequests: Array<{ endpoint: string; method: string; resource: "REST" | "GraphQL" }> = []
  labeledBy = "alice"
  issueLabels = ["agent-ready"]
  dependencyIssue?: Record<string, unknown>
  repositoryComments?: Array<Record<string, unknown>>
  dependencyTimeline: Array<Record<string, unknown>> = []
  missingDependency = false
  timeline: Array<Record<string, unknown>> = [
    {
      event: "labeled",
      label: { name: "agent-ready" },
      actor: { login: "alice" },
      created_at: "2026-01-01T00:00:00Z",
    },
    {
      event: "cross-referenced",
      source: {
        issue: { number: 9, html_url: "https://github.com/owner/repo/pull/9", state: "open", pull_request: {} },
      },
    },
  ]
  async run(command: string, args: readonly string[], _options?: CommandOptions): Promise<CommandResult> {
    this.calls.push([command, ...args])
    const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? ""
    if (command === "gh" && args[0] === "api") {
      this.apiRequests.push({
        endpoint,
        method: args.includes("--method") ? args[args.indexOf("--method") + 1]! : "GET",
        resource: args.includes("graphql") ? "GraphQL" : "REST",
      })
    }
    if (args.includes("user")) return result(command, args, { login: "taskfeed" })
    if (args.includes("auth")) return result(command, args, "authenticated")
    if (args.includes("label") && args.includes("list")) return result(command, args, [{ name: "agent-ready" }, { name: "agent-review" }])
    if (args.includes("label") && args.includes("create")) return result(command, args, "")
    if (endpoint.endsWith("/issues/1/timeline?per_page=100&page=1")) {
      return result(
        command,
        args,
        this.timeline.map((event) =>
          event.event === "labeled" && event.actor === undefined ? { ...event, actor: { login: this.labeledBy } } : event,
        ),
      )
    }
    if (endpoint.endsWith("/issues/1/comments?per_page=100&page=1")) {
      return result(command, args, [
        {
          id: 5,
          user: { login: "alice" },
          body: "Please add a test",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          issue_url: "https://api.github.com/repos/owner/repo/issues/1",
        },
      ])
    }
    if (endpoint.startsWith("repos/owner/repo/issues/comments?")) {
      const page = Number(new URLSearchParams(endpoint.split("?", 2)[1]).get("page") ?? "1")
      const items = this.repositoryComments ?? [{
        id: 5,
        user: { login: "alice" },
        body: "Please add a test",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        issue_url: "https://api.github.com/repos/owner/repo/issues/1",
      }]
      return result(command, args, items.slice((page - 1) * 100, page * 100))
    }
    if (endpoint.endsWith("/issues/2/timeline?per_page=100&page=1")) {
      return result(command, args, this.dependencyTimeline)
    }
    if (endpoint.endsWith("/issues/2")) {
      if (this.missingDependency) return { ...result(command, args, "", 1), stderr: "HTTP 404: Not Found" }
      return result(command, args, this.dependencyIssue)
    }
    if (endpoint.endsWith("/issues/1")) {
      return result(command, args, {
        number: 1,
        title: "Fix timeout",
        html_url: "https://github.com/owner/repo/issues/1",
        body: "The timeout is wrong.",
        state: "open",
        updated_at: "2026-01-01T00:00:00Z",
        labels: this.issueLabels.map((name) => ({ name })),
      })
    }
    if (endpoint.startsWith("repos/owner/repo/issues?") || endpoint.startsWith("repos/owner/repo/issues?")) {
      return result(command, args, [
        {
          number: 1,
          title: "Fix timeout",
          html_url: "https://github.com/owner/repo/issues/1",
          updated_at: "2026-01-01T00:00:00Z",
          labels: this.issueLabels.map((name) => ({ name })),
        },
      ])
    }
    if (endpoint === "repos/owner/repo") {
      return result(command, args, {
        full_name: "owner/repo",
        default_branch: "main",
        permissions: { push: true },
      })
    }
    if (endpoint.startsWith("repos/owner/repo/pulls/")) {
      return result(command, args, {
        number: 9,
        html_url: "https://github.com/owner/repo/pull/9",
        state: "open",
        draft: true,
        head: { sha: "a".repeat(40), ref: "taskfeed/issue-1-abcdef12" },
      })
    }
    if (args.includes("DELETE") && endpoint.includes("/labels/")) return result(command, args, "")
    if (args.includes("POST") || args.includes("PATCH")) {
      return result(command, args, { id: 42, html_url: "https://github.com/owner/repo/issues/1#issuecomment-42" })
    }
    if (args.includes("issue") && args.includes("edit")) return result(command, args, "")
    return result(command, args, "", 1)
  }
}

describe("GitHub source", () => {
  it("validates, authorizes enqueue actors, loads context and publishes comments", async () => {
    const runner = new FixtureRunner()
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    const validation = await source.validate()
    expect(validation.defaultBranch).toBe("main")
    const ready = await source.listReady({ triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] })
    expect(ready.issues).toHaveLength(1)
    expect(ready.skipped).toHaveLength(0)
    const admission = await source.authorizeAdmission(ready.issues[0]!, {
      triggerLabels: ["agent-ready"],
      enqueueUsers: ["alice"],
    })
    expect(admission.actor).toBe("alice")
    const issue = await source.loadContext(ready.issues[0]!)
    expect(issue.comments[0]?.body).toContain("test")
    expect(issue.linkedPullRequests[0]?.number).toBe(9)
    const links = await source.listLinkedPullRequests("owner/repo", 1)
    expect(links[0]?.headSHA).toBe("a".repeat(40))
    expect(links[0]?.headRef).toBe("taskfeed/issue-1-abcdef12")
    expect((await source.getPullRequest("owner/repo", 9))?.draft).toBe(true)
    const published = await source.upsertComment({
      repository: "owner/repo",
      conversationNumber: 1,
      marker: "<!-- marker -->",
      body: "hello",
    })
    expect(published.commentID).toBe(42)
    await source.applyLabels({
      repository: "owner/repo",
      issueNumber: 1,
      add: ["agent-running"],
      remove: ["agent-ready"],
    })
    expect(runner.calls.some((call) => call.join(" ").includes("issues/1/labels") && call.includes("POST"))).toBe(true)
    expect(runner.calls.some((call) => call.join(" ").includes("issues/1/labels/agent-ready") && call.includes("DELETE"))).toBe(true)
  })

  it("shares paginated repository comment snapshots between approval and control readers", async () => {
    let now = Date.parse("2026-01-02T00:00:00Z")
    const runner = new FixtureRunner()
    runner.repositoryComments = Array.from({ length: 101 }, (_, index) => ({
      id: index + 1,
      user: { login: "alice" },
      body: `Comment ${index + 1}`,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      issue_url: `https://api.github.com/repos/owner/repo/issues/${index < 100 ? 1 : 2}`,
    }))
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
      snapshotCacheMs: 30_000,
      now: () => now,
    })
    const job = { repository: "owner/repo", conversationNumber: 1, since: now - 60_000 }

    const control = await source.readDecisions(job, "control")
    const approval = await source.readDecisions(job, "approval")
    expect(control).toEqual(approval)
    expect(control.map((comment) => comment.id)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1))
    expect(await source.readDecisions({ ...job, conversationNumber: 2 }, "approval")).toMatchObject([{ id: 101 }])
    expect(runner.apiRequests.filter((request) => request.endpoint.startsWith("repos/owner/repo/issues/comments?")).length).toBe(2)

    for (let issueNumber = 3; issueNumber <= 102; issueNumber++) {
      await source.readDecisions({ repository: "owner/repo", conversationNumber: issueNumber }, "control")
    }
    expect(runner.apiRequests.filter((request) => request.endpoint.startsWith("repos/owner/repo/issues/comments?")).length).toBe(2)

    source.refreshRemoteSnapshots()
    await source.readDecisions(job, "control")
    expect(runner.apiRequests.filter((request) => request.endpoint.startsWith("repos/owner/repo/issues/comments?")).length).toBe(4)

    now += 6_000
    await source.readDecisions(job, "approval")
    expect(runner.apiRequests.filter((request) => request.endpoint.startsWith("repos/owner/repo/issues/comments?")).length).toBe(6)
  })

  it("reuses unchanged discovery timelines but keeps admission authorization fresh", async () => {
    const runner = new FixtureRunner()
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
      snapshotCacheMs: 30_000,
    })
    const policy = { triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] }
    const first = await source.listReady(policy)
    await source.listReady(policy)
    expect(runner.apiRequests.filter((request) => request.endpoint.includes("/issues/1/timeline")).length).toBe(1)

    await source.authorizeAdmission(first.issues[0]!, policy)
    expect(runner.apiRequests.filter((request) => request.endpoint.includes("/issues/1/timeline")).length).toBe(2)
  })

  it("returns current issue state with labels for priority refresh", async () => {
    const runner = new FixtureRunner()
    runner.issueLabels = ["agent-ready", "priority-high"]
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    await expect(
      source.getIssueState({ repository: "owner/repo", issueNumber: 1, issueURL: "https://github.com/owner/repo/issues/1" }),
    ).resolves.toEqual({ state: "open", labels: ["agent-ready", "priority-high"] })
  })

  it("does not enqueue a ready issue labelled by an unauthorized account", async () => {
    const runner = new FixtureRunner()
    runner.timeline = [
      {
        event: "labeled",
        label: { name: "agent-ready" },
        actor: { login: "mallory" },
        created_at: "2026-01-01T00:00:00Z",
      },
    ]
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    const ready = await source.listReady({ triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] })
    expect(ready.issues).toHaveLength(0)
    expect(ready.skipped[0]?.reason).toMatch(/unauthorized/)
  })

  it("revalidates the active ready label immediately before enqueue", async () => {
    const runner = new FixtureRunner()
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    const ready = await source.listReady({ triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] })
    expect(ready.issues).toHaveLength(1)
    runner.issueLabels = []
    await expect(
      source.authorizeAdmission(ready.issues[0]!, { triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] }),
    ).rejects.toThrow(/no longer present/)
  })

  it("rejects a label removed and reapplied by an unauthorized user", async () => {
    const runner = new FixtureRunner()
    runner.timeline = [
      {
        event: "labeled",
        label: { name: "agent-ready" },
        actor: { login: "alice" },
        created_at: "2026-01-01T00:00:00Z",
      },
      { event: "unlabeled", label: { name: "agent-ready" }, actor: { login: "alice" } },
    ]
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    const ready = await source.listReady({ triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] })
    expect(ready.issues).toHaveLength(0)
    expect(ready.skipped[0]?.reason).toMatch(/no active ready-label history/)
  })

  it("uses the latest active application after removal and reapplication", async () => {
    const runner = new FixtureRunner()
    runner.timeline = [
      {
        event: "labeled",
        label: { name: "agent-ready" },
        actor: { login: "alice" },
        created_at: "2026-01-01T00:00:00Z",
      },
      { event: "unlabeled", label: { name: "agent-ready" }, actor: { login: "alice" } },
      {
        event: "labeled",
        label: { name: "agent-ready" },
        actor: { login: "mallory" },
        created_at: "2026-01-02T00:00:00Z",
      },
    ]
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    const ready = await source.listReady({ triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] })
    expect(ready.issues).toHaveLength(0)
    expect(ready.skipped[0]?.reason).toMatch(/unauthorized user mallory/)
  })

  it("reads fresh same-repository dependency snapshots and normalizes completion state", async () => {
    const runner = new FixtureRunner()
    runner.dependencyIssue = {
      number: 2,
      title: "Prerequisite",
      html_url: "https://github.com/owner/repo/issues/2",
      body: "Depends on: #3",
      state: "closed",
      state_reason: "completed",
      updated_at: "2026-01-01T00:00:00Z",
      labels: [],
    }
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    await expect(source.getDependencyIssue("owner/repo", 2)).resolves.toEqual({
      repository: "owner/repo",
      number: 2,
      state: "closed",
      stateReason: "completed",
      body: "Depends on: #3",
    })

    runner.dependencyIssue = { ...runner.dependencyIssue, state_reason: "not_planned" }
    expect((await source.getDependencyIssue("owner/repo", 2)).stateReason).toBe("not_planned")
    runner.dependencyIssue = { ...runner.dependencyIssue, state_reason: "something-else" }
    expect((await source.getDependencyIssue("owner/repo", 2)).stateReason).toBe("unknown")

    runner.missingDependency = true
    expect((await source.getDependencyIssue("owner/repo", 2)).state).toBe("missing")
    expect((await source.getDependencyIssue("other/repo", 2)).state).toBe("invalid")
  })

  it("rejects dependency snapshots for pull requests and foreign repositories", async () => {
    const runner = new FixtureRunner()
    runner.dependencyIssue = {
      number: 2,
      title: "A pull request",
      html_url: "https://github.com/owner/repo/pull/2",
      body: "",
      state: "open",
      updated_at: "2026-01-01T00:00:00Z",
      labels: [],
      pull_request: {},
    }
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    expect((await source.getDependencyIssue("owner/repo", 2)).state).toBe("invalid")
  })

  it("shares missing dependency snapshots until the configured cache expires", async () => {
    let now = 0
    const runner = new FixtureRunner()
    runner.missingDependency = true
    runner.dependencyIssue = {
      number: 2,
      title: "Prerequisite",
      html_url: "https://github.com/owner/repo/issues/2",
      body: "",
      state: "open",
      updated_at: "2026-01-01T00:00:00Z",
      labels: [],
    }
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
      snapshotCacheMs: 30_000,
      now: () => now,
    })

    expect((await source.getDependencyIssue("owner/repo", 2)).state).toBe("missing")
    runner.missingDependency = false
    expect((await source.getDependencyIssue("owner/repo", 2)).state).toBe("missing")
    expect(runner.apiRequests.filter((request) => request.endpoint === "repos/owner/repo/issues/2")).toHaveLength(1)

    now = 30_000
    expect((await source.getDependencyIssue("owner/repo", 2)).state).toBe("open")
    expect(runner.apiRequests.filter((request) => request.endpoint === "repos/owner/repo/issues/2")).toHaveLength(2)
  })

  it("ignores cross-repository pull-request links when associating implementation", async () => {
    const runner = new FixtureRunner()
    runner.timeline = [
      ...runner.timeline,
      {
        event: "cross-referenced",
        source: {
          issue: { number: 7, html_url: "https://github.com/other/repo/pull/7", state: "merged", pull_request: {} },
        },
      },
    ]
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    const linked = await source.listLinkedPullRequests("owner/repo", 1)
    expect(linked.map((pull) => pull.number)).toEqual([9])
    await expect(source.listLinkedPullRequests("other/repo", 1)).rejects.toThrow(/configured source/)
  })

  it("shares identical reads inside an observation window and bypasses it on demand", async () => {
    const runner = new FixtureRunner()
    const source = new GitHubSource({
      client: new GitHubClient({ runner, cwd: "/tmp", transport: ghTransport(runner) }),
      repository: "owner/repo",
      logger: new MemoryLogger(),
    })
    const task = { repository: "owner/repo", issueNumber: 1, issueURL: "https://github.com/owner/repo/issues/1" }
    const issueReads = () => runner.apiRequests.filter((request) => request.endpoint === "repos/owner/repo/issues/1").length
    const pullReads = () => runner.apiRequests.filter((request) => request.endpoint === "repos/owner/repo/pulls/9").length
    const timelineReads = () => runner.apiRequests.filter((request) => request.endpoint.startsWith("repos/owner/repo/issues/1/timeline")).length

    source.beginObservation()
    await source.getIssueState(task)
    await source.getIssueState(task)
    await source.getDependencyIssue("owner/repo", 1)
    expect(issueReads()).toBe(1)
    await source.getIssueState(task, { fresh: true })
    expect(issueReads()).toBe(2)

    await source.getPullRequest("owner/repo", 9)
    await source.getPullRequest("owner/repo", 9)
    expect(pullReads()).toBe(1)
    await source.getPullRequest("owner/repo", 9, { fresh: true })
    expect(pullReads()).toBe(2)

    await source.listLinkedPullRequests("owner/repo", 1)
    await source.listLinkedPullRequests("owner/repo", 1)
    expect(timelineReads()).toBe(1)

    source.endObservation()
    await source.getIssueState(task)
    await source.getPullRequest("owner/repo", 9)
    await source.listLinkedPullRequests("owner/repo", 1)
    expect(issueReads()).toBe(3)
    expect(pullReads()).toBe(4)
    expect(timelineReads()).toBe(2)
  })
})
