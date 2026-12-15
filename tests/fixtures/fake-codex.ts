import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

export interface FakeCodexControl {
  mode?: "complete" | "hold" | "permission" | "invalid-json" | "invalid-schema" | "fail"
  summary?: string
  result?: unknown
  error?: string
  command?: string
  reason?: string
  sequence?: FakeCodexControl[]
  completeOnRead?: boolean
}

export interface FakeCodex {
  readonly binary: string
  readonly stateDir: string
  readonly requests: string
  setControl(control: FakeCodexControl): void
  readControl(): FakeCodexControl
  log(): Array<Record<string, any>>
  threads(): Record<string, any>
}

const SOURCE = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const stateDir = process.env.FAKE_CODEX_STATE
if (!stateDir) process.exit(2)
const threadsDir = path.join(stateDir, "threads")
mkdirSync(threadsDir, { recursive: true })
const requests = path.join(stateDir, "requests.jsonl")
const controlFile = path.join(stateDir, "control.json")
let serverRequestID = 0
let sequence = 0

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, "utf8")) } catch { return fallback }
}
function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2))
}
function control() { return readJson(controlFile, { mode: "complete" }) }
function log(entry) { appendFileSync(requests, JSON.stringify({ at: Date.now(), ...entry }) + "\\n") }
function threadFile(id) { return path.join(threadsDir, id + ".json") }
function loadThread(id) { return readJson(threadFile(id), undefined) }
function saveThread(thread) { writeJson(threadFile(thread.id), thread) }
function reply(id, result, error) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) }) + "\\n")
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n")
}
function completeTurn(threadId, turnId, patch) {
  const thread = loadThread(threadId)
  if (!thread) return
  const turn = thread.turns.find((item) => item.id === turnId)
  if (!turn || turn.status !== "inProgress") return
  Object.assign(turn, patch)
  turn.completedAt = Date.now() / 1000
  saveThread(thread)
  notify("turn/completed", { threadId, turn })
}
function completeOnRead(thread, item) {
  const c = control()
  if (!c.completeOnRead) return
  for (const turn of thread.turns) {
    if (turn.status !== "inProgress") continue
    const text = c.result !== undefined ? JSON.stringify(c.result) : (c.summary ?? "Fake Codex completed after restart.")
    turn.status = "completed"
    turn.itemsView = "full"
    turn.items = [{ id: "msg_" + turn.id, type: "agentMessage", text }]
    turn.completedAt = Date.now() / 1000
  }
  saveThread(thread)
}
function runBehavior(threadId, turnId, behavior) {
  const mode = behavior.mode ?? "complete"
  log({ kind: "behavior", threadId, turnId, mode })
  if (mode === "hold") return
  if (mode === "permission") {
    const id = "srv_" + (++serverRequestID)
    log({ kind: "server-request", id, method: "item/commandExecution/requestApproval", threadId, turnId })
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id, method: "item/commandExecution/requestApproval",
      params: { threadId, turnId, command: behavior.command ?? "npm test", reason: behavior.reason ?? "Need to run tests" },
    }) + "\\n")
    return
  }
  const finish = () => {
    if (mode === "complete") {
      const text = behavior.result !== undefined
        ? JSON.stringify(behavior.result)
        : (behavior.summary ?? "Fake Codex completed the task.")
      completeTurn(threadId, turnId, {
        status: "completed", itemsView: "full",
        items: [{ id: "msg_" + turnId, type: "agentMessage", text }],
      })
    } else if (mode === "invalid-json") {
      completeTurn(threadId, turnId, {
        status: "completed", itemsView: "full",
        items: [{ id: "msg_" + turnId, type: "agentMessage", text: "not-json" }],
      })
    } else if (mode === "invalid-schema") {
      completeTurn(threadId, turnId, {
        status: "completed", itemsView: "full",
        items: [{ id: "msg_" + turnId, type: "agentMessage", text: JSON.stringify({ outcome: "done" }) }],
      })
    } else if (mode === "fail") {
      completeTurn(threadId, turnId, {
        status: "failed", error: { message: behavior.error ?? "Fake Codex failed" }, items: [],
      })
    }
  }
  const timer = setTimeout(finish, Number(behavior.delayMs ?? 5))
  timer.unref?.()
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  for (;;) {
    const index = buffer.indexOf("\\n")
    if (index < 0) break
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    handle(message)
  }
})
process.stdin.on("end", () => process.exit(0))

