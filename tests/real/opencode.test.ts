import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { chmod, cp, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { OpenCode } from "@opencode/client"
import { TaskfeedRpc } from "../../src/rpc.js"
import { FlowgraphRpc } from "../../src/executors/flowgraph/rpc.js"
import { resolveSessionTarget } from "../../src/client/session-target.js"

const exec = promisify(execFile)
const enabled = process.env.RUN_REAL_OPENCODE === "1"
const taskfeedPlugin = path.resolve(import.meta.dirname, "../..")
const packedTaskfeed = process.env.TASKFEED_PACKED_SOURCE ?? taskfeedPlugin
const flowgraphPlugin = process.env.FLOWGRAPH_PLUGIN ?? path.resolve(taskfeedPlugin, "../opencode-flowgraph")
const roots: string[] = []
const children: ChildProcess[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd })).stdout.trim()
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") return reject(new Error("no port"))
      const port = address.port
      server.close(() => resolve(port))
    })
    server.on("error", reject)
  })
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      // Bound each attempt: a provider or RPC call that never settles must not
      // consume the whole wait budget.
      const attempt = fn()
      attempt.catch(() => undefined)
      const value = await Promise.race([
        attempt,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 15_000)),
      ])
      if (value !== undefined) return value
      last = undefined
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last instanceof Error ? last.message : JSON.stringify(last)}` : ""}`)
}

function opencodeBin(): string {
  return process.env.OPENCODE_BIN ?? "opencode"
}

const fakeGh = `#!/usr/bin/env python3
import json, os, re, sys, subprocess
from datetime import datetime, timezone
args = sys.argv[1:]
project = os.path.realpath(os.getcwd())
project_fixture = os.path.join(os.path.dirname(project), "fake")
if os.path.isfile(os.path.join(project_fixture, "base-sha")):
    root = project_fixture
else:
    root = os.environ["FAKE_GH_ROOT"]
    project = os.path.realpath(os.environ.get("FAKE_PROJECT", ""))
base_sha = open(os.path.join(root, "base-sha")).read().strip()
def worktree_head(branch=None):
    if project:
        if branch:
            try:
                sha = subprocess.check_output(["git", "-C", project, "rev-parse", "--verify", branch], text=True).strip()
                return sha, branch
            except Exception:
                pass
        try:
            listing = subprocess.check_output(["git", "-C", project, "worktree", "list", "--porcelain"], text=True)
            for line in listing.splitlines():
                if line.startswith("worktree "):
                    candidate = line[len("worktree "):]
                    if os.path.realpath(candidate) != project:
                        sha = subprocess.check_output(["git", "-C", candidate, "rev-parse", "HEAD"], text=True).strip()
                        ref = subprocess.check_output(["git", "-C", candidate, "branch", "--show-current"], text=True).strip()
                        return sha, ref
        except Exception:
            pass
    if branch:
        return base_sha, branch
    return base_sha, "taskfeed/issue-1"
def head_sha(branch=None):
    return worktree_head(branch)[0]
def issue_numbers():
    numbers = [1]
    extra = os.path.join(root, "extra-issues.json")
    if os.path.exists(extra):
        for number in json.load(open(extra)):
            if number not in numbers:
                numbers.append(number)
    return numbers
def label_file(number):
    return os.path.join(root, "labels-%d.json" % number)
def labels(number):
    stored = label_file(number)
    return json.load(open(stored)) if os.path.exists(stored) else ["agent-ready"]
def issue_summary(number):
    return {"number": number, "title": "Taskfeed fixture" if number == 1 else "Taskfeed fixture %d" % number, "html_url": "https://github.com/owner/repo/issues/%d" % number, "updated_at": now, "labels": [{"name": name} for name in labels(number)]}
now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
stable_time = datetime.fromtimestamp(os.stat(os.path.join(root, "base-sha")).st_mtime, timezone.utc).isoformat().replace("+00:00", "Z")
def out(v):
    print(json.dumps(v) if not isinstance(v, str) else v); sys.exit(0)
if args[:1] == ["auth"]:
    print("Logged in", file=sys.stderr); sys.exit(0)
if args[:1] == ["label"]:
    if "list" in args: out([{"name":"agent-ready"},{"name":"agent-running"},{"name":"agent-review"},{"name":"agent-blocked"},{"name":"agent-completed"}])
    out("")
if args[:1] == ["issue"] and args[1:2] == ["edit"]:
    number = int(args[2])
    if number in issue_numbers():
        current = set(labels(number))
        for index, value in enumerate(args):
            if value == "--add-label": current.add(args[index+1])
            if value == "--remove-label": current.discard(args[index+1])
        json.dump(sorted(current), open(label_file(number), "w"))
    out("")
if args[:1] == ["repo"]: out({"nameWithOwner":"owner/repo","defaultBranchRef":{"name":"main"}})
if args[:1] != ["api"]: print("unhandled "+repr(args), file=sys.stderr); sys.exit(1)
ep = next((a for a in args if a.startswith("repos/")), "")
method = args[args.index("--method")+1] if "--method" in args else "GET"
if "user" in args: out({"login":"taskfeed"})
if ep == "repos/owner/repo":
    out({"full_name":"owner/repo","default_branch":"main","permissions":{"push":True,"admin":True}})
if ep.startswith("repos/owner/repo/issues?"):
    out([issue_summary(number) for number in issue_numbers() if "agent-ready" in labels(number)])
m = re.match(r"repos/owner/repo/issues/(\\d+)/timeline", ep)
if m:
    number = int(m.group(1))
    events = [{"id":number,"event":"labeled","actor":{"login":"alice"},"label":{"name":"agent-ready"},"created_at":stable_time}]
    events.append({"event":"cross-referenced","source":{"issue":{"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","pull_request":{}}}})
    out(events)
if ep.startswith("repos/owner/repo/pulls/9"):
    store = os.path.join(root, "pulls.json")
    if os.path.exists(store):
        pull = json.load(open(store))[0]
        sha, ref = worktree_head(pull["head"]["ref"])
        pull["head"]["sha"] = sha
        out(pull)
    sha, ref = worktree_head()
    out({"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","draft":False,"head":{"ref":ref,"sha":sha},"base":{"ref":"main"}})
if ep.startswith("repos/owner/repo/pulls"):
    store = os.path.join(root, "pulls.json")
    pulls = json.load(open(store)) if os.path.exists(store) else []
    if method == "POST":
        body = json.loads(sys.stdin.read() or "{}")
        branch = body.get("head","")
        pull = {"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","draft":bool(body.get("draft")),"head":{"ref":branch,"sha":head_sha(branch)},"base":{"ref":body.get("base","main")}}
        pulls = [pull]
        json.dump(pulls, open(store, "w"))
        out(pull)
    out(pulls)
if ep.startswith("repos/owner/repo/issues/comments/"):
    cid = ep.rsplit("/", 1)[-1]
    comments_store = os.path.join(root, "comments.json")
    published = json.load(open(comments_store)) if os.path.exists(comments_store) else []
    for comment in published:
        if str(comment["id"]) == cid:
            out(comment)
    stored = os.path.join(root, "approval.json")
    if os.path.exists(stored):
        comment = json.load(open(stored))
        if str(comment["id"]) == cid:
            out(comment)
    out({})
if ep.startswith("repos/owner/repo/issues/comments?"):
    comments_store = os.path.join(root, "comments.json")
    published = json.load(open(comments_store)) if os.path.exists(comments_store) else []
    approval = os.path.join(root, "approval.txt")
    stored = os.path.join(root, "approval.json")
    approval_number = os.path.join(root, "approval-sequence")
    if os.path.exists(approval) and not os.path.exists(stored):
        sequence = int(open(approval_number).read()) if os.path.exists(approval_number) else 600
        open(approval_number, "w").write(str(sequence + 1))
        json.dump({"id":sequence,"user":{"login":"alice"},"body":open(approval).read(),"created_at":now,"updated_at":now,"issue_url":"https://api.github.com/repos/owner/repo/issues/1"}, open(stored, "w"))
    out(published + ([json.load(open(stored))] if os.path.exists(stored) else []))
m = re.match(r"repos/owner/repo/issues/(\\d+)/comments", ep)
if m:
    number = int(m.group(1))
    issue_url = "https://api.github.com/repos/owner/repo/issues/%d" % number
    comments_store = os.path.join(root, "comments.json")
    published = json.load(open(comments_store)) if os.path.exists(comments_store) else []
    if method == "POST":
        body = json.loads(sys.stdin.read() or "{}").get("body", "")
        counter = os.path.join(root, "next-comment-id")
        comment_id = int(open(counter).read()) if os.path.exists(counter) else 500+number
        open(counter, "w").write(str(comment_id + 1))
        comment = {"id":comment_id,"user":{"login":"taskfeed"},"body":body,"created_at":now,"updated_at":now,"html_url":"https://github.com/owner/repo/issues/%d#issuecomment-%d" % (number, comment_id),"issue_url":issue_url}
        published = [item for item in published if item["id"] != comment["id"]] + [comment]
        json.dump(published, open(comments_store, "w"))
        open(os.path.join(root, "last-comment"), "w").write(body)
        out({"id":comment["id"],"html_url":comment["html_url"]})
    if method == "PATCH":
        body = json.loads(sys.stdin.read() or "{}").get("body", "")
        comment_id = int(ep.rsplit("/", 1)[-1])
        for comment in published:
            if comment["id"] == comment_id: comment["body"] = body; comment["updated_at"] = now
        json.dump(published, open(comments_store, "w"))
        out({"id":comment_id})
    comments = [item for item in published if item.get("issue_url") == issue_url]
    approval = os.path.join(root, "approval.txt")
    stored = os.path.join(root, "approval.json")
    if os.path.exists(approval):
        if os.path.exists(stored):
            comment = json.load(open(stored))
        else:
            comment = {"id":600+number,"user":{"login":"alice"},"body":open(approval).read(),"created_at":now,"updated_at":now,"issue_url":issue_url}
            json.dump(comment, open(stored, "w"))
        if comment.get("issue_url") == issue_url: comments.append(comment)
    comments.extend(item for item in ([json.load(open(stored))] if os.path.exists(stored) else []) if item.get("issue_url") == issue_url and item["id"] not in [comment["id"] for comment in comments])
    out(comments)
m = re.match(r"repos/owner/repo/issues/(\\d+)(?:\\?.*)?$", ep)
if m:
    number = int(m.group(1))
    if number not in issue_numbers():
        print("unhandled "+ep, file=sys.stderr); sys.exit(1)
    out({"number":number,"title":issue_summary(number)["title"],"html_url":"https://github.com/owner/repo/issues/%d" % number,"body":"Implement this in an isolated worktree.","state":"open","updated_at":now,"labels":issue_summary(number)["labels"]})
print("unhandled "+ep, file=sys.stderr); sys.exit(1)
`

