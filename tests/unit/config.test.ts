import { describe, expect, it } from "vitest"
import { TaskfeedConfigSchema } from "../../src/config/schema.js"

const minimum = {
  version: 4, source: { enqueue_users: ["maintainer"] }, execution: { type: "agent", name: "build" },
}

describe("configuration v4", () => {
  it("defaults to disabled scheduling and publication", () => {
    expect(TaskfeedConfigSchema.parse(minimum)).toMatchObject({
      source: { repository: "auto", labels: ["agent-ready"] }, scheduler: { enabled: false, concurrency: 1 },
      publication: { enabled: false }, delivery: { mode: "manual", reviewers: [] },
    })
  })

  it("rejects older versions, missing enqueue allowlists and approval gates", () => {
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, version: 3 }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, source: {} }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, approvals: { mode: "human" } }).success).toBe(false)
  })

  it("requires independent configured review authorization for autonomous merge", () => {
    const delivery = { mode: "autonomous", reviewers: ["supervisor[bot]"] }
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, delivery }).success).toBe(false)
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, delivery, publication: { enabled: true } }).success).toBe(true)
    expect(TaskfeedConfigSchema.safeParse({ ...minimum, publication: { enabled: true }, delivery: { mode: "autonomous" } }).success).toBe(false)
  })
})
