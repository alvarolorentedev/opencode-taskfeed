import { execa } from "execa"
import { redact } from "./redact.js"

export interface CommandResult {
  readonly command: string
  readonly args: readonly string[]
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly truncated?: boolean
}

export interface CommandOptions {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly stdin?: string
}

export interface CommandRunner {
  run(command: string, args: readonly string[], options?: CommandOptions): Promise<CommandResult>
}

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

export class CommandFailure extends Error {
  constructor(readonly result: CommandResult) {
    const invocation = [result.command, ...result.args].map((part) => redact(part)).join(" ")
    // Redact first: a credential cut in half by the length limit would no longer match any pattern.
    const output = redact((result.stderr || result.stdout).trim()).slice(0, 1_000)
    super(`${invocation} exited with ${result.exitCode}${output ? `: ${output}` : ""}`)
    this.name = "CommandFailure"
  }
}

const TRANSIENT =
  /timed out|timeout|connection reset|could not resolve host|temporary failure|network is unreachable|failed to connect|remote end hung up|early EOF|HTTP (?:408|429|50[0234])/iu

/** A timeout or a transient network failure; a permanent Git failure is not retried. */
export function isTransientCommandFailure(error: CommandFailure): boolean {
  return error.result.exitCode === 124 || TRANSIENT.test(error.result.stderr || error.result.stdout)
}

/**
 * Spawns through Execa without a shell. Arguments are always passed as an
 * array, output is bounded, and a timeout kills the process before it settles.
 */
export class ExecaCommandRunner implements CommandRunner {
  async run(command: string, args: readonly string[], options: CommandOptions = {}): Promise<CommandResult> {
    const timeoutMs = options.timeoutMs ?? 30_000
    const result = await execa(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      ...(options.stdin === undefined ? { stdin: "ignore" as const } : { input: options.stdin }),
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: MAX_OUTPUT_BYTES,
      reject: false,
      stripFinalNewline: false,
    })
    const truncated = result.isMaxBuffer === true
    return {
      command,
      args: [...args],
      // A capped process is killed without a real exit status; never let that read as success.
      exitCode: result.timedOut ? 124 : result.exitCode ?? 1,
      stdout: result.stdout,
      stderr: result.timedOut
        ? `command timed out after ${timeoutMs}ms\n${result.stderr}`
        : truncated
          ? `command output exceeded ${MAX_OUTPUT_BYTES} bytes and was terminated\n${result.stderr}`
          : result.stderr,
      ...(truncated ? { truncated: true } : {}),
    }
  }
}
