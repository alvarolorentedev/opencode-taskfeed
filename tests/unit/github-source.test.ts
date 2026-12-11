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

  it("authorizes from the live label timeline", async () => {
    const client = new GitHubClient({ runner: new FixtureRunner(), cwd: "/tmp", repository: "owner/repo", logger: new MemoryLogger(), transport: ghTransport(new FixtureRunner()) })
    const source = new GitHubSource({ client, repository: "owner/repo" })
    const summary = { repository: "owner/repo", number: 1, title: "Test", url: "https://github.com/owner/repo/issues/1", labels: [], updatedAt: "" }
    await expect(source.authorizeAdmission(summary, { triggerLabels: ["agent-ready"], enqueueUsers: ["alice"] }))
      .resolves.toMatchObject({ actor: "alice" })
    await expect(source.authorizeAdmission(summary, { triggerLabels: ["agent-ready"], enqueueUsers: ["other"] }))
      .rejects.toThrow(/unauthorized/u)
  })
})