function handle(message) {
  if (message.id !== undefined && !message.method) {
    log({ kind: "client-response", id: message.id, result: message.result ?? null, error: message.error ?? null })
    return
  }
  const { id, method, params = {} } = message
  log({ kind: "request", method, params })
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params.protocolVersion ?? "2025-06-18",
      serverInfo: { name: "fake-codex", version: "0.172.0" }, capabilities: {},
    })
    return
  }
  if (method === "initialized") return
  if (method === "thread/start") {
    const thread = {
      id: "thr_" + process.pid + "_" + (++sequence), cwd: params.cwd, params, turns: [],
      activePermissionProfile: { id: params.permissions ?? "flowgraph_worker" },
    }
    saveThread(thread)
    reply(id, { thread: { id: thread.id, cwd: thread.cwd, turns: [] }, activePermissionProfile: thread.activePermissionProfile })
    return
  }
  if (method === "thread/resume") {
    const thread = loadThread(params.threadId)
    if (!thread) { reply(id, undefined, { code: -32600, message: "unknown thread" }); return }
    reply(id, { thread: { id: thread.id } })
    return
  }
  if (method === "thread/read") {
    const thread = loadThread(params.threadId)
    if (!thread) { reply(id, undefined, { code: -32600, message: "unknown thread" }); return }
    completeOnRead(thread)
    reply(id, { thread })
    return
  }
  if (method === "turn/start") {
    const thread = loadThread(params.threadId)
    if (!thread) { reply(id, undefined, { code: -32600, message: "unknown thread" }); return }
    const c = control()
    const turnIndex = thread.turns.length
    const selected = Array.isArray(c.sequence) ? (c.sequence[turnIndex] ?? { mode: "complete" }) : c
    const n = thread.turns.length + 1
    const turn = {
      id: "turn_" + n, threadId: thread.id, status: "inProgress", items: [], itemsView: "full",
      clientUserMessageId: params.clientUserMessageId, startedAt: Date.now() / 1000,
    }
    thread.turns.push(turn)
    saveThread(thread)
    reply(id, { turn: { id: turn.id, status: "inProgress" } })
    runBehavior(thread.id, turn.id, selected)
    return
  }
  if (method === "turn/interrupt") {
    const thread = loadThread(params.threadId)
    if (!thread) { reply(id, undefined, { code: -32600, message: "unknown thread" }); return }
    const turn = thread.turns.find((item) => item.id === params.turnId)
    if (turn && turn.status === "inProgress") {
      turn.status = "interrupted"
      turn.completedAt = Date.now() / 1000
      saveThread(thread)
      notify("turn/completed", { threadId: thread.id, turn })
    }
    reply(id, {})
    return
  }
  reply(id, undefined, { code: -32601, message: "method not found: " + method })
}
`

export function writeFakeCodex(root: string): FakeCodex {
  const stateDir = path.join(root, "fake-codex-state")
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(path.join(stateDir, "threads"), { recursive: true })
  const binary = path.join(root, "fake-codex.mjs")
  writeFileSync(binary, SOURCE)
  chmodSync(binary, 0o755)
  const requests = path.join(stateDir, "requests.jsonl")
  const controlFile = path.join(stateDir, "control.json")
  writeFileSync(controlFile, JSON.stringify({ mode: "complete" }))
  const setControl = (control: FakeCodexControl) => writeFileSync(controlFile, JSON.stringify(control))
  const readControl = () => JSON.parse(readFileSync(controlFile, "utf8")) as FakeCodexControl
  const log = () => {
    try {
      return readFileSync(requests, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>)
    } catch {
      return []
    }
  }
  const threads = () => {
    const result: Record<string, any> = {}
    const dir = path.join(stateDir, "threads")
    let names: string[] = []
    try { names = readdirSync(dir) } catch { names = [] }
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      result[name.slice(0, -5)] = JSON.parse(readFileSync(path.join(dir, name), "utf8"))
    }
    return result
  }
  return { binary, stateDir, requests, setControl, readControl, log, threads }
}
