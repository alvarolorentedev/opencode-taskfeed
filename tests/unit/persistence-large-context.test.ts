import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { createJob, type Intake } from "../../src/core/job.js"
import { fixtureChange as change } from "../helpers/job.js"
import { taskPrompt } from "../../src/sources/github/task-context.js"
import { ProjectDatabase } from "../../src/storage/database.js"

const sha = "a".repeat(40)
const intake: Intake = {
  issue: { key: "github:700#67", repository: "owner/repo", number: 67, title: "Large context",
    url: "https://github.com/owner/repo/issues/67" },
  authorization: { id: "local", actor: "maintainer", at: 1 }, priority: 1,
}

describe("large task context persistence", () => {
  it("round-trips a complete prompt, instructions and feedback beyond 128 KiB through SQLite restart", () => {
    const root = mkdtempSync(path.join(tmpdir(), "taskfeed-large-context-"))
    const filename = path.join(root, "jobs.sqlite")
    try {
      const body = `BODY-${"需求🙂".repeat(3000)}-BODY-END`
      const instructions = `INSTRUCTIONS-${"指令".repeat(12_000)}-INSTRUCTIONS-END`
      const feedback = `FEEDBACK-${"Review ".repeat(12_000)}-FEEDBACK-END`
      const prompt = taskPrompt({ ...intake.issue, body, enqueuedBy: "maintainer", enqueuedAt: 1 },
        { instructions, feedback })
      expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(128 * 1024)
      const database = new ProjectDatabase("p", 1, filename)
      database.lease()
      const base = createJob(intake, { id: "job", project: "p", now: 1,
        selection: { type: "agent", name: "build" }, publication: true })
      expect(database.insert(base)).toBe(true)
      const executing = change(base, 2, {
        phase: "executing", attempt: 1, started: 2,
        workspace: { directory: "/isolated", branch: "task/67", baseSHA: "b".repeat(40), strategy: "git", createdAt: 1 },
        request: { id: "request-67", prompt, dispatched: true },
        feedback: { id: "pr-comment:67", source: "comment", sha, text: feedback, instructions,
          actor: "reviewer", actorID: "20", bodyHash: "hash", at: 2, windowID: "window", windowOpenedAt: 1,
          contributors: ["reviewer"] },
      })
      expect(database.save(base, executing, 1)).toBe(true)
      database.close(true)

      const reopened = new ProjectDatabase("p", 1, filename)
      try {
        reopened.lease()
        const loaded = reopened.get("job")!
        expect(loaded.request?.prompt).toBe(prompt)
        expect(loaded.feedback?.text).toBe(feedback)
        expect(loaded.feedback?.instructions).toBe(instructions)
        expect(loaded.feedback?.text).toContain("FEEDBACK-END")
        expect(loaded.feedback?.instructions).toContain("INSTRUCTIONS-END")
      } finally {
        reopened.close(true)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