interface ServerHandle {
  readonly base: string
  readonly password: string
  readonly child: ChildProcess
  output(): string
  client(): ReturnType<typeof OpenCode.make>
  rpc(id: string, method: string, input?: unknown, location?: string): Promise<any>
  session(location: string): Promise<any>
  close(): Promise<void>
  crash(): Promise<void>
}

async function startServer(input: {
  root: string
  project: string
  xdg: string
  fakeRoot: string
  port: number
}): Promise<ServerHandle> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => value !== undefined && !/^(VITEST|VITE_|NODE_ENV|NODE_OPTIONS)/u.test(key),
    ),
  )
  const child = spawn(opencodeBin(), ["serve", "--hostname", "127.0.0.1", "--port", String(input.port), "--print-logs"], {
    cwd: input.project,
    env: {
      ...inherited,
      NODE_ENV: "production",
      PATH: `${path.join(input.root, "bin")}:${process.env.PATH ?? ""}`,
      XDG_CONFIG_HOME: path.join(input.xdg, "config"),
      XDG_DATA_HOME: path.join(input.xdg, "data"),
      XDG_STATE_HOME: path.join(input.xdg, "state"),
      XDG_CACHE_HOME: path.join(input.xdg, "cache"),
      XDG_RUNTIME_DIR: path.join(input.root, "runtime"),
      OPENCODE_SERVER_PASSWORD: "",
      FAKE_GH_ROOT: input.fakeRoot,
      FAKE_PROJECT: input.project,
      MOCK_API_KEY: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  children.push(child)
  let output = ""
  const capture = (chunk: Buffer) => {
    // Bounded in-memory capture only; the OpenCode log directory remains the
    // durable diagnostic source and tests must not fill a small /tmp volume.
    if (output.length < 2_000_000) output += chunk.toString()
  }
  child.stdout.on("data", capture)
  child.stderr.on("data", capture)
  const password = await waitFor(async () => {
    const match = /server password ([^\s]+)/u.exec(output)
    return match?.[1]
  }, 20_000, "OpenCode server password")
  const base = `http://127.0.0.1:${input.port}`
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
  const handle: ServerHandle = {
    base,
    password,
    child,
    output: () => output,
    client: () => OpenCode.make({ baseUrl: base, headers }),
    async rpc(id, method, body = {}, location) {
      const contract = id === "taskfeed" ? TaskfeedRpc : id === "flowgraph" ? FlowgraphRpc : undefined
      if (!contract) throw new Error(`unsupported test RPC: ${id}`)
      const client = OpenCode.make({ baseUrl: base, headers }).rpc(contract) as any
      try {
        return await client[method](body, location ? { location: { directory: location } } : undefined)
      } catch (error) {
        throw new Error(JSON.stringify(error))
      }
    },
    async session(location) {
      const response = await fetch(`${base}/api/session`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ location: { directory: location }, title: "Taskfeed real test" }),
      })
      const value = (await response.json()) as any
      if (!value.data) throw new Error(JSON.stringify(value))
      return value.data
    },
    async crash() {
      child.kill("SIGKILL")
      await new Promise((resolve) => setTimeout(resolve, 500))
    },
    async close() {
      child.kill("SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      child.kill("SIGKILL")
    },
  }
  await waitFor(async () => {
    const response = await fetch(`${base}/api/info`, { headers })
    return response.status === 200 ? true : undefined
  }, 20_000, "server health")
  return handle
}

async function copyTrackedPluginFiles(source: string, destination: string): Promise<void> {
  await cp(path.join(source, "src"), path.join(destination, "src"), {
    recursive: true,
    filter: (file) => !path.basename(file).startsWith("._"),
  })
  await cp(path.join(source, "package.json"), path.join(destination, "package.json"))
}

async function copyPlugin(root: string, source: string, name: string): Promise<string> {
  const destination = path.join(root, "plugins", name)
  await mkdir(destination, { recursive: true })
  await copyTrackedPluginFiles(source, destination)
  await symlink(path.join(source === packedTaskfeed ? taskfeedPlugin : source, "node_modules"), path.join(destination, "node_modules"), "dir")
  return destination
}

/** Copies another revision's plugin source but reuses the candidate's installed dependencies. */
async function copyPluginRevision(root: string, source: string, name: string): Promise<string> {
  const destination = path.join(root, "plugins", name)
  await mkdir(destination, { recursive: true })
  await copyTrackedPluginFiles(source, destination)
  await symlink(path.join(taskfeedPlugin, "node_modules"), path.join(destination, "node_modules"), "dir")
  return destination
}

/** Replaces a copied plugin's source in place so its configured path never changes. */
async function replacePluginSource(destination: string, source: string): Promise<void> {
  await rm(path.join(destination, "src"), { recursive: true, force: true })
  await rm(path.join(destination, "package.json"), { force: true })
  await copyTrackedPluginFiles(source, destination)
}

async function setPlugins(project: string, plugins: readonly string[]): Promise<void> {
  const file = path.join(project, "opencode.jsonc")
  const config = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
  await writeFile(file, JSON.stringify({ ...config, plugin: plugins }, null, 2))
}

async function advanceCanonicalPolicy(project: string): Promise<void> {
  const file = path.join(project, "opencode.jsonc")
  const config = JSON.parse(await readFile(file, "utf8"))
  await writeFile(file, JSON.stringify({
    ...config,
    agents: {
      ...config.agents,
      "new-maintainer-agent": { description: "A new canonical agent for later tasks", mode: "primary" },
    },
  }, null, 2))
  await git(project, "add", "opencode.jsonc")
  await git(project, "commit", "-qm", "advance canonical execution policy")
  await git(project, "push", "-q", "origin", "main")
}

async function readySnapshot(
  server: ServerHandle,
  project: string,
  timeoutMs: number,
): Promise<any> {
  return await waitFor(async () => {
    try {
      const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, project)
      return snapshot?.scheduler?.leader && snapshot.config?.status === "valid" ? snapshot : undefined
    } catch {
      return undefined
    }
  }, timeoutMs, "Taskfeed RPC readiness")
}

async function deleteSession(server: ServerHandle, sessionID: string): Promise<void> {
  const auth = { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` }
  const response = await fetch(`${server.base}/api/session/${sessionID}`, { method: "DELETE", headers: auth })
  if (!response.ok && response.status !== 404) {
    throw new Error(`could not delete native session ${sessionID}: HTTP ${response.status}`)
  }
}

async function reportNativeFailure(server: ServerHandle, project: string, label: string): Promise<void> {
  const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, project).catch((error) => ({ error: String(error) }))
  console.error(`${label} snapshot`, JSON.stringify(snapshot, null, 2).slice(0, 5_000))
  console.error(
    server.output().split("\n").filter((line) => /taskfeed|error|warn|plugin|failed|prepare/i.test(line)).slice(-80).join("\n"),
  )
}

async function writeFakeGh(root: string): Promise<{ bin: string; fakeRoot: string }> {
  const bin = path.join(root, "bin")
  const fakeRoot = path.join(root, "fake")
  await mkdir(bin, { recursive: true })
  await mkdir(fakeRoot, { recursive: true })
  await writeFile(path.join(bin, "gh"), fakeGh)
  await chmod(path.join(bin, "gh"), 0o755)
  const gitBin = (await exec("which", ["git"])).stdout.trim()
  const gitShim = path.join(bin, "git")
  await writeFile(gitShim, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process")
const args = process.argv.slice(2)
const git = ${JSON.stringify(gitBin)}
if (args[0] === "remote" && args[1] === "get-url") {
  const result = spawnSync(git, args, { encoding: "utf8" })
  process.stdout.write(result.stdout.trim() === ${JSON.stringify(path.join(root, "remote.git"))}
    ? "https://github.com/owner/repo.git\\n" : result.stdout)
  process.stderr.write(result.stderr)
  process.exit(result.status ?? 1)
}
process.exit(spawnSync(git, args, { stdio: "inherit" }).status ?? 1)
`)
  await chmod(gitShim, 0o755)
  return { bin, fakeRoot }
}

async function writeApproval(root: string, body: string): Promise<void> {
  await rm(path.join(root, "approval.json"), { force: true })
  await writeFile(path.join(root, "approval.txt"), body)
}

async function cleanup(): Promise<void> {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL")
  }
  if (process.env.KEEP_REAL_TMP === "1") {
    for (const root of roots) console.error(`kept real test root: ${root}`)
    return
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
}

afterAll(cleanup)

function mockModelServer(workflowOutcome: "done" | "no_change" = "done") {
  let calls = 0
  let toolCalls = 0
  let initialDelayMs = 0
  let hanging = false
  let slowTool = false
  const parked: import("node:http").ServerResponse[] = []
  const commands: string[] = []
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ object: "list", data: [{ id: "mock", object: "model", created: 0, owned_by: "test" }] }))
      return
    }
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404)
      response.end()
      return
    }
    if (hanging) {
      // Keep the request open so the provider never completes this execution.
      parked.push(response)
      return
    }
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", async () => {
      calls++
      const payload = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }
      const messages = payload.messages ?? []
      let lastUser = -1
      for (let index = 0; index < messages.length; index++) if (messages[index]?.role === "user") lastUser = index
      const hasToolResult = messages.slice(lastUser + 1).some((message) => message.role === "tool")
      const rework = commands.length > 0 || /changes requested|requested changes|changes_requested|Continue work in this existing Taskfeed worktree/iu.test(JSON.stringify(messages))
      const flowgraph = JSON.stringify(messages).includes("Workflow node:")
      const id = `chatcmpl-${calls}`
      const created = Math.floor(Date.now() / 1000)
      if (!hasToolResult && initialDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, initialDelayMs))
        if (response.destroyed) return
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      const send = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`)
      if (!hasToolResult && workflowOutcome !== "no_change") {
        toolCalls++
        const command = slowTool && !rework
          ? "sleep 300"
          : rework
            ? "printf 'reworked by mock agent\\n' >> taskfeed-result.txt && git add taskfeed-result.txt && git commit -m 'mock rework'"
            : "printf 'created by mock agent\\n' > taskfeed-result.txt && git add taskfeed-result.txt && git commit -m 'mock implementation'"
        commands.push(command)
        send({
          id,
          object: "chat.completion.chunk",
          created,
          model: "mock",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: `call_${toolCalls}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command, description: "Create and commit the Taskfeed fixture change" }) } }],
            },
            finish_reason: null,
          }],
        })
        send({ id, object: "chat.completion.chunk", created, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      } else if (flowgraph && !messages.some((message) => message.role === "tool" && JSON.stringify(message).includes("Workflow outcome recorded"))) {
        toolCalls++
        send({
          id,
          object: "chat.completion.chunk",
          created,
          model: "mock",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: `call_${toolCalls}`, type: "function", function: { name: "flowgraph_report", arguments: JSON.stringify({ outcome: workflowOutcome, summary: "Mock workflow node completed in the Taskfeed worktree.", feedback: "", evidence: [] }) } }],
            },
            finish_reason: null,
          }],
        })
        send({ id, object: "chat.completion.chunk", created, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      } else {
        send({ id, object: "chat.completion.chunk", created, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: rework ? "Rework committed in the Taskfeed worktree." : "Implementation committed in the Taskfeed worktree." }, finish_reason: null }] })
        send({ id, object: "chat.completion.chunk", created, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      }
      response.write("data: [DONE]\n\n")
      response.end()
    })
  })
  return {
    start: async (port: number) => {
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve))
      return {
        url: `http://127.0.0.1:${port}/v1`,
        calls: () => calls,
        commands: () => [...commands],
        hang: (value: boolean) => {
          hanging = value
          if (!value) {
            for (const response of parked.splice(0)) response.destroy()
          }
        },
        delay: (ms: number) => { initialDelayMs = ms },
        slow: (value: boolean) => {
          slowTool = value
        },
        reset: () => {
          commands.length = 0
        },
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const response of parked.splice(0)) response.destroy()
        server.close(() => resolve())
      }),
  }
}

