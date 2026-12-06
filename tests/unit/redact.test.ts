import { describe, expect, it } from "vitest"
import { redact } from "../../src/util/redact.js"

describe("redaction", () => {
  it("removes credentials embedded in remote URLs", () => {
    expect(redact("fatal: unable to access 'https://user:secret@example.invalid/repo.git'")).toBe(
      "fatal: unable to access 'https://[redacted]@example.invalid/repo.git'",
    )
    expect(redact("ssh://git@example.invalid/repo.git")).toBe("ssh://[redacted]@example.invalid/repo.git")
  })
})
