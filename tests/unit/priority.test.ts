import { describe, expect, it } from "vitest"
import { compareByPriority, parsePriority, PRIORITY_LABELS, priorityConflictWarning } from "../../src/sources/github/priority.js"
import type { JobPriority } from "../../src/ui/contracts.js"

function job(priority: JobPriority, createdAt: number, taskKey: string) {
  return { priority, createdAt, taskKey }
}

describe("task priority", () => {
  it("maps the fixed labels and treats absent or unknown labels as normal", () => {
    expect(parsePriority([])).toEqual({ priority: "normal", conflicts: [] })
    expect(parsePriority(["agent-ready", "team-backlog"])).toEqual({ priority: "normal", conflicts: [] })
    expect(parsePriority([PRIORITY_LABELS.high])).toEqual({ priority: "high", conflicts: [] })
    expect(parsePriority([PRIORITY_LABELS.normal])).toEqual({ priority: "normal", conflicts: [] })
    expect(parsePriority([PRIORITY_LABELS.low])).toEqual({ priority: "low", conflicts: [] })
  })

  it("prefers the highest conflicting label and reports the recognized labels deterministically", () => {
    expect(parsePriority([PRIORITY_LABELS.low, PRIORITY_LABELS.high, "agent-ready"])).toEqual({
      priority: "high",
      conflicts: [PRIORITY_LABELS.high, PRIORITY_LABELS.low],
    })
    expect(parsePriority([PRIORITY_LABELS.normal, PRIORITY_LABELS.low])).toEqual({
      priority: "normal",
      conflicts: [PRIORITY_LABELS.normal, PRIORITY_LABELS.low],
    })
    expect(priorityConflictWarning(7, parsePriority([PRIORITY_LABELS.low, PRIORITY_LABELS.high]))).toBe(
      "Issue #7 has conflicting priority labels priority-high, priority-low; using high.",
    )
    expect(priorityConflictWarning(7, parsePriority([PRIORITY_LABELS.high]))).toBeUndefined()
  })

  it("orders high before normal before low, then admission time and task key", () => {
    const jobs = [
      job("low", 10, "github:owner/repo#4"),
      job("normal", 30, "github:owner/repo#3"),
      job("normal", 20, "github:owner/repo#2"),
      job("normal", 20, "github:owner/repo#1"),
      job("high", 40, "github:owner/repo#5"),
    ]
    const sorted = [...jobs].sort(compareByPriority)
    expect(sorted.map((item) => `${item.priority}:${item.createdAt}:${item.taskKey}`)).toEqual([
      "high:40:github:owner/repo#5",
      "normal:20:github:owner/repo#1",
      "normal:20:github:owner/repo#2",
      "normal:30:github:owner/repo#3",
      "low:10:github:owner/repo#4",
    ])
    expect(jobs[0]?.priority).toBe("low")
  })
})