async function makeRepo(input: {
  execution: "agent" | "workflow"
  publication: boolean
  workflow?: boolean
  workflowKind?: "plan" | "implementation" | "inventory" | "no-change"
  modelBaseUrl?: string
  agentName?: string
  customAgent?: boolean
  executionTimeoutSeconds?: number
  stallSeconds?: number
  extraIssues?: readonly number[]
  concurrency?: number
}): Promise<{ root: string; project: string; xdg: string; baseSHA: string; fake: { bin: string; fakeRoot: string } }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-real-"))
  roots.push(root)
  const project = path.join(root, "project")
  const xdg = path.join(root, "xdg")
  await mkdir(path.join(project, ".flowgraph", "workflows"), { recursive: true })
  await mkdir(path.join(xdg, "config"), { recursive: true })
  await mkdir(path.join(xdg, "data"), { recursive: true })
  await mkdir(path.join(xdg, "state"), { recursive: true })
  await mkdir(path.join(xdg, "cache"), { recursive: true })
  await mkdir(path.join(root, "runtime"), { recursive: true, mode: 0o700 })
  await git(project, "init", "-q")
  await git(project, "branch", "-M", "main")
  await git(project, "config", "user.name", "Test")
  await git(project, "config", "user.email", "test@example.invalid")
  await writeFile(path.join(project, "README.md"), "fixture\n")
  if (input.workflow && input.workflowKind === "inventory") {
    const fixtures = path.join(taskfeedPlugin, "tests", "fixtures", "phase2", "project")
    await mkdir(path.join(project, ".opencode", "agents"), { recursive: true })
    await cp(path.join(fixtures, ".flowgraph", "workflows", "inventory.yaml"), path.join(project, ".flowgraph", "workflows", "inventory.yaml"))
    await cp(path.join(fixtures, ".opencode", "agents", "inventory-scout.md"), path.join(project, ".opencode", "agents", "inventory-scout.md"))
  } else if (input.workflowKind === "no-change") {
    await writeFile(path.join(project, ".flowgraph", "workflows", "no-change.yaml"), `version: 1
name: no-change
entry: inspect
limits: { max_steps: 1, timeout_seconds: 300 }
nodes:
  inspect: { agent: build, routes: { no_change: complete } }
`)
  } else if (input.workflow) {
    await writeFile(
      path.join(project, ".flowgraph", "workflows", "taskfeed-plan.yaml"),
      `version: 1
name: taskfeed-plan
entry: plan
limits:
  max_steps: 8
  timeout_seconds: 300
nodes:
  plan:
    agent: build
    next: plan_review
  plan_review:
    human: true
    label: Review the technical plan
    review: content
    routes:
      approved: implement
      changes_requested: plan
  implement:
    agent: build
    next: implementation_review
  implementation_review:
    human: true
    label: Review the implementation
    routes:
      approved: complete
      changes_requested: implement
`,
    )
    await writeFile(
      path.join(project, ".flowgraph", "workflows", "taskfeed-implementation.yaml"),
      `version: 1
name: taskfeed-implementation
entry: implement
limits:
  max_steps: 6
  timeout_seconds: 300
nodes:
  implement:
    agent: build
    next: implementation_review
  implementation_review:
    human: true
    label: Review the implementation
    routes:
      approved: complete
      changes_requested: implement
`,
    )
  }
  await writeFile(
    path.join(project, ".taskfeed.yaml"),
    `version: 1
source:
  type: github
  repository: owner/repo
  labels: [agent-ready]
execution:
  type: ${input.execution}
  name: ${
    input.execution === "agent"
      ? (input.agentName ?? "build")
      : input.workflowKind === "plan"
        ? "taskfeed-plan"
        : input.workflowKind === "inventory"
          ? "inventory"
          : input.workflowKind === "no-change" ? "no-change" : "taskfeed-implementation"
  }
scheduler:
  enabled: true
  poll_interval_seconds: 5
  concurrency: ${input.concurrency ?? 1}
approvals:
  authorized_users: [alice]
  enqueue_users: [alice]
publication:
  enabled: ${input.publication}
${
  input.executionTimeoutSeconds === undefined && input.stallSeconds === undefined
    ? ""
    : `limits:
${input.executionTimeoutSeconds === undefined ? "" : `  execution_timeout_seconds: ${input.executionTimeoutSeconds}\n`}${input.stallSeconds === undefined ? "" : `  stall_seconds: ${input.stallSeconds}\n`}`
}
`,
  )
  const taskfeedCopy = await copyPlugin(root, packedTaskfeed, "taskfeed")
  const flowgraphCopy = input.workflow ? await copyPlugin(root, flowgraphPlugin, "flowgraph") : undefined
  const plugins = [...(flowgraphCopy ? [flowgraphCopy] : []), taskfeedCopy]
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    ...(input.concurrency ? {
      plugins: [...(flowgraphCopy ? [flowgraphCopy] : []), { package: taskfeedCopy, options: { globalConcurrency: input.concurrency } }],
    } : { plugin: plugins }),
    experimental: { location_idle_timeout: false },
  }
  if (input.modelBaseUrl) {
    config.model = "mock/mock"
    config.default_agent = input.agentName ?? "build"
    if (input.customAgent && input.agentName) {
      config.agents = {
        [input.agentName]: {
          mode: "primary",
          description: "Project-defined Taskfeed acceptance agent",
        },
      }
    }
    config.providers = {
      mock: {
        name: "Mock",
        env: ["MOCK_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: input.modelBaseUrl },
        models: { mock: { name: "Mock", limit: { context: 32000, output: 4096 } } },
      },
    }
  }
  await writeFile(path.join(project, "opencode.jsonc"), JSON.stringify(config, null, 2))
  await git(project, "add", ".")
  await git(project, "commit", "-qm", "fixture")
  const baseSHA = await git(project, "rev-parse", "HEAD")
  const remote = path.join(root, "remote.git")
  await mkdir(remote)
  await git(remote, "init", "--bare", "-q")
  await git(project, "remote", "add", "origin", remote)
  await git(project, "push", "-q", "-u", "origin", "main")
  await git(remote, "symbolic-ref", "HEAD", "refs/heads/main")
  await git(project, "remote", "set-head", "origin", "main")
  const fake = await writeFakeGh(root)
  await writeFile(path.join(fake.fakeRoot, "base-sha"), baseSHA)
  if (input.extraIssues && input.extraIssues.length > 0) {
    await writeFile(path.join(fake.fakeRoot, "extra-issues.json"), JSON.stringify(input.extraIssues))
  }
  return { root, project, xdg, baseSHA, fake }
}

async function setSchedulerEnabled(project: string, enabled: boolean): Promise<void> {
  const file = path.join(project, ".taskfeed.yaml")
  const config = await readFile(file, "utf8")
  const next = config.replace(/^scheduler:\n  enabled: (?:true|false)$/mu, `scheduler:\n  enabled: ${enabled}`)
  if (next === config) throw new Error(`could not find scheduler.enabled in ${file}`)
  await writeFile(file, next)
}

