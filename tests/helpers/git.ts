import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd })).stdout.trim()
}

export async function createGitCheckout(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  await git(directory, "init", "-q", "--initial-branch=main")
  await git(directory, "config", "user.name", "Taskfeed Test")
  await git(directory, "config", "user.email", "taskfeed@example.invalid")
  await writeFile(path.join(directory, "README.md"), "base\n")
  await git(directory, "add", "README.md")
  await git(directory, "commit", "-qm", "base")
  return await git(directory, "rev-parse", "HEAD")
}
