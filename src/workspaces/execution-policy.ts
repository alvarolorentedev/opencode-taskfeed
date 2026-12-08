import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises"
import { constants } from "node:fs"
import path from "node:path"
import { WorkspacePreparationError } from "../core/ports.js"
import type { PolicyFiles } from "../core/types.js"

export const policyRoots = (workflow: boolean) => workflow
  ? [".opencode/agents", ".opencode/agent", ".flowgraph"]
  : [".opencode/agents", ".opencode/agent"]

export function isPolicyFile(file: string, workflow: boolean): boolean {
  return /^\.opencode\/agents?\/.+\.md$/u.test(file) ||
    (workflow && /^\.flowgraph\/(?:workflows\/.+|[^/]+)\.ya?ml$/u.test(file))
}

function conflict(detail: string): never {
  throw new WorkspacePreparationError("workspace_conflict", `Execution policy conflict: ${detail}`)
}

async function info(file: string) {
  return await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
}

async function directory(root: string, relative: string): Promise<boolean> {
  let current = root
  for (const part of relative.split("/")) {
    if (!part || part === "." || part === ".." || /[\\\x00-\x1f]/u.test(part)) conflict(`invalid path ${relative}`)
    current = path.join(current, part)
    const stat = await info(current)
    if (!stat) return false
    if (!stat.isDirectory()) conflict(`expected a regular directory at ${path.relative(root, current)}`)
  }
  return true
}

async function readFile(root: string, file: string) {
  if (!await directory(root, path.posix.dirname(file))) return undefined
  if (/[\\\x00-\x1f]/u.test(file)) conflict(`invalid path ${JSON.stringify(file)}`)
  const absolute = path.join(root, file)
  const stat = await info(absolute)
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) conflict(`expected a regular policy file up to 2 MiB at ${file}`)
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const content = await handle.readFile()
    const mode = stat.mode & 0o111 ? "100755" : "100644"
    const blob = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex")
    return { content, mode, digest: `${mode}:${blob}` }
  } finally {
    await handle.close()
  }
}

export async function readPolicyFiles(root: string, workflow: boolean) {
  const files = new Map<string, NonNullable<Awaited<ReturnType<typeof readFile>>>>()
  let bytes = 0
  const visit = async (relative: string): Promise<void> => {
    if (!await directory(root, relative)) return
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const file = `${relative}/${entry.name}`
      if (isPolicyFile(file, workflow)) {
        const value = await readFile(root, file)
        if (!value) conflict(`policy file disappeared at ${file}`)
        bytes += value.content.length
        if (bytes > 16 * 1024 * 1024 || files.size >= 2_000) conflict("policy files exceed the verification limit")
        files.set(file, value)
      } else if (file === ".flowgraph/workflows" || (relative !== ".flowgraph" && entry.isDirectory())) {
        await visit(file)
      } else if (relative.startsWith(".opencode/") && entry.isSymbolicLink()) {
        conflict(`unsupported symlink at ${file}`)
      }
    }
  }
  for (const rootPath of policyRoots(workflow)) await visit(rootPath)
  return files
}

export async function syncPolicyFiles(input: {
  canonical: string
  worktree: string
  workflow: boolean
  base: PolicyFiles
  head: PolicyFiles
  staged: ReadonlySet<string>
  previous?: PolicyFiles
  expected: PolicyFiles
}) {
  const canonical = await readPolicyFiles(input.canonical, input.workflow)
  const worktree = await readPolicyFiles(input.worktree, input.workflow)
  const paths = new Set([...Object.keys(input.expected), ...canonical.keys(), ...worktree.keys(),
    ...Object.keys(input.head), ...Object.keys(input.previous ?? input.base), ...input.staged])
  const updates: string[] = []
  for (const file of [...paths].sort()) {
    if (!isPolicyFile(file, input.workflow)) conflict(`invalid policy file ${file}`)
    const desired = canonical.get(file)?.digest
    const actual = worktree.get(file)?.digest
    const prior = (input.previous ?? input.base)[file]
    if (desired !== input.expected[file]) conflict(`canonical file changed after retry was requested at ${file}`)
    if (input.staged.has(file)) conflict(`staged changes at ${file}`)
    if (![input.base[file], prior, desired].includes(input.head[file])) conflict(`committed changes at ${file}`)
    if (actual === desired) continue
    if (actual !== prior || (!input.previous && actual !== input.head[file])) conflict(`local changes at ${file}`)
    updates.push(file)
  }
  for (const file of updates) {
    const entry = canonical.get(file)
    const target = path.join(input.worktree, file)
    if ((await readFile(input.worktree, file))?.digest !== worktree.get(file)?.digest) {
      conflict(`local changes during refresh at ${file}`)
    }
    if (!entry) {
      await rm(target)
      continue
    }
    await mkdir(path.dirname(target), { recursive: true })
    const temp = path.join(path.dirname(target), `.taskfeed-policy-${randomUUID()}`)
    const handle = await open(temp, "wx", entry.mode === "100755" ? 0o755 : 0o644)
    try {
      try {
        await handle.writeFile(entry.content)
      } finally {
        await handle.close()
      }
      await rename(temp, target)
    } finally {
      await rm(temp, { force: true })
    }
  }
}