describe.skipIf(!enabled)("real OpenCode runtime", () => {
  it("runs a native agent in a real worktree with a mock provider and recovers without duplicate execution", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({
      execution: "agent",
      publication: false,
      modelBaseUrl: model.url,
    })
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const first = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.sessionID && job.status === "completed" ? { snapshot, job } : undefined
      }, 90_000, "native execution session").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "native execution")
        throw error
      })
      expect(first.job.status).toBe("completed")
      expect(first.job.publication?.status).toBe("disabled")
      expect(first.job.sessionID).toBeTruthy()
      const auth = { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` }
      const session = (await fetch(`${server.base}/api/session/${first.job.sessionID}`, { headers: auth }).then((response) =>
        response.json(),
      )) as any
      expect(session.data.location.directory).not.toBe(repo.project)
      expect(session.data.outcome).toBe("succeeded")
      const worktree = session.data.location.directory as string
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("created by mock agent")
      expect(await git(worktree, "log", "-1", "--pretty=%s")).toContain("mock implementation")
      expect(model.commands()).toHaveLength(1)
      const callsBeforeRestart = model.calls()
      expect(callsBeforeRestart).toBeGreaterThan(0)
      await server.crash()
      const restarted = await startServer({
        root: repo.root,
        project: repo.project,
        xdg: repo.xdg,
        fakeRoot: repo.fake.fakeRoot,
        port: await freePort(),
      })
      try {
        await restarted.session(repo.project)
        const after = await waitFor(async () => {
          const snapshot = await restarted.rpc("taskfeed", "getSnapshot", {}, repo.project)
          return snapshot.jobs[0]?.jobID === first.job.jobID ? snapshot : undefined
        }, 90_000, "recovered job")
        expect(after.jobs[0]?.sessionID).toBe(first.job.sessionID)
        expect(after.jobs[0]?.attempts).toBe(1)
        expect(model.calls()).toBe(callsBeforeRestart)
      } finally {
        await restarted.close()
      }
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 180_000)

  it("runs a native agent whose stage stalls, blocks it with a diagnostic and resumes on provider progress", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({
      execution: "agent",
      publication: false,
      modelBaseUrl: model.url,
      stallSeconds: 60,
    })
    model.delay(75_000)
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const stalled = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "blocked" && job.blocker?.code === "stage_stalled" ? job : undefined
      }, 120_000, "stalled native stage").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "stalled native stage")
        throw error
      })
      expect(stalled.attempts).toBe(1)
      expect(stalled.capacity?.state).toBe("active")
      expect(stalled.progress?.stalledAt).toBeTruthy()
      expect(stalled.blocker?.message).toContain("Suspected stall")
      expect(stalled.blocker?.message).toContain("Last meaningful progress")
      expect(stalled.blocker?.message).toContain("Liveness is indeterminate")

      const recovered = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "completed" && job.publication?.status === "disabled" ? job : undefined
      }, 180_000, "recovered stalled stage")
      expect(recovered.attempts).toBe(1)
      expect(recovered.blocker?.code).not.toBe("stage_stalled")
      expect(model.commands()).toContain(
        "printf 'created by mock agent\\n' > taskfeed-result.txt && git add taskfeed-result.txt && git commit -m 'mock implementation'",
      )
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 300_000)

  it("creates a fresh remote base worktree while the canonical checkout stays stale", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({
      execution: "agent",
      publication: false,
      modelBaseUrl: model.url,
    })
    const tree = await git(repo.project, "rev-parse", `${repo.baseSHA}^{tree}`)
    const remoteTip = await git(repo.project, "commit-tree", tree, "-p", repo.baseSHA, "-m", "advance remote main")
    await git(repo.project, "push", "-q", "origin", `${remoteTip}:refs/heads/main`)
    await git(repo.project, "update-ref", "refs/remotes/origin/main", repo.baseSHA)
    await writeFile(path.join(repo.project, "README.md"), "dirty canonical checkout\n")
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const first = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.sessionID && job.status === "completed" ? { snapshot, job } : undefined
      }, 90_000, "fresh remote execution session").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "fresh remote execution")
        throw error
      })
      expect(first.job.publication?.status).toBe("disabled")
      const auth = { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` }
      const session = (await fetch(`${server.base}/api/session/${first.job.sessionID}`, { headers: auth }).then((response) =>
        response.json(),
      )) as any
      const worktree = session.data.location.directory as string
      expect(worktree).not.toBe(repo.project)
      expect(await git(worktree, "rev-parse", "HEAD^")).toBe(remoteTip)
      expect(await git(repo.project, "rev-parse", "HEAD")).toBe(repo.baseSHA)
      expect(await readFile(path.join(repo.project, "README.md"), "utf8")).toBe("dirty canonical checkout\n")
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 120_000)

  it("opens the centralized Taskfeed dashboard and drills into a registered project in the real TUI", async () => {
    const repo = await makeRepo({ execution: "agent", publication: false })
    const configPath = path.join(repo.project, ".taskfeed.yaml")
    const config = await readFile(configPath, "utf8")
    await writeFile(configPath, config.replace("  enabled: true\n", "  enabled: false\n"))
    const out = path.join(repo.root, "tui-dashboard.txt")
    try {
      await exec("python3", [
        path.resolve(import.meta.dirname, "tui-driver.py"),
        "--root", repo.root,
        "--project", repo.project,
        "--out", out,
        "--mode", "dashboard",
        "--binary", opencodeBin(),
      ], { timeout: 120_000 })
    } catch (error) {
      const transcript = await readFile(out, "utf8").catch(() => "<no TUI transcript>")
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n\n${transcript.slice(-12_000)}`)
    }
    const rendered = await readFile(out, "utf8")
    expect(rendered).toContain("Allprojects")
    expect(rendered).toContain("owner/repo")
    expect(rendered).toContain("Automation:")
  }, 150_000)

  it("renders and navigates the five-lane Taskfeed board in wide and compact real TUI layouts", async () => {
    const repo = await makeRepo({ execution: "agent", publication: false })
    await setSchedulerEnabled(repo.project, false)
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await readySnapshot(server, repo.project, 60_000)
      const seeded = await server.rpc("taskfeed", "reEnqueue", { issueNumber: 1 }, repo.project)
      expect(seeded.jobs).toHaveLength(1)
      expect(seeded.jobs[0]?.status).toBe("queued")

      for (const { columns, lines } of [{ columns: 160, lines: 50 }, { columns: 96, lines: 50 }, { columns: 160, lines: 20 }]) {
        const out = path.join(repo.root, `tui-kanban-${columns}x${lines}.txt`)
        try {
          await exec("python3", [
            path.resolve(import.meta.dirname, "tui-driver.py"),
            "--root", repo.root,
            "--project", repo.project,
            "--out", out,
            "--mode", "kanban",
            "--columns", String(columns),
            "--lines", String(lines),
            "--binary", opencodeBin(),
            "--server", server.base,
            "--password", server.password,
          ], { timeout: 120_000 })
        } catch (error) {
          const transcript = await readFile(out, "utf8").catch(() => "<no TUI transcript>")
          throw new Error(`${error instanceof Error ? error.message : String(error)}\n\n${transcript.slice(-12_000)}`)
        }
        const rendered = await readFile(out, "utf8")
        for (const lane of ["Queued", "Running", "Review", "Needs attention", "Done"]) {
          expect(rendered).toContain(lane)
        }
        expect(rendered).toContain("#1 Taskfeed fixture")
      }
    } finally {
      await server.close()
      await rm(repo.root, { recursive: true, force: true })
    }
  }, 300_000)

  it("multi-project startup restores enabled repositories after restart without a Taskfeed command", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    model.slow(true)
    const first = await makeRepo({ execution: "agent", publication: false, modelBaseUrl: model.url })
    const second = await makeRepo({ execution: "agent", publication: false, modelBaseUrl: model.url })
    expect(await git(first.project, "rev-parse", "--absolute-git-dir")).not.toBe(await git(second.project, "rev-parse", "--absolute-git-dir"))
    await setSchedulerEnabled(first.project, false)
    await setSchedulerEnabled(second.project, false)

    const options = () => ({
      root: first.root,
      project: first.project,
      xdg: first.xdg,
      fakeRoot: first.fake.fakeRoot,
    })
    let server = await startServer({ ...options(), port: await freePort() })
    try {
      await readySnapshot(server, first.project, 60_000)
      const client = server.client()
      const canonicalFirst = await realpath(first.project)
      const canonicalSecond = await realpath(second.project)
      const defaultLocation = await client.location.get()
      expect(defaultLocation.project.canonical).toBe(canonicalFirst)
      const secondLocation = await client.location.get({ location: { directory: second.project } })
      expect(secondLocation.project.canonical).toBe(canonicalSecond)
      const inactive = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, second.project).catch(() => undefined)
        return snapshot?.plugin?.name === "taskfeed" ? snapshot : undefined
      }, 60_000, "disabled second project registration")
      expect(inactive.scheduler.enabled).toBe(false)
      const projects = await client.project.list({ archived: true })
      expect(projects.some((project) => project.canonical === canonicalFirst)).toBe(true)
      expect(projects.some((project) => project.canonical === canonicalSecond)).toBe(true)
    } finally {
      await server.close()
    }

    // Both repositories are now configured and registered. The restarted
    // server starts only in A; a real remote TUI connection runs the same
    // server.connected restoration used by OpenCode clients and issues no
    // /taskfeed command.
    await setSchedulerEnabled(first.project, true)
    await setSchedulerEnabled(second.project, true)
    server = await startServer({ ...options(), port: await freePort() })
    const driveActivation = async () => {
      const out = path.join(first.root, "tui-activation.txt")
      try {
        await exec("python3", [
          path.resolve(import.meta.dirname, "tui-driver.py"),
          "--root", first.root,
          "--project", first.project,
          "--out", out,
          "--mode", "activate",
          "--binary", opencodeBin(),
          "--server", server.base,
          "--password", server.password,
        ], { timeout: 90_000 })
      } catch (error) {
        const transcript = await readFile(out, "utf8").catch(() => "<no TUI transcript>")
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n\n${transcript.slice(-8_000)}`)
      }
    }
    try {
      await readySnapshot(server, first.project, 60_000)
      const firstRunning = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, first.project)
        const job = snapshot.jobs.find((item: any) => item.task.issueNumber === 1)
        return job && ["starting", "running"].includes(job.status) && job.sessionID ? { snapshot, job } : undefined
      }, 90_000, "project A starting its first execution")
      expect(model.calls()).toBe(1)
      await driveActivation()
      const snapshots = await waitFor(async () => {
        const [a, b] = await Promise.all([
          server.rpc("taskfeed", "getSnapshot", {}, first.project).catch(() => undefined),
          server.rpc("taskfeed", "getSnapshot", {}, second.project).catch(() => undefined),
        ])
        return a?.jobs?.length && b?.jobs?.length ? { a, b } : undefined
      }, 90_000, "both repositories discovering authorized tasks")
      expect(snapshots.a.scheduler.enabled).toBe(true)
      expect(snapshots.b.scheduler.enabled).toBe(true)
      expect(snapshots.a.jobs.some((job: any) => job.task.issueNumber === 1)).toBe(true)
      expect(snapshots.b.jobs.some((job: any) => job.task.issueNumber === 1)).toBe(true)
      expect(await git(first.project, "rev-parse", "--absolute-git-dir")).not.toBe(await git(second.project, "rev-parse", "--absolute-git-dir"))

      const running = [
        ...snapshots.a.jobs.filter((job: any) => ["starting", "running"].includes(job.status)).map((job: any) => ({ project: first.project, snapshot: snapshots.a, job })),
        ...snapshots.b.jobs.filter((job: any) => ["starting", "running"].includes(job.status)).map((job: any) => ({ project: second.project, snapshot: snapshots.b, job })),
      ]
      expect(running).toHaveLength(1)
      expect(snapshots.a.scheduler.globalLimit).toBe(1)
      expect(snapshots.a.scheduler.globalUsed).toBe(1)
      expect(model.calls()).toBe(1)

      const active = running[0]!
      expect(active.project).toBe(first.project)
      const observer = await server.rpc("taskfeed", "getSnapshot", {}, active.job.workspaceDirectory)
      expect(observer.scheduler.leader).toBe(false)
      expect(observer.scheduler.enabled).toBe(true)

      // Disabling A is durable. B remains enabled and receives the shared
      // execution slot after A's active run is explicitly cancelled.
      const firstJob = snapshots.a.jobs.find((job: any) => job.task.issueNumber === 1)
      expect(firstJob).toBeTruthy()
      await server.rpc("taskfeed", "setAutomation", { enabled: false }, first.project)
      model.slow(false)

      await server.rpc("taskfeed", "cancel", { jobID: firstJob.jobID }, first.project)
      const next = await waitFor(async () => {
        const [a, b] = await Promise.all([
          server.rpc("taskfeed", "getSnapshot", {}, first.project),
          server.rpc("taskfeed", "getSnapshot", {}, second.project),
        ])
        const job = b.jobs.find((item: any) => item.task.issueNumber === 1)
        return job?.status === "blocked" && job.sessionID && a.jobs.find((item: any) => item.jobID === firstJob.jobID)?.status === "cancelled"
          ? { a, b, job }
          : undefined
      }, 120_000, "project B completion after cancelling project A")
      expect(next.a.scheduler.enabled).toBe(false)
      expect(next.b.scheduler.enabled).toBe(true)
      expect(next.b.scheduler.globalUsed).toBe(0)
      expect(model.commands()).toHaveLength(2)

      const bJob = next.job
      const target = await server.client().location.get({ location: { directory: bJob.workspaceDirectory } })
      const resolved = await resolveSessionTarget({
        client: server.client(),
        project: { id: target.project.id, canonical: target.project.canonical },
        sessionID: bJob.sessionID,
        workspaceDirectory: bJob.workspaceDirectory,
        signal: new AbortController().signal,
      })
      expect(resolved).toMatchObject({ ok: true, directory: bJob.workspaceDirectory, sessionID: bJob.sessionID })

      const callsBeforeRestart = model.calls()
      const commandsBeforeRestart = model.commands()
      await server.crash()
      await server.close()
      server = await startServer({ ...options(), port: await freePort() })
      await driveActivation()
      const recovered = await waitFor(async () => {
        const [a, b] = await Promise.all([
          server.rpc("taskfeed", "getSnapshot", {}, first.project).catch(() => undefined),
          server.rpc("taskfeed", "getSnapshot", {}, second.project).catch(() => undefined),
        ])
        const job = b?.jobs?.find((item: any) => item.jobID === bJob.jobID)
        return a && job?.status === "blocked" ? { a, b, job } : undefined
      }, 90_000, "completed project job recovery after restart")
      expect(recovered.a.scheduler.enabled).toBe(false)
      expect(recovered.job.sessionID).toBe(bJob.sessionID)
      expect(recovered.job.attempts).toBe(1)
      expect(recovered.b.jobs.filter((item: any) => item.jobID === bJob.jobID)).toHaveLength(1)
      expect(recovered.b.scheduler.globalUsed).toBe(0)
      expect(model.calls()).toBe(callsBeforeRestart)
      expect(model.commands()).toEqual(commandsBeforeRestart)
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 480_000)

  it("runs a project-defined native agent in a real worktree", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({
      execution: "agent",
      publication: false,
      modelBaseUrl: model.url,
      agentName: "taskfeed-native-agent",
      customAgent: true,
    })
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const first = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.sessionID && job.status === "completed" ? { snapshot, job } : undefined
      }, 90_000, "custom native agent execution").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "custom native execution")
        throw error
      })
      expect(first.job.status).toBe("completed")
      expect(first.job.publication?.status).toBe("disabled")
      const auth = { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` }
      const session = (await fetch(`${server.base}/api/session/${first.job.sessionID}`, { headers: auth }).then((response) =>
        response.json(),
      )) as any
      expect(session.data.outcome).toBe("succeeded")
      const worktree = session.data.location.directory as string
      expect(worktree).not.toBe(repo.project)
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("created by mock agent")
      expect(await git(worktree, "log", "-1", "--pretty=%s")).toContain("mock implementation")
      expect(model.commands()).toHaveLength(1)
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 120_000)

  it("publishes a real pull request, reworks the same session and approves the exact new commit", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({ execution: "agent", publication: true, modelBaseUrl: model.url })
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const waiting = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.gate?.pullRequestURL ? { snapshot, job } : undefined
      }, 90_000, "native review gate").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "native review gate")
        throw error
      })
      expect(waiting.job.status).toBe("awaiting_approval")
      expect(waiting.job.gate?.pullRequestURL).toContain("/pull/9")
      expect(await git(repo.project, "ls-remote", "--heads", "origin", waiting.job.branch!)).toContain(waiting.job.commitSHA!)
      const auth = { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` }
      const session = (await fetch(`${server.base}/api/session/${waiting.job.sessionID}`, { headers: auth }).then((response) => response.json())) as any
      const worktree = session.data.location.directory as string
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("created by mock agent")

      await writeApproval(
        repo.fake.fakeRoot,
        `/taskfeed request-changes ${waiting.job.gate!.id} ${waiting.job.gate!.revision}\n\nAdd the rework marker.\n`,
      )
      const reworked = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.gate?.id !== waiting.job.gate?.id && job.gate?.pullRequestURL && job.commitSHA !== waiting.job.commitSHA
          ? { snapshot, job }
          : undefined
      }, 90_000, "reworked review gate").catch(async (error) => {
        console.error("original gate", JSON.stringify(waiting.job.gate))
        console.error("rework snapshot", JSON.stringify(await server.rpc("taskfeed", "getSnapshot", {}, repo.project), null, 2).slice(0, 5000))
        console.error(server.output().split("\n").filter((line) => /taskfeed|flowgraph|warning|error|failed|prepare/i.test(line)).slice(-80).join("\n"))
        throw error
      })
      expect(reworked.job.sessionID).toBe(waiting.job.sessionID)
      expect(reworked.job.commitSHA).not.toBe(waiting.job.commitSHA)
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("reworked by mock agent")
      expect(model.commands()).toHaveLength(2)

      await writeApproval(
        repo.fake.fakeRoot,
        `/taskfeed approve ${reworked.job.gate!.id} ${reworked.job.gate!.revision}\n\nApproved.\n`,
      )
      const completed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "completed" ? snapshot : undefined
      }, 60_000, "native approval completion")
      expect(completed.jobs[0]?.status).toBe("completed")
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 240_000)

  it("upgrades a real released-version timeout-blocked job with a deleted session and unblocks the next issue", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    model.slow(true)
    const repo = await makeRepo({
      execution: "agent",
      publication: true,
      modelBaseUrl: model.url,
      executionTimeoutSeconds: 60,
      extraIssues: [2],
    })
    repo.project = await realpath(repo.project)
    const legacyConfig = path.join(repo.project, ".taskfeed")
    await mkdir(legacyConfig)
    await cp(path.join(repo.project, ".taskfeed.yaml"), path.join(legacyConfig, "config.yaml"))
    const alphaSource = path.join(repo.root, "alpha-source")
    // Start from the released plugin, not the candidate working tree.
    await exec("git", ["-C", taskfeedPlugin, "worktree", "add", "--detach", alphaSource, "v0.1.0-alpha.5"])
    const serverOptions = () => ({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: 0,
    })
    try {
      const installed = path.join(repo.root, "plugins", "taskfeed")
      await replacePluginSource(installed, alphaSource)
      const first = await startServer({ ...serverOptions(), port: await freePort() })
      let original: { jobID: string; sessionID: string; workspaceDirectory: string } | undefined
      try {
        await readySnapshot(first, repo.project, 120_000)
        original = await waitFor(async () => {
          const snapshot = await first.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs[0]
          return job?.status === "running" && job.sessionID
            ? { jobID: job.jobID, sessionID: job.sessionID, workspaceDirectory: job.workspaceDirectory }
            : undefined
        }, 120_000, "released-version native execution").catch(async (error) => {
          console.error("released snapshot", JSON.stringify(await first.rpc("taskfeed", "getSnapshot", {}, repo.project).catch(() => undefined), null, 1).slice(0, 4000))
          console.error(first.output().split("\n").filter((line) => /taskfeed|error|warn|agent|session/i.test(line)).slice(-60).join("\n"))
          throw error
        })
        // Crash while the model request is still open, leaving an idle session
        // whose run never completed.
        await first.crash()
      } finally {
        await first.close()
      }

      const second = await startServer({ ...serverOptions(), port: await freePort() })
      let blocked: any
      try {
        await readySnapshot(second, repo.project, 120_000)
        blocked = await waitFor(async () => {
          const snapshot = await second.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs.find((item: any) => item.jobID === original!.jobID)
          return job?.status === "blocked" && job.capacity?.state === "ambiguous" ? job : undefined
        }, 180_000, "released-version blocked ambiguous job")
        const timedOut = await waitFor(async () => {
          const snapshot = await second.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs.find((item: any) => item.jobID === original!.jobID)
          return job?.blocker?.code === "timeout_cancel_unconfirmed" ? job : undefined
        }, 180_000, "released-version timeout cancellation blocker")
        blocked = timedOut
        // Delete the native session while Taskfeed state is preserved.
        await deleteSession(second, original!.sessionID)
      } finally {
        await second.close()
      }

      // Upgrade in place: the candidate plugin reads the same storage.
      await replacePluginSource(installed, taskfeedPlugin)
      model.reset()
      model.slow(false)
      const third = await startServer({ ...serverOptions(), port: await freePort() })
      try {
        await readySnapshot(third, repo.project, 120_000)
        const queued = await waitFor(async () => {
          const snapshot = await third.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs.find((item: any) => item.task.issueNumber === 2)
          return job?.status === "queued" ? { snapshot, job } : undefined
        }, 120_000, "issue #2 discovery")
        expect(queued.job.queueReason).toContain("capacity")
        expect(queued.job.queueReason).toContain("issue #1")
        const retained = queued.snapshot.jobs.find((item: any) => item.jobID === original!.jobID)
        expect(retained.status).toBe("blocked")
        expect(retained.capacity?.state).toBe("ambiguous")

        const deleted = await third.rpc(
          "taskfeed",
          "deleteJob",
          { jobID: original!.jobID, authorizeAmbiguous: true },
          repo.project,
        )
        expect(deleted.jobs.some((item: any) => item.jobID === original!.jobID)).toBe(false)
        expect(deleted.scheduler.globalUsed).toBe(0)

        const running = await waitFor(async () => {
          const snapshot = await third.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs.find((item: any) => item.task.issueNumber === 2)
          return job?.status === "running" && job.sessionID ? job : undefined
        }, 120_000, "issue #2 dispatch after deletion")
        expect(running.workspaceDirectory).not.toBe(original!.workspaceDirectory)

        const waiting = await waitFor(async () => {
          const snapshot = await third.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs.find((item: any) => item.task.issueNumber === 2)
          return job?.gate?.pullRequestURL ? job : undefined
        }, 150_000, "issue #2 review gate")
        expect(waiting.status).toBe("awaiting_approval")
        expect(await git(repo.project, "log", "-1", "--pretty=%s", waiting.branch!)).toContain("mock implementation")

        await writeApproval(
          repo.fake.fakeRoot,
          `/taskfeed approve ${waiting.gate.id} ${waiting.gate.revision}\n\nApproved.\n`,
        )
        const completed = await waitFor(async () => {
          const snapshot = await third.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs.find((item: any) => item.task.issueNumber === 2)
          return job?.status === "completed" ? snapshot : undefined
        }, 90_000, "issue #2 completion")
        expect(completed.scheduler.globalUsed).toBe(0)
      } finally {
        await third.close()
      }

      // Restart on the same storage: no duplicate execution or stale reservation.
      const fourth = await startServer({ ...serverOptions(), port: await freePort() })
      try {
        await readySnapshot(fourth, repo.project, 120_000)
        const stable = await waitFor(async () => {
          const snapshot = await fourth.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs.find((item: any) => item.task.issueNumber === 2)
          return job?.status === "completed" ? snapshot : undefined
        }, 60_000, "restart state")
        expect(stable.jobs.filter((item: any) => item.task.issueNumber === 2)).toHaveLength(1)
        expect(stable.scheduler.globalUsed).toBe(0)
        expect(model.commands()).toHaveLength(1)
      } finally {
        await fourth.close()
      }
    } finally {
      await modelServer.close()
      await exec("git", ["-C", taskfeedPlugin, "worktree", "remove", "--force", alphaSource]).catch(() => undefined)
    }
  }, 900_000)

  it("Scenario C: the interactive TUI cancels with Escape and deletes a blocked job without leaving the page", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    model.slow(true)
    const repo = await makeRepo({
      execution: "agent",
      publication: false,
      modelBaseUrl: model.url,
      executionTimeoutSeconds: 60,
    })
    const driver = path.resolve(import.meta.dirname, "tui-driver.py")
    const first = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    let original: { jobID: string; sessionID: string } | undefined
    try {
      await readySnapshot(first, repo.project, 120_000)
      original = await waitFor(async () => {
        const snapshot = await first.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "running" && job.sessionID ? { jobID: job.jobID, sessionID: job.sessionID } : undefined
      }, 120_000, "native execution for TUI scenario")
      await first.crash()
    } finally {
      await first.close()
    }

    const second = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await readySnapshot(second, repo.project, 120_000)
      await waitFor(async () => {
        const snapshot = await second.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs.find((item: any) => item.jobID === original!.jobID)
        return job?.status === "blocked" && job.capacity?.state === "ambiguous" && job.cancellation
          ? job
          : undefined
      }, 240_000, "blocked ambiguous job for TUI scenario")
      await deleteSession(second, original!.sessionID)
    } finally {
      await second.close()
    }

    const runTui = async (mode: "escape" | "delete"): Promise<string> => {
      const out = path.join(repo.root, `tui-${mode}.txt`)
      await exec("python3", [
        driver,
        "--root", repo.root,
        "--project", repo.project,
        "--out", out,
        "--mode", mode,
        "--binary", opencodeBin(),
      ], { timeout: 180_000 })
      return await readFile(out, "utf8")
    }

    const escapeRun = await runTui("escape")
    expect(escapeRun).toContain("TASKFEED")
    expect(escapeRun).toContain("#1")

    const afterEscape = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      const snapshot = await readySnapshot(afterEscape, repo.project, 120_000)
      expect(snapshot.jobs.some((item: any) => item.jobID === original!.jobID)).toBe(true)
      expect(snapshot.scheduler.globalUsed).toBe(1)
    } finally {
      await afterEscape.close()
    }

    const deleteRun = await runTui("delete")
    expect(deleteRun).toContain("TASKFEED")
    expect(deleteRun).toContain("Delete #1: succeeded")
    expect(deleteRun).toContain("No Taskfeed jobs yet")

    const afterDelete = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      const snapshot = await readySnapshot(afterDelete, repo.project, 120_000)
      expect(snapshot.jobs.some((item: any) => item.jobID === original!.jobID)).toBe(false)
      expect(snapshot.scheduler.globalUsed).toBe(0)
    } finally {
      await afterDelete.close()
      await modelServer.close()
    }
  }, 900_000)

  it("upgrades v0.5.0 and remotely resumes a native agent in its original dirty worktree", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    model.slow(true)
    const repo = await makeRepo({ execution: "agent", publication: true, modelBaseUrl: model.url })
    const installed = path.join(repo.root, "plugins", "taskfeed")
    const releaseSource = path.join(repo.root, "released")
    await exec("git", ["-C", taskfeedPlugin, "worktree", "add", "--detach", releaseSource, "v0.5.0"])
    const start = async () => startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    let server: ServerHandle | undefined
    try {
      await replacePluginSource(installed, releaseSource)
      server = await start()
      await readySnapshot(server, repo.project, 45_000)
      const original = await waitFor(async () => {
        const snapshot = await server!.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "running" && job.sessionID && model.calls() > 0 ? job : undefined
      }, 60_000, "released Taskfeed native execution")
      const worktree = original.workspaceDirectory as string
      await writeFile(path.join(worktree, "already-committed.txt"), "preserve this commit\n")
      await git(worktree, "add", "already-committed.txt")
      await git(worktree, "commit", "-qm", "preserved work before interruption")
      const originalCommit = await git(worktree, "rev-parse", "HEAD")
      await writeFile(path.join(worktree, "taskfeed-result.txt"), "unfinished changes from the first attempt\n")
      const admin = await server.session(repo.project)
      await server.rpc("taskfeed", "setPaused", { paused: true }, repo.project)
      await server.client().session.interrupt({ sessionID: original.sessionID, resume: false })
      await waitFor(async () => {
        const native = await server!.client().session.get({ sessionID: original.sessionID })
        return native.outcome === "interrupted" ? true : undefined
      }, 20_000, "confirmed OpenCode interruption")
      await server.crash()
      await server.close()

      await replacePluginSource(installed, packedTaskfeed)
      model.reset()
      model.slow(false)
      server = await start()
      await readySnapshot(server, repo.project, 60_000)
      const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
      expect(snapshot.jobs[0]).toMatchObject({ jobID: original.jobID, workspaceDirectory: worktree, branch: original.branch })
      expect(snapshot.scheduler.paused).toBe(true)
      await server.client().session.command({ sessionID: admin.id, name: "taskfeed-resume-job", text: "1" })
      const queued = await waitFor(async () => {
        const state = await server!.rpc("taskfeed", "getSnapshot", {}, repo.project)
        if (state.jobs[0]?.status === "queued") return state
        throw new Error(JSON.stringify({ job: state.jobs[0], controls: state.controls }))
      }, 15_000, "remote resume queued after upgrade")
      expect(queued.jobs[0]).toMatchObject({ jobID: original.jobID, status: "queued", attempts: 1 })
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("unfinished changes")
      expect(await git(worktree, "rev-parse", "HEAD")).toBe(originalCommit)
      await server.client().session.command({ sessionID: admin.id, name: "taskfeed-resume", text: "" })
      const reviewing = await waitFor(async () => {
        const current = await server!.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return current.jobs[0]?.status === "awaiting_approval" ? current.jobs[0] : undefined
      }, 60_000, "review after dirty worktree recovery")
      expect(reviewing).toMatchObject({ jobID: original.jobID, workspaceDirectory: worktree, branch: original.branch, attempts: 2 })
      expect(reviewing.sessionID).not.toBe(original.sessionID)
      await git(worktree, "merge-base", "--is-ancestor", originalCommit, "HEAD")
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("unfinished changes")
      expect(await git(worktree, "status", "--porcelain")).toBe("")

      await server.crash()
      await server.close()
      server = await start()
      await readySnapshot(server, repo.project, 60_000)
      const persisted = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
      expect(persisted.jobs[0]?.gate?.id).toBe(reviewing.gate.id)
      await writeApproval(repo.fake.fakeRoot, `/taskfeed approve ${reviewing.gate.id} ${reviewing.gate.revision}`)
      await waitFor(async () => {
        const current = await server!.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return current.jobs[0]?.status === "completed" ? true : undefined
      }, 45_000, "approval after restart")
    } finally {
      await server?.close()
      await modelServer.close()
      await exec("git", ["-C", taskfeedPlugin, "worktree", "remove", releaseSource]).catch(() => undefined)
    }
  }, 300_000)

  it("discovers and invokes native agent Taskfeed commands through the real session command API", async () => {
    const model = mockModelServer()
    const observed = await model.start(await freePort())
    const repo = await makeRepo({ execution: "agent", publication: false, modelBaseUrl: observed.url })
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      const session = await server.session(repo.project)
      const names = await waitFor(async () => {
        const response = await server.client().command.list({ location: { directory: repo.project } })
        const values = response.data.map((command) => command.name)
        return values.includes("taskfeed-status") ? values : undefined
      }, 30_000, "Taskfeed server commands")
      expect(names).toEqual(expect.arrayContaining([
        "taskfeed-status", "taskfeed-on", "taskfeed-off", "taskfeed-pause", "taskfeed-resume", "taskfeed-refresh",
        "taskfeed-resume-job", "taskfeed-recover", "taskfeed-retry", "taskfeed-cancel", "taskfeed-enqueue",
      ]))
      expect(names).not.toContain("taskfeed")
      async function invoke(name: string, text = "") {
        await server.client().session.command({ sessionID: session.id, name, text })
      }
      await invoke("taskfeed-pause")
      expect((await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).scheduler.paused).toBe(true)
      await invoke("taskfeed-on")
      expect((await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).scheduler.enabled).toBe(true)
      await invoke("taskfeed-enqueue", "1")
      const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
      expect(snapshot.jobs).toEqual([expect.objectContaining({ status: "queued" })])
      await invoke("taskfeed-status", "1")
      await invoke("taskfeed-recover", "1")
      await invoke("taskfeed-retry", "1")
      await invoke("taskfeed-cancel", "1")
      expect((await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).jobs[0]?.status).toBe("cancelled")
      await invoke("taskfeed-off")
      await invoke("taskfeed-resume")
      await invoke("taskfeed-refresh")
      const final = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
      expect(final.scheduler).toMatchObject({ enabled: false, paused: false })
      expect(final.controls).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "recover", status: "refused" }),
        expect.objectContaining({ action: "retry", status: "refused" }),
        expect.objectContaining({ action: "cancel", status: "succeeded" }),
      ]))
      const messages = await waitFor(async () => {
        const response = await server.client().message.list({ sessionID: session.id })
        const inbox = await server.client().session.inbox.list({ sessionID: session.id })
        const text = JSON.stringify({ response, inbox })
        return /cannot be recovered|Taskfeed refused/u.test(text) ? text : undefined
      }, 10_000, "synthetic Taskfeed command response")
      expect(messages).not.toMatch(/"type":"user"/u)
      expect(observed.calls()).toBe(0)
    } finally {
      await server.close()
      await model.close()
    }
  }, 90_000)

  it("exposes a real Flowgraph plan summary as a GitHub content-review artifact", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({ execution: "workflow", publication: false, workflow: true, workflowKind: "plan", modelBaseUrl: model.url })
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const waiting = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "awaiting_approval" && job.gate?.artifact?.type === "content" &&
          job.gate.artifact.commentID && job.gate.commentID ? { snapshot, job } : undefined
      }, 90_000, "Flowgraph plan content review gate")
      expect(waiting.job.gate?.kind).toBe("workflow_human")
      expect(waiting.job.gate?.pullRequestURL).toBeUndefined()
      expect(waiting.job.gate?.reviewType).toBe("content")
      expect(waiting.job.gate?.artifact).toMatchObject({ type: "content", commentID: expect.any(Number) })
      const comments = JSON.parse(await readFile(path.join(repo.fake.fakeRoot, "comments.json"), "utf8")) as Array<{ id: number; body: string }>
      expect(comments.find((comment) => comment.id === waiting.job.gate?.artifact?.commentID)?.body).toContain("Mock workflow node completed")
      const session = await fetch(`${server.base}/api/session/${waiting.job.sessionID}`, {
        headers: { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` },
      }).then((response) => response.json() as Promise<any>)
      expect(session.data.metadata?.plugin).toBe("flowgraph")
      const worktree = session.data.location.directory as string
      expect(worktree).not.toBe(repo.project)
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("created by mock agent")
      expect(model.commands().length).toBeGreaterThan(0)
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 180_000)

  it("runs a user-defined Flowgraph inventory workflow and primary agent without Taskfeed changes", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({
      execution: "workflow",
      publication: false,
      workflow: true,
      workflowKind: "inventory",
      modelBaseUrl: model.url,
      agentName: "inventory-scout",
    })
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const completed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "completed" ? job : undefined
      }, 90_000, "user-defined inventory workflow completion")
      expect(completed.execution).toMatchObject({ type: "workflow", name: "inventory" })
      const session = await fetch(`${server.base}/api/session/${completed.sessionID}`, {
        headers: { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` },
      }).then((response) => response.json() as Promise<any>)
      const worktree = session.data.location.directory as string
      const detail = await server.rpc("flowgraph", "getRun", { runID: completed.runID }, worktree)
      expect(detail.run.workflowID).toBe("inventory")
      const step = await server.rpc("flowgraph", "getRunStep", {
        runID: completed.runID,
        stepID: detail.run.steps[0].stepID,
      }, worktree)
      expect(step.agentID).toBe("inventory-scout")
      expect(worktree).not.toBe(repo.project)
      expect(model.commands().length).toBeGreaterThan(0)
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 180_000)

  it("completes a canonical Flowgraph no-change outcome without a pull request", async () => {
    const modelServer = mockModelServer("no_change")
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: true, workflow: true, workflowKind: "no-change", modelBaseUrl: model.url,
    })
    const server = await startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    try {
      await server.session(repo.project)
      const completed = await waitFor(async () => {
        const { jobs, scheduler } = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = jobs[0]
        if (job?.status === "completed" && scheduler.globalUsed === 0) return job
        if (["blocked", "failed", "awaiting_approval"].includes(job?.status)) return job
      }, 90_000, "canonical no-change completion")
      expect(await git(completed.workspaceDirectory, "rev-parse", "HEAD")).toBe(repo.baseSHA)
      expect({ status: completed.status, blocker: completed.blocker }).toMatchObject({ status: "completed" })
      expect(completed.gate).toBeFalsy()
      expect(completed.publication?.pullRequestURL).toBeUndefined()
      const detail = await server.rpc("flowgraph", "getRun", { runID: completed.runID }, completed.workspaceDirectory)
      const step = await server.rpc("flowgraph", "getRunStep", {
        runID: completed.runID, stepID: detail.run.steps[0].stepID,
      }, completed.workspaceDirectory)
      expect(step.result.outcome).toBe("no_change")
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 180_000)

  it("runs four Flowgraph jobs across a canonical policy change and remote main advance", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: false, workflow: true, workflowKind: "inventory",
      modelBaseUrl: model.url, agentName: "inventory-scout", extraIssues: [2, 3, 4], concurrency: 4,
    })
    model.delay(20_000)
    const server = await startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    try {
      await server.session(repo.project)
      const active = await waitFor(async () => {
        const { jobs, scheduler } = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return scheduler.globalUsed === 4 && jobs.length === 4 && jobs.every((job: any) => job.status === "running" && job.runID)
          ? jobs : undefined
      }, 70_000, "four concurrently admitted Flowgraph jobs")
      await advanceCanonicalPolicy(repo.project)
      model.delay(0)

      const completed = await waitFor(async () => {
        const { jobs, scheduler } = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return scheduler.globalUsed === 0 && jobs.length === 4 && jobs.every((job: any) => job.status === "completed")
          ? jobs : undefined
      }, 100_000, "completion of all four original workflows after main moved")
      for (const job of completed) {
        const previous = active.find((item: any) => item.jobID === job.jobID)
        expect(job).toMatchObject({ runID: previous.runID, workspaceDirectory: previous.workspaceDirectory, attempts: 1 })
        expect(await git(job.workspaceDirectory, "merge-base", "HEAD", "origin/main")).toBe(repo.baseSHA)
      }
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 185_000)

  it("recovers completed Flowgraph jobs #137 and #140 from the 0.7.0 to 0.7.1 upgrade", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: false, workflow: true, workflowKind: "inventory",
      modelBaseUrl: model.url, agentName: "inventory-scout", extraIssues: [137, 140], concurrency: 2,
    })
    await writeFile(path.join(repo.fake.fakeRoot, "labels-1.json"), "[]")
    const installed = path.join(repo.root, "plugins", "taskfeed")
    const start = async () => await startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    const installRelease = async (version: string) => {
      const source = path.join(repo.root, version)
      const archive = path.join(repo.root, `${version}.tar`)
      await mkdir(source)
      await exec("git", ["-C", taskfeedPlugin, "archive", "--format=tar", `--output=${archive}`, version, "src", "package.json"])
      await exec("tar", ["-xf", archive, "-C", source])
      await replacePluginSource(installed, source)
    }
    const snapshot = (server: ServerHandle) => server.rpc("taskfeed", "getSnapshot", {}, repo.project)
    let server: ServerHandle | undefined
    try {
      await installRelease("v0.7.0")
      model.delay(25_000)
      server = await start()
      const original = await waitFor(async () => {
        const { jobs } = await snapshot(server!)
        return jobs.length === 2 && jobs.every((job: any) => job.status === "running" && job.runID) ? jobs : undefined
      }, 65_000, "both 0.7.0 Flowgraph jobs")
      const configs = await Promise.all(original.map(async (job: any) => {
        const file = path.join(job.workspaceDirectory, "opencode.jsonc")
        const config = await readFile(file, "utf8")
        await writeFile(file, config + "\n// Keep the old Taskfeed observer blocked while Flowgraph finishes.\n")
        return { file, config }
      }))
      await waitFor(async () => {
        const { jobs } = await snapshot(server!)
        return jobs.every((job: any) => job.blocker?.code === "trusted_context_changed") || undefined
      }, 40_000, "the older observer blocking on worktree policy")
      await waitFor(async () => {
        const runs = await Promise.all(original.map((job: any) =>
          server!.rpc("flowgraph", "getRun", { runID: job.runID }, repo.project)))
        return runs.every((item) => item.run.status === "completed") ? runs : undefined
      }, 70_000, "Flowgraph completing both original runs")
      const heads = await Promise.all(original.map((job: any) => git(job.workspaceDirectory, "rev-parse", "HEAD")))
      await server.close()
      await Promise.all(configs.map(({ file, config }) => writeFile(file, config)))

      await installRelease("v0.7.1")
      server = await start()
      await waitFor(async () => {
        const { jobs } = await snapshot(server!)
        return jobs.length === 2 && jobs.every((job: any) =>
          job.blocker?.code === "trusted_context_changed" && /[Pp]lugin.*taskfeed/u.test(job.blocker.message)) || undefined
      }, 65_000, "0.7.1 rejecting the original Taskfeed plugin digest")
      await server.close()
      const calls = model.calls()

      await replacePluginSource(installed, packedTaskfeed)
      server = await start()
      const recovered = await waitFor(async () => {
        const { jobs, scheduler } = await snapshot(server!)
        return scheduler.globalUsed === 0 && jobs.length === 2 && jobs.every((job: any) => job.status === "completed")
          ? jobs : undefined
      }, 65_000, "the corrected runtime completing both blocked jobs")
      for (const [index, before] of original.entries()) {
        const after = recovered.find((job: any) => job.jobID === before.jobID)
        expect(after).toMatchObject({ runID: before.runID, workspaceDirectory: before.workspaceDirectory, attempts: 1 })
        expect(await git(after.workspaceDirectory, "rev-parse", "HEAD")).toBe(heads[index])
      }
      expect(model.calls()).toBe(calls)
    } finally {
      await server?.close()
      await modelServer.close()
    }
  }, 270_000)

  it("recovers an interrupted Flowgraph node in the original run", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: false, workflow: true, workflowKind: "inventory",
      modelBaseUrl: model.url, agentName: "inventory-scout",
    })
    model.delay(20_000)
    const server = await startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    try {
      await server.session(repo.project)
      const original = await waitFor(async () => {
        const job = (await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).jobs[0]
        if (job?.status !== "running" || !job.runID || model.calls() < 1) return
        const detail = await server.rpc("flowgraph", "getRun", { runID: job.runID }, job.workspaceDirectory)
        const step = detail.currentSteps[0]
        if (step?.sessionID) return { job, step }
      }, 70_000, "first Flowgraph model turn")
      await server.client().session.interrupt({ sessionID: original.step.sessionID, resume: false })
      model.delay(0)
      const waiting = await waitFor(async () => {
        const job = (await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).jobs[0]
        return job?.status === "blocked" && job.blocker?.code === "node_interrupted" ? job : undefined
      }, 55_000, "Flowgraph checkpoint waiting for retry confirmation")
      const resumed = await server.rpc("taskfeed", "resumeWorkflow", { jobID: waiting.jobID }, repo.project)
      expect(["succeeded", "pending"]).toContain(resumed.outcome)
      const completed = await waitFor(async () => {
        const { jobs, scheduler } = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return jobs[0]?.status === "completed" && scheduler.globalUsed === 0 ? jobs[0] : undefined
      }, 80_000, "interrupted node recovered in Flowgraph")
      expect(completed).toMatchObject({ runID: original.job.runID, workspaceDirectory: original.job.workspaceDirectory, attempts: 1 })
      const detail = await server.rpc("flowgraph", "getRun", { runID: completed.runID }, completed.workspaceDirectory)
      expect(detail.run.steps.at(-1)?.sessionID).not.toBe(original.step.sessionID)
      await waitFor(async () => {
        const parent = await server.client().session.get({ sessionID: completed.sessionID })
        return parent.time.idle !== undefined || parent.time.busy === undefined ? true : undefined
      }, 20_000, "terminal Flowgraph parent session")
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 180_000)

  it("uses authorized canonical workflow updates and installs agents through OpenCode", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: false, workflow: true, workflowKind: "inventory",
      modelBaseUrl: model.url, agentName: "inventory-scout",
    })
    const workflow = ".flowgraph/workflows/inventory.yaml"
    const agent = ".opencode/agents/inventory-scout.md"
    const workflowSource = await readFile(path.join(repo.project, workflow), "utf8")
    const agentSource = await readFile(path.join(repo.project, agent), "utf8")
    await writeFile(path.join(repo.project, workflow), workflowSource + "\n# canonical change before admission\n")
    await writeFile(path.join(repo.project, agent), agentSource + "\nReport the current inventory concisely.\n")
    const server = await startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    try {
      await server.session(repo.project)
      const completed = await waitFor(async () => {
        const job = (await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).jobs[0]
        if (job?.blocker?.code === "launch_failed") throw new Error(job.blocker.message)
        return job?.status === "completed" && job.runID ? job : undefined
      }, 90_000, "Flowgraph canonical policy admission")
      const worktree = completed.workspaceDirectory as string
      expect(completed.attempts).toBe(1)
      expect(model.calls()).toBeGreaterThan(0)
      expect(await readFile(path.join(worktree, agent), "utf8")).toBe(agentSource)
      expect(await readFile(path.join(worktree, workflow), "utf8")).toBe(workflowSource + "\n# canonical change before admission\n")
      const canonical = await server.rpc("flowgraph", "listWorkflows", {}, repo.project)
      const effective = await server.rpc("flowgraph", "listWorkflows", {}, worktree)
      expect(effective.workflows.find((value: { id: string }) => value.id === "inventory")?.hash)
        .toBe(canonical.workflows.find((value: { id: string }) => value.id === "inventory")?.hash)
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 140_000)

  it("recovers a real Flowgraph job whose worktree used a stale relative plugin config", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({ execution: "workflow", publication: true, workflow: true, workflowKind: "implementation", modelBaseUrl: model.url })
    const configPath = path.join(repo.project, "opencode.jsonc")
    const stableConfig = await readFile(configPath, "utf8")
    const config = JSON.parse(stableConfig) as { plugin: string[] }
    await setPlugins(repo.project, [config.plugin[0]!, "./"])
    const workflow = path.join(repo.project, ".flowgraph", "workflows", "taskfeed-implementation.yaml")
    await writeFile(workflow, `version: 1
name: taskfeed-implementation
entry: implement
limits:
  max_steps: 6
nodes:
  implement:
    agent: build
    next: complete
`)
    await git(repo.project, "add", ".")
    await git(repo.project, "commit", "-qm", "stale plugin policy")
    await git(repo.project, "push", "-q", "origin", "main")
    await writeFile(configPath, stableConfig)
    await git(repo.project, "add", "opencode.jsonc")
    await git(repo.project, "commit", "-qm", "pin shared runtime")
    const server = await startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    try {
      await server.session(repo.project)
      const readJob = async () => (await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).jobs[0]
      const failed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        if (!job) throw new Error(snapshot.scheduler.lastError ?? snapshot.warnings.join("\n") ?? "no job")
        return job?.blocker?.code === "launch_failed" ? job : undefined
      }, 45_000, "stale worktree blocked before Flowgraph admission")
      expect(failed.blocker.message).toContain("before location activation")
      expect(failed.capacity).toBeNull()
      expect(failed.runID).toBeNull()
      expect(failed.attempts).toBe(0)
      const diagnostics = await waitFor(async () => {
        const raw = await readFile(path.join(repo.fake.fakeRoot, "comments.json"), "utf8")
        const comments = JSON.parse(raw) as Array<{ body: string }>
        return comments.filter(({ body }) => body.includes("taskfeed:blocker:"))
          .find(({ body }) => body.includes("[launch_failed]"))
      }, 10_000, "blocked issue comment")
      expect(diagnostics.body).toContain("Capacity reservation: none")
      expect(model.calls()).toBe(0)

      const worktree = failed.workspaceDirectory as string
      await writeFile(path.join(worktree, "taskfeed-result.txt"), "preserve this unfinished change\n")
      await git(repo.project, "push", "-q", "origin", "main")
      await git(worktree, "merge", "--ff-only", "origin/main")
      const baseline = await git(worktree, "rev-parse", "HEAD")
      const admin = await server.session(repo.project)
      await server.client().session.command({ sessionID: admin.id, name: "taskfeed-resume-job", text: "1" })
      const review = await waitFor(async () => {
        const job = await readJob()
        return job?.status === "awaiting_approval" ? job : undefined
      }, 70_000, "recovered Flowgraph job reached pull request review")
      expect(review).toMatchObject({
        jobID: failed.jobID, workspaceDirectory: worktree, branch: failed.branch, attempts: 1,
        pullRequestNumber: 9, capacity: null,
      })
      expect(review.runID).toBeTruthy()
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("preserve this unfinished change")
      await git(worktree, "merge-base", "--is-ancestor", baseline, "HEAD")
      expect(await git(repo.project, "ls-remote", "--heads", "origin", review.branch)).toContain(review.commitSHA)
      const { runs } = await server.rpc("flowgraph", "listRuns", { limit: 20 }, worktree)
      expect(runs).toEqual([expect.objectContaining({ runID: review.runID, status: "completed" })])
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 150_000)

  it("runs a real Flowgraph implementation agent and relays an authorized pull-request approval", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({ execution: "workflow", publication: true, workflow: true, workflowKind: "implementation", modelBaseUrl: model.url })
    const start = async () => startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    let server = await start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const waiting = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.gate?.pullRequestURL ? { snapshot, job } : undefined
      }, 90_000, "Flowgraph implementation review gate").catch(async (error) => {
        console.error("flowgraph snapshot", JSON.stringify(await server.rpc("taskfeed", "getSnapshot", {}, repo.project), null, 2).slice(0, 5000))
        console.error(server.output().split("\n").filter((line) => /taskfeed|flowgraph|warning|error|failed|prepare/i.test(line)).slice(-100).join("\n"))
        throw error
      })
      expect(waiting.job.status).toBe("awaiting_approval")
      expect(waiting.job.gate?.pullRequestURL).toContain("/pull/9")
      const session = await fetch(`${server.base}/api/session/${waiting.job.sessionID}`, {
        headers: { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` },
      }).then((response) => response.json() as Promise<any>)
      expect(session.data.metadata?.plugin).toBe("flowgraph")
      const worktree = session.data.location.directory as string
      expect(worktree).not.toBe(repo.project)
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("created by mock agent")
      const observer = await server.rpc("taskfeed", "getSnapshot", {}, worktree)
      expect(observer.scheduler.leader).toBe(false)
      await server.close()
      await advanceCanonicalPolicy(repo.project)
      server = await start()
      await server.session(repo.project)
      await readySnapshot(server, repo.project, 45_000)
      const restored = await waitFor(async () => {
        const run = await server.rpc("flowgraph", "getRun", { runID: waiting.job.runID }, worktree)
        const job = (await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).jobs[0]
        return job?.gate?.commentID && job.gate.status === "open" && job.gate.providerRevision === run.run.revision
          ? job : undefined
      }, 45_000, "current review revision after restart")
      expect(restored).toMatchObject({ runID: waiting.job.runID, commitSHA: waiting.job.commitSHA, workspaceDirectory: worktree })
      await writeApproval(
        repo.fake.fakeRoot,
        `/taskfeed request-changes ${restored.gate.id} ${restored.gate.revision}\n\nAdd the rework marker.\n`,
      )
      const reworked = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.gate?.id !== restored.gate.id && job.gate?.pullRequestURL && job.commitSHA !== waiting.job.commitSHA
          ? { snapshot, job }
          : undefined
      }, 120_000, "Flowgraph reworked review gate").catch(async (error) => {
        console.error("flowgraph rework snapshot", JSON.stringify(await server.rpc("taskfeed", "getSnapshot", {}, repo.project), null, 2).slice(0, 10000))
        console.error(server.output().split("\n").filter((line) => /taskfeed|flowgraph|warning|error|failed|prepare/i.test(line)).slice(-100).join("\n"))
        throw error
      })
      expect(reworked.job.runID).toBe(waiting.job.runID)
      expect(reworked.job.sessionID).toBe(waiting.job.sessionID)
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("reworked by mock agent")
      expect(model.commands().length).toBeGreaterThanOrEqual(2)

      await writeApproval(
        repo.fake.fakeRoot,
        `/taskfeed approve ${reworked.job.gate.id} ${reworked.job.gate.revision}\n\nApproved by external reviewer.\n`,
      )
      const completed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "completed" ? snapshot : undefined
      }, 120_000, "Flowgraph approval completion").catch(async (error) => {
        console.error("flowgraph completion snapshot", JSON.stringify(await server.rpc("taskfeed", "getSnapshot", {}, repo.project), null, 2).slice(0, 5000))
        console.error(server.output().split("\n").filter((line) => /taskfeed|flowgraph|warning|error|failed|prepare/i.test(line)).slice(-100).join("\n"))
        throw error
      })
      expect(completed.jobs[0]?.status).toBe("completed")
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 240_000)
})
