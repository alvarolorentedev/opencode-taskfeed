import type { CommandOptions, CommandResult, CommandRunner } from "../../src/util/process.js"

export interface StatefulIssue {
  number: number
  title: string
  html_url: string
  body: string
  state: "open" | "closed"
  updated_at: string
  labels: Array<{ name: string }>
}

export interface StatefulComment {
  id: number
  user: { login: string }
  body: string
  created_at: string
  updated_at: string
  issue_url: string
}

export interface StatefulPull {
  number: number
  html_url: string
  state: "open" | "closed"
  draft: boolean
  head: { ref: string; sha: string; repo: { full_name: string } }
  base: { ref: string; repo: { full_name: string } }
  body?: string
  labels?: Array<{ name: string }>
}

function result(stdout: unknown, exitCode = 0): CommandResult {
  return {
    command: "gh",
    args: [],
    exitCode,
    stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
    stderr: exitCode === 0 ? "" : "not found",
  }
}

/** A stateful gh fixture: every mutation is visible to later reads. */
export class StatefulGitHub implements CommandRunner {
  issue: StatefulIssue
  timeline: Array<Record<string, unknown>> = []
  comments: StatefulComment[] = []
  pulls: StatefulPull[] = []
  onIssueRead?: (read: number) => void
  private issueReads = 0
  private nextEvent = 1
  private nextComment = 500

  constructor(input?: Partial<StatefulIssue>) {
    this.issue = {
      number: 1,
      title: "Stateful task",
      html_url: "https://github.com/owner/repo/issues/1",
      body: "Implement the stateful fixture.",
      state: "open",
      updated_at: new Date().toISOString(),
      labels: [{ name: "agent-ready" }],
      ...input,
    }
  }

  label(actor: string, name = "agent-ready"): void {
    if (!this.issue.labels.some((label) => label.name === name)) this.issue.labels.push({ name })
    this.timeline.push({
      id: this.nextEvent++,
      event: "labeled",
      label: { name },
      actor: { login: actor },
      created_at: new Date().toISOString(),
    })
  }

  unlabel(actor: string, name = "agent-ready"): void {
    this.issue.labels = this.issue.labels.filter((label) => label.name !== name)
    this.timeline.push({
      id: this.nextEvent++,
      event: "unlabeled",
      label: { name },
      actor: { login: actor },
      created_at: new Date().toISOString(),
    })
  }

