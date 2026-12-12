import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"

const minimum = {
  version: 4, source: { enqueue_users: ["maintainer"] }, execution: { type: "agent", name: "build" },
}

describe("configuration v4", () => {
  it("defaults to disabled scheduling and publication", () => {
    expect(TaskfeedConfigSchema.parse(minimum)).toMatchObject({
      source: { repository: "auto", labels: ["agent-ready"] }, scheduler: { enabled: false, concurrency: 1 },
      publication: { enabled: false }, delivery: { reviewers: [] },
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

  it("ignores removed v4 configuration fields during migration", () => {
    expect(TaskfeedConfigSchema.parse({ ...minimum,
      limits: { max_attempts: 3, max_feedback_iterations: 8 },
      publication: { enabled: true, protected_paths: [".env"], secret_exceptions: [{ reason: "old" }] },
      delivery: { mode: "autonomous", reviewers: ["reviewer"] },
    })).toMatchObject({ limits: { max_attempts: 3 }, publication: { enabled: true }, delivery: { reviewers: ["reviewer"] } })
  })
})
