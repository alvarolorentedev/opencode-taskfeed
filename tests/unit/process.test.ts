import { describe, expect, it } from "vitest"
import { ActionError } from "../../src/core/scheduler.js"
import { WorkspacePreparationError } from "../../src/core/ports.js"
import { workspaceFailure } from "../../src/runtime/server-backends.js"
import { CommandFailure, ExecaCommandRunner, isTransientCommandFailure } from "../../src/util/process.js"

const runner = new ExecaCommandRunner()
const node = (script: string, input?: string) =>
  runner.run(process.execPath, ["-e", script], { timeoutMs: 10_000, ...(input === undefined ? {} : { stdin: input }) })

describe("execa command runner", () => {
  it("maps a timed-out process to exit 124 with its invocation in the failure", async () => {
    const result = await runner.run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 })
    expect(result.exitCode).toBe(124)
    expect(result.stderr).toContain("command timed out after 100ms")

    const failure = new CommandFailure(result)
    expect(failure.message).toContain(process.execPath)
    expect(failure.message).toContain("exited with 124")
    expect(isTransientCommandFailure(failure)).toBe(true)
  })

  it("preserves expected nonzero exit codes and classifies permanent failures", async () => {
    const result = await node("process.exit(1)")
    expect(result.exitCode).toBe(1)
    expect(isTransientCommandFailure(new CommandFailure(result))).toBe(false)
  })

  it("flags bounded output instead of buffering it all", async () => {
    const result = await node("process.stdout.write('x'.repeat(9 * 1024 * 1024))")
    expect(result.truncated).toBe(true)
    expect(result.stdout.length).toBeLessThanOrEqual(8 * 1024 * 1024)
  })

  it("classifies only the process output, not a branch name that looks transient", () => {
    const branchOnly = new CommandFailure({ command: "git", args: ["push", "origin", "fix/timeout"],
      exitCode: 128, stdout: "", stderr: "fatal: rejected by policy" })
    expect(isTransientCommandFailure(branchOnly)).toBe(false)
  })

  it("feeds stdin without a shell", async () => {
    const result = await node("process.stdin.pipe(process.stdout)", "protocol=https\n\n")
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("protocol=https\n\n")
  })

  it("redacts secrets from diagnostics", () => {
    const token = `ghp_${"a".repeat(36)}`
    const failure = new CommandFailure({
      command: "git", args: ["push", `https://${token}@github.com/owner/repo`],
      exitCode: 128, stdout: "", stderr: `fatal: authentication failed for ${token}`,
    })
    expect(failure.message).not.toContain(token)
    expect(failure.message).toContain("[redacted-github-token]")
  })
})

describe("workspace failure classification", () => {
  const timedOut = new CommandFailure({
    command: "git", args: ["status", "--porcelain=v1"], exitCode: 124, stdout: "",
    stderr: "command timed out after 20000ms",
  })

  it("turns a transient Git timeout into a retryable scheduler action", () => {
    const mapped = workspaceFailure(timedOut)
    expect(mapped).toBeInstanceOf(ActionError)
    expect((mapped as ActionError).retryable).toBe(true)
    expect((mapped as ActionError).message).toContain("git status --porcelain=v1")
  })

  it("keeps permanent Git and preparation failures non-retryable", () => {
    const permanent = new CommandFailure({ command: "git", args: ["merge-base"], exitCode: 128, stdout: "", stderr: "fatal: not a git repository" })
    expect((workspaceFailure(permanent) as ActionError).retryable).toBe(false)
    expect((workspaceFailure(new WorkspacePreparationError("base_mismatch", "diverged", false)) as ActionError).retryable).toBe(false)
    expect((workspaceFailure(new WorkspacePreparationError("fetch_failed", "network", true)) as ActionError).retryable).toBe(true)
  })
})
