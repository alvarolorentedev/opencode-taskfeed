import { spawn } from "node:child_process"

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
  readonly maxBytes?: number
  readonly stdin?: string
  readonly onStdout?: (chunk: Buffer) => void
}

export interface CommandRunner {
  run(command: string, args: readonly string[], options?: CommandOptions): Promise<CommandResult>
}

export class CommandFailure extends Error {
  constructor(readonly result: CommandResult) {
    super(
      `${result.command} exited with ${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(0, 1_000)}`,
    )
    this.name = "CommandFailure"
  }
}

/**
 * Spawns without a shell. Arguments are always passed as an array so untrusted
 * issue text can never become shell syntax.
 */
export class NodeCommandRunner implements CommandRunner {
  async run(command: string, args: readonly string[], options: CommandOptions = {}): Promise<CommandResult> {
    const timeoutMs = options.timeoutMs ?? 30_000
    const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
    return await new Promise((resolve, reject) => {
      const child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env === undefined ? process.env : { ...process.env, ...options.env },
        shell: false,
        stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      })
      if (options.stdin !== undefined) {
        child.stdin?.end(options.stdin)
      }
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let total = 0
      let settled = false
      const finish = (result: CommandResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        fail(
          new CommandFailure({
            command,
            args,
            exitCode: 124,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: `command timed out after ${timeoutMs}ms`,
          }),
        )
      }, timeoutMs)
      timer.unref?.()
      const collect = (target: Buffer[], chunk: Buffer) => {
        total += chunk.byteLength
        if (total <= maxBytes) target.push(chunk)
      }
      child.stdout?.on("data", (chunk: Buffer) => {
        if (!options.onStdout) {
          collect(stdout, chunk)
          return
        }
        try {
          options.onStdout(chunk)
        } catch (error) {
          child.kill("SIGKILL")
          fail(error instanceof Error ? error : new Error(String(error)))
        }
      })
      child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk))
      child.on("error", fail)
      child.on("close", (code) => {
        const result: CommandResult = {
          command,
          args,
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: total > maxBytes ? `${Buffer.concat(stderr).toString("utf8")}\n[output truncated]` : Buffer.concat(stderr).toString("utf8"),
          truncated: total > maxBytes,
        }
        finish(result)
      })
    })
  }
}

export async function runRequired(
  runner: CommandRunner,
  command: string,
  args: readonly string[],
  options?: CommandOptions,
): Promise<string> {
  const result = await runner.run(command, args, options)
  if (result.exitCode !== 0) throw new CommandFailure(result)
  return result.stdout
}

export function jsonCommand<T>(stdout: string, label: string): T {
  try {
    return JSON.parse(stdout) as T
  } catch {
    throw new Error(`${label} returned invalid JSON`)
  }
}
