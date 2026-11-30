import { stat } from "node:fs/promises"
import { FileMutex } from "../../src/storage/locks.js"

const [path, start] = process.argv.slice(2)
if (!path || !start) throw new Error("usage: lock-child.ts <lock> <start>")
for (;;) {
  try {
    await stat(start)
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const handle = await new FileMutex(path, { staleMs: 10_000 }).tryAcquire()
process.stdout.write(`${JSON.stringify({ token: handle?.token ?? null })}\n`)
process.exit(0)