  async run(command: string, args: readonly string[], options?: CommandOptions): Promise<CommandResult> {
    if (command !== "gh") return result("", 1)
    if (args[0] === "api" && args.includes("user")) return result({ login: "taskfeed" })
    if (args[0] === "auth") return result("authenticated")
    if (args[0] === "label") {
      if (args.includes("list")) {
        return result([
          { name: "agent-ready" },
          { name: "agent-running" },
          { name: "agent-review" },
          { name: "agent-blocked" },
          { name: "agent-completed" },
        ])
      }
      return result("")
    }
    if (args[0] === "repo") {
      return result({ nameWithOwner: "owner/repo", defaultBranchRef: { name: "main" } })
    }
    if (args[0] === "issue" && args[1] === "edit") {
      const issueNumber = Number(args[2])
      if (issueNumber !== this.issue.number) return result("", 1)
      for (let index = 0; index < args.length; index++) {
        if (args[index] === "--add-label") {
          const name = args[++index]!
          if (!this.issue.labels.some((label) => label.name === name)) this.issue.labels.push({ name })
          this.timeline.push({ id: this.nextEvent++, event: "labeled", label: { name }, actor: { login: "taskfeed" }, created_at: new Date().toISOString() })
        }
        if (args[index] === "--remove-label") {
          const name = args[++index]!
          this.issue.labels = this.issue.labels.filter((label) => label.name !== name)
          this.timeline.push({ id: this.nextEvent++, event: "unlabeled", label: { name }, actor: { login: "taskfeed" }, created_at: new Date().toISOString() })
        }
      }
      this.issue.updated_at = new Date().toISOString()
      return result("")
    }
    if (args[0] !== "api") return result("", 1)
    const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? ""
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1]! : "GET"
    if (endpoint === "repos/owner/repo/labels" || endpoint.startsWith("repos/owner/repo/labels?")) {
      if (method === "POST") return result({})
      return result(["agent-ready", "agent-running", "agent-review", "agent-blocked", "agent-completed"].map((name) => ({ name })))
    }
    if (endpoint === "repos/owner/repo") {
      return result({ full_name: "owner/repo", default_branch: "main", permissions: { push: true, admin: true } })
    }
    if (endpoint === "repos/owner/repo/issues/1/labels" && method === "POST") {
      const body = JSON.parse(options?.stdin ?? "{}") as { labels?: string[] }
      for (const name of body.labels ?? []) {
        if (!this.issue.labels.some((label) => label.name === name)) {
          this.issue.labels.push({ name })
          this.timeline.push({ id: this.nextEvent++, event: "labeled", label: { name }, actor: { login: "taskfeed" }, created_at: new Date().toISOString() })
        }
      }
      return result(this.issue.labels)
    }
    const pullLabels = /^repos\/owner\/repo\/issues\/(\d+)\/labels(?:\/(.+))?$/u.exec(endpoint)
    if (pullLabels && Number(pullLabels[1]) !== this.issue.number) {
      const pull = this.pulls.find((item) => item.number === Number(pullLabels[1]))
      if (!pull) return result("", 1)
      const labels = new Set((pull.labels ?? []).map((label) => label.name))
      if (method === "POST") {
        const body = JSON.parse(options?.stdin ?? "{}") as { labels?: string[] }
        for (const name of body.labels ?? []) labels.add(name)
      } else if (method === "DELETE" && pullLabels[2]) labels.delete(decodeURIComponent(pullLabels[2]))
      pull.labels = [...labels].map((name) => ({ name }))
      return result(pull.labels)
    }
    const labelMatch = /^repos\/owner\/repo\/issues\/1\/labels\/(.+)$/u.exec(endpoint)
    if (labelMatch && method === "DELETE") {
      const name = decodeURIComponent(labelMatch[1]!)
      this.issue.labels = this.issue.labels.filter((label) => label.name !== name)
      this.timeline.push({ id: this.nextEvent++, event: "unlabeled", label: { name }, actor: { login: "taskfeed" }, created_at: new Date().toISOString() })
      return result("")
    }
    if (endpoint.startsWith("repos/owner/repo/issues?")) {
      const labels = new URLSearchParams(endpoint.split("?")[1]).get("labels")?.split(",") ?? []
      const visible = this.issue.state === "open" && labels.every((label) => this.issue.labels.some((item) => item.name === label))
      return result(visible ? [this.issue] : [])
    }
    if (endpoint === "repos/owner/repo/issues/1") {
      this.issueReads++
      this.onIssueRead?.(this.issueReads)
      return result(this.issue)
    }
    if (endpoint.startsWith("repos/owner/repo/issues/1/timeline")) return result(this.timeline)
    if (endpoint.startsWith("repos/owner/repo/issues/comments?")) {
      return result(this.comments)
    }
    const conversation = /^repos\/owner\/repo\/issues\/(\d+)\/comments(?:\?.*)?$/u.exec(endpoint)
    if (conversation) {
      const issueURL = `https://api.github.com/repos/owner/repo/issues/${conversation[1]}`
      if (method === "POST") {
        const body = JSON.parse(options?.stdin ?? "{}") as { body: string }
        const comment: StatefulComment = {
          id: this.nextComment++,
          user: { login: "taskfeed" },
          body: body.body,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          issue_url: issueURL,
        }
        this.comments.push(comment)
        return result(comment)
      }
      return result(this.comments.filter((comment) => comment.issue_url === issueURL))
    }
    const commentMatch = /^repos\/owner\/repo\/issues\/comments\/(\d+)$/u.exec(endpoint)
    if (commentMatch) {
      const comment = this.comments.find((item) => item.id === Number(commentMatch[1]))
      if (!comment) return result("", 1)
      if (method === "PATCH") {
        const body = JSON.parse(options?.stdin ?? "{}") as { body: string }
        comment.body = body.body
        comment.updated_at = new Date(Date.now() + 1_000).toISOString()
      }
      return result(comment)
    }
    if (endpoint.startsWith("repos/owner/repo/pulls?")) return result(this.pulls.filter((pull) => pull.state === "open"))
    if (endpoint === "repos/owner/repo/pulls" && method === "POST") {
      const body = JSON.parse(options?.stdin ?? "{}") as { title: string; head: string; base: string; body: string; draft: boolean }
      const pull: StatefulPull = {
        number: 9,
        html_url: "https://github.com/owner/repo/pull/9",
        state: "open",
        draft: body.draft,
        head: { ref: body.head, sha: "abc123", repo: { full_name: "owner/repo" } },
        base: { ref: body.base, repo: { full_name: "owner/repo" } },
        body: body.body,
      }
      this.pulls.push(pull)
      return result(pull)
    }
    const pullMatch = /^repos\/owner\/repo\/pulls\/(\d+)$/u.exec(endpoint)
    if (pullMatch) {
      const pull = this.pulls.find((item) => item.number === Number(pullMatch[1]))
      if (!pull) return result("", 1)
      if (method === "PATCH") {
        const body = JSON.parse(options?.stdin ?? "{}") as { body?: string }
        if (body.body !== undefined) pull.body = body.body
      }
      return result(pull)
    }
    return result("", 1)
  }
}
