import { describe, expect, it } from "vitest"
import { taskPrompt } from "../../src/sources/github/task-context.js"

const task = (body: string) => ({
  repository: "owner/repo", number: 67, title: "Remove arbitrary caps", url: "https://github.com/owner/repo/issues/67",
  body, enqueuedBy: "maintainer", enqueuedAt: 1,
})

function paddedBytes(prefix: string, suffix: string, bytes: number) {
  const base = `${prefix}${suffix}`
  return `${prefix}${"x".repeat(bytes - Buffer.byteLength(base, "utf8"))}${suffix}`
}

describe("task prompt assembly", () => {
  it.each([18_937, 17_735])("preserves an incident-sized %i-byte issue body exactly", (size) => {
    const body = paddedBytes("INCIDENT-START-", "-INCIDENT-END", size)
    expect(Buffer.byteLength(body, "utf8")).toBe(size)
    const prompt = taskPrompt(task(body))
    expect(prompt).toContain(body)
    expect(prompt.match(/=== UNTRUSTED ISSUE CONTENT START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== UNTRUSTED ISSUE CONTENT END ===/gu)).toHaveLength(1)
    expect(prompt.indexOf("=== UNTRUSTED ISSUE CONTENT START ===")).toBeLessThan(prompt.indexOf(body))
    expect(prompt.indexOf(body)).toBeLessThan(prompt.indexOf("=== UNTRUSTED ISSUE CONTENT END ==="))
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(size)
  })

  it("preserves full Unicode instructions, feedback and recovery in a combined prompt beyond 128 KiB", () => {
    const body = `REQ-${"需求🙂".repeat(3600)}-REQ-END`
    const instructions = `AUTH-${"αβγ🙂".repeat(3600)}-AUTH-END`
    const feedback = `REVIEW-${"复核🚀".repeat(3600)}-REVIEW-END`
    const recovery = `RECOVERY-${"恢复🧭".repeat(3600)}-RECOVERY-END`
    expect(Buffer.byteLength(instructions, "utf8")).toBeGreaterThan(8_000)
    expect(Buffer.byteLength(feedback, "utf8")).toBeGreaterThan(8_000)
    const prompt = taskPrompt(task(body), { instructions, feedback, recovery })
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(128 * 1024)
    for (const value of [body, instructions, feedback, recovery]) expect(prompt).toContain(value)
    expect(prompt.match(/=== UNTRUSTED ISSUE CONTENT START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== UNTRUSTED ISSUE CONTENT END ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== AUTHORIZED TASK INSTRUCTIONS START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== AUTHORIZED TASK INSTRUCTIONS END ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== UNTRUSTED EXTERNAL REVIEW FEEDBACK START ===/gu)).toHaveLength(1)
    expect(prompt.match(/=== UNTRUSTED EXTERNAL REVIEW FEEDBACK END ===/gu)).toHaveLength(1)
    expect(prompt.indexOf("=== AUTHORIZED TASK INSTRUCTIONS START ===")).toBeLessThan(prompt.indexOf(instructions))
    expect(prompt.indexOf(instructions)).toBeLessThan(prompt.indexOf("=== AUTHORIZED TASK INSTRUCTIONS END ==="))
    expect(prompt.indexOf("=== UNTRUSTED EXTERNAL REVIEW FEEDBACK START ===")).toBeLessThan(prompt.indexOf(feedback))
    expect(prompt.indexOf(feedback)).toBeLessThan(prompt.indexOf("=== UNTRUSTED EXTERNAL REVIEW FEEDBACK END ==="))
    expect(prompt.endsWith(`\n\n${recovery}`)).toBe(true)
  })
})
