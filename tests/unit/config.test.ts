import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"

const minimum = {
  version: 4, source: { enqueue_users: ["maintainer"] }, execution: { type: "agent", name: "build" },
}

describe("configuration v4", () => {
  it("defaults to disabled scheduling and publication", () => {
    expect(TaskfeedConfigSchema.parse(minimum)).toMatchObject({
      source: { repository: "auto", enqueue_users: ["maintainer"] }, scheduler: { enabled: false, concurrency: 1 },
      publication: { enabled: false }, delivery: { mode: "manual", reviewers: [] },
    })
  })

  it("loads optional conflict agent selection without changing existing v4 configuration", () => {
    expect(TaskfeedConfigSchema.parse(minimum).execution).toEqual({ type: "agent", name: "build" })
    expect(TaskfeedConfigSchema.parse({ ...minimum,
      execution: { type: "workflow", name: "development", conflict_agent: "build" },
    }).execution).toEqual({ type: "workflow", name: "development", conflict_agent: "build" })
  })

  it("rejects older versions, missing enqueue allowlists and approval gates", () => {
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, version: 3 }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, source: {} }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, approvals: { mode: "human" } }).success).toBe(false)
  })

  it("normalizes the legacy delivery mode and ignores removed v4 fields", () => {
    expect(TaskfeedConfigSchema.parse({ ...minimum,
      limits: { max_attempts: 3, max_feedback_iterations: 8 },
      publication: { enabled: true, protected_paths: [".env"], secret_exceptions: [{ reason: "old" }] },
      source: { ...minimum.source, labels: ["agent-ready"], ready_after: "2020-01-01T00:00:00Z" },
      delivery: { mode: "autonomous", reviewers: ["reviewer"] },
    })).toMatchObject({ limits: { max_attempts: 3 }, publication: { enabled: true },
      delivery: { mode: "automatic", reviewers: ["reviewer"] } })
    expect(TaskfeedConfigSchema.parse({ ...minimum, delivery: { mode: "automatic" } }).delivery.mode).toBe("automatic")
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, delivery: { mode: "invalid" } }).success).toBe(false)
    expect(TaskfeedConfigSchema.parse({ ...minimum, source: { ...minimum.source, labels: ["agent-ready"] } }).source)
      .not.toHaveProperty("labels")
  })
})
