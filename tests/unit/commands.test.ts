import { describe, expect, it } from "vitest"
import { SERVER_STATUS_COMMAND, TUI_COMMAND } from "../../src/commands.js"

describe("command names", () => {
  it("keeps the server status command distinct from the interactive TUI command", () => {
    expect(TUI_COMMAND).toBe("taskfeed")
    expect(SERVER_STATUS_COMMAND).not.toBe(TUI_COMMAND)
  })
})
