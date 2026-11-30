import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"
import { parseGitHubRemote } from "../../src/config/repository.js"

const base = {
  version: 1,
  source: { type: "github", repository: "auto", labels: ["agent-ready"] },
  execution: { type: "agent", name: "build" },
  scheduler: { enabled: false, poll_interval_seconds: 60, concurrency: 1 },
  workspace: { isolation: "worktree" },
  limits: {},
  approvals: { provider: "github", authorized_users: ["alice"], enqueue_users: ["alice"] },
}

describe("configuration", () => {
  it("applies safe defaults", () => {
    const parsed = TaskfeedConfigSchema.parse({
      version: 1,
      source: { type: "github", labels: ["agent-ready"] },
      execution: { type: "agent", name: "build" },
      approvals: { authorized_users: ["alice"], enqueue_users: ["alice"] },
    })
    expect(parsed.scheduler.enabled).toBe(false)
    expect(parsed.scheduler.concurrency).toBe(1)
    expect(parsed.publication.enabled).toBe(false)
    expect(parsed.limits.max_attempts).toBe(2)
    expect(parsed.workspace.isolation).toBe("worktree")
  })

  it("rejects unknown execution modes and keys", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        execution: { type: "deployment", name: "build" },
      }),
    ).toThrow()
    expect(() => TaskfeedConfigSchema.parse({ ...base, unexpected: true })).toThrow()
  })

  it("requires an enqueue authorization source", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        approvals: { authorized_users: [], enqueue_users: [] },
      }),
    ).toThrow(/enqueue user/)
  })

  it("requires an authorized approver for native agents", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        approvals: { authorized_users: [], enqueue_users: ["alice"] },
      }),
    ).toThrow(/authorized approval user/)
  })

  it("rejects trigger/status label collisions", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        source: {
          type: "github",
          repository: "auto",
          labels: ["agent-ready"],
          status_labels: { running: "agent-ready", review: "agent-review", blocked: "agent-blocked", completed: "agent-completed" },
        },
      }),
    ).toThrow(/trigger/)
  })

  it("rejects configurations that disable draft PR enforcement", () => {
    expect(() =>
      TaskfeedConfigSchema.parse({
        ...base,
        publication: { enabled: true, draft_pull_request: false },
      }),
    ).toThrow()
    const parsed = TaskfeedConfigSchema.parse(base)
    expect(parsed.publication.protected_paths).toContain("**/.env")
    expect(parsed.publication.generated_artifacts).toContain("**/dist/**")
    expect(parsed.publication.max_file_bytes).toBe(1_048_576)
  })

  it("parses only credential-free GitHub remotes", () => {
    expect(parseGitHubRemote("git@github.com:owner/repo.git")).toBe("owner/repo")
    expect(parseGitHubRemote("https://github.com/owner/repo.git")).toBe("owner/repo")
    expect(parseGitHubRemote("https://token:secret@github.com/owner/repo.git")).toBe("owner/repo")
    expect(parseGitHubRemote("https://gitlab.com/owner/repo.git")).toBeUndefined()
    expect(parseGitHubRemote("git@github.com:owner/repo/extra")).toBeUndefined()
  })
})
