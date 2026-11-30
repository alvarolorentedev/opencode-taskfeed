import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { chmod, cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { OpenCode } from "@opencode/client"
import { TaskfeedRpc } from "../../src/rpc.js"

const exec = promisify(execFile)
const enabled = process.env.RUN_REAL_OPENCODE === "1"
const taskfeedPlugin = path.resolve(import.meta.dirname, "../..")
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
      const value = await fn()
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
  return process.env.OPENCODE_BIN ?? "/home/linuxbrew/.linuxbrew/bin/opencode"
}

const fakeGh = `#!/usr/bin/env python3
import json, os, sys, subprocess
from datetime import datetime, timezone
args = sys.argv[1:]
root = os.environ["FAKE_GH_ROOT"]
base_sha = open(os.path.join(root, "base-sha")).read().strip()
project = os.environ.get("FAKE_PROJECT", "")
def worktree_head():
    if project:
        try:
            listing = subprocess.check_output(["git", "-C", project, "worktree", "list", "--porcelain"], text=True)
            for line in listing.splitlines():
                if line.startswith("worktree "):
                    candidate = line[len("worktree "):]
                    if candidate != project:
                        sha = subprocess.check_output(["git", "-C", candidate, "rev-parse", "HEAD"], text=True).strip()
                        ref = subprocess.check_output(["git", "-C", candidate, "branch", "--show-current"], text=True).strip()
                        return sha, ref
        except Exception:
            pass
    return base_sha, "taskfeed/issue-1"
def head_sha():
    return worktree_head()[0]
now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
def out(v):
    print(json.dumps(v) if not isinstance(v, str) else v); sys.exit(0)
if args[:1] == ["auth"]:
    print("Logged in", file=sys.stderr); sys.exit(0)
if args[:1] == ["label"]:
    if "list" in args: out([{"name":"agent-ready"},{"name":"agent-running"},{"name":"agent-review"},{"name":"agent-blocked"},{"name":"agent-completed"}])
    out("")
if args[:1] == ["issue"] and args[1:2] == ["edit"]: out("")
if args[:1] == ["repo"]: out({"nameWithOwner":"owner/repo","defaultBranchRef":{"name":"main"}})
if args[:1] != ["api"]: print("unhandled "+repr(args), file=sys.stderr); sys.exit(1)
ep = next((a for a in args if a.startswith("repos/")), "")
method = args[args.index("--method")+1] if "--method" in args else "GET"
if ep == "repos/owner/repo":
    out({"full_name":"owner/repo","default_branch":"main","permissions":{"push":True,"admin":True}})
if ep.startswith("repos/owner/repo/issues?"):
    out([{"number":1,"title":"Taskfeed fixture","html_url":"https://github.com/owner/repo/issues/1","updated_at":now,"labels":[{"name":"agent-ready"}]}])
if ep.startswith("repos/owner/repo/issues/1/timeline"):
    events = [{"event":"labeled","actor":{"login":"alice"},"label":{"name":"agent-ready"},"created_at":now}]
    if not os.path.exists(os.path.join(root, "no-link")):
        events.append({"event":"cross-referenced","source":{"issue":{"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","pull_request":{}}}})
    out(events)
if ep.startswith("repos/owner/repo/pulls/9"):
    sha, ref = worktree_head()
    store = os.path.join(root, "pulls.json")
    if os.path.exists(store):
        pull = json.load(open(store))[0]
        pull["head"]["sha"] = sha
        out(pull)
    out({"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","draft":True,"head":{"ref":ref,"sha":sha},"base":{"ref":"main"}})
if ep.startswith("repos/owner/repo/pulls"):
    store = os.path.join(root, "pulls.json")
    pulls = json.load(open(store)) if os.path.exists(store) else []
    if method == "POST":
        body = json.loads(sys.stdin.read() or "{}")
        pull = {"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","draft":True,"head":{"ref":body.get("head",""),"sha":head_sha()},"base":{"ref":body.get("base","main")}}
        pulls = [pull]
        json.dump(pulls, open(store, "w"))
        out(pull)
    out(pulls)
if ep.startswith("repos/owner/repo/issues/comments/"):
    cid = ep.rsplit("/", 1)[-1]
    stored = os.path.join(root, "approval.json")
    if os.path.exists(stored):
        comment = json.load(open(stored))
        if str(comment["id"]) == cid:
            out(comment)
    out({})
if ep.startswith("repos/owner/repo/issues/1/comments"):
    if method == "POST":
        body = sys.stdin.read()
        open(os.path.join(root, "last-comment"), "w").write(body)
        out({"id":501,"html_url":"https://github.com/owner/repo/issues/1#issuecomment-501"})
    if method == "PATCH": out({"id":501})
    comments = []
    approval = os.path.join(root, "approval.txt")
    stored = os.path.join(root, "approval.json")
    if os.path.exists(approval):
        if os.path.exists(stored):
            comment = json.load(open(stored))
        else:
            comment = {"id":601,"user":{"login":"alice"},"body":open(approval).read(),"created_at":now,"updated_at":now}
            json.dump(comment, open(stored, "w"))
        comments.append(comment)
    out(comments)
if ep.startswith("repos/owner/repo/issues/1"):
    out({"number":1,"title":"Taskfeed fixture","html_url":"https://github.com/owner/repo/issues/1","body":"Implement this in an isolated worktree.","updated_at":now,"labels":[{"name":"agent-ready"}]})
print("unhandled "+ep, file=sys.stderr); sys.exit(1)
`

interface ServerHandle {
  readonly base: string
  readonly password: string
  readonly child: ChildProcess
  output(): string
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
    async rpc(id, method, body = {}, location) {
      if (id !== "taskfeed") throw new Error("only Taskfeed RPC is used by this harness")
      const client = OpenCode.make({ baseUrl: base, headers }).rpc(TaskfeedRpc) as any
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

async function copyPlugin(root: string, source: string, name: string): Promise<string> {
  const destination = path.join(root, "plugins", name)
  await mkdir(destination, { recursive: true })
  await cp(path.join(source, "src"), path.join(destination, "src"), { recursive: true })
  await cp(path.join(source, "package.json"), path.join(destination, "package.json"))
  await symlink(path.join(source, "node_modules"), path.join(destination, "node_modules"), "dir")
  return destination
}

async function writeFakeGh(root: string): Promise<{ bin: string; fakeRoot: string }> {
  const bin = path.join(root, "bin")
  const fakeRoot = path.join(root, "fake")
  await mkdir(bin, { recursive: true })
  await mkdir(fakeRoot, { recursive: true })
  await writeFile(path.join(bin, "gh"), fakeGh)
  await chmod(path.join(bin, "gh"), 0o755)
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

function mockModelServer() {
  let calls = 0
  let toolCalls = 0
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
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      calls++
      const payload = JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }
      const messages = payload.messages ?? []
      let lastUser = -1
      for (let index = 0; index < messages.length; index++) if (messages[index]?.role === "user") lastUser = index
      const hasToolResult = messages.slice(lastUser + 1).some((message) => message.role === "tool")
      const rework = commands.length > 0 || /changes requested|requested changes|changes_requested/iu.test(JSON.stringify(messages))
      const flowgraph = JSON.stringify(messages).includes("Workflow node:")
      const id = `chatcmpl-${calls}`
      const created = Math.floor(Date.now() / 1000)
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      const send = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`)
      if (!hasToolResult) {
        toolCalls++
        const command = rework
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
              tool_calls: [{ index: 0, id: `call_${toolCalls}`, type: "function", function: { name: "flowgraph_report", arguments: JSON.stringify({ outcome: "done", summary: "Mock workflow node completed in the Taskfeed worktree.", feedback: "", evidence: [] }) } }],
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
      return { url: `http://127.0.0.1:${port}/v1`, calls: () => calls, commands: () => [...commands] }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function makeRepo(input: {
  execution: "agent" | "workflow"
  publication: boolean
  workflow?: boolean
  workflowKind?: "plan" | "implementation"
  modelBaseUrl?: string
  agentName?: string
  customAgent?: boolean
}): Promise<{ root: string; project: string; xdg: string; baseSHA: string; fake: { bin: string; fakeRoot: string } }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-real-"))
  roots.push(root)
  const project = path.join(root, "project")
  const xdg = path.join(root, "xdg")
  await mkdir(path.join(project, ".taskfeed"), { recursive: true })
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
  if (input.workflow) {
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
    path.join(project, ".taskfeed", "config.yaml"),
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
        : "taskfeed-implementation"
  }
scheduler:
  enabled: true
  poll_interval_seconds: 5
  concurrency: 1
approvals:
  authorized_users: [alice]
  enqueue_users: [alice]
publication:
  enabled: ${input.publication}
`,
  )
  const taskfeedCopy = await copyPlugin(root, taskfeedPlugin, "taskfeed")
  const flowgraphCopy = input.workflow ? await copyPlugin(root, flowgraphPlugin, "flowgraph") : undefined
  const plugins = [...(flowgraphCopy ? [flowgraphCopy] : []), taskfeedCopy]
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    plugin: plugins,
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
  if (input.publication) {
    const remote = path.join(root, "remote.git")
    await mkdir(remote)
    await git(remote, "init", "--bare", "-q")
    await git(project, "remote", "add", "origin", remote)
    await git(project, "push", "-q", "-u", "origin", "main")
    await git(project, "remote", "set-head", "origin", "main")
  }
  const fake = await writeFakeGh(root)
  await writeFile(path.join(fake.fakeRoot, "base-sha"), baseSHA)
  return { root, project, xdg, baseSHA, fake }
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
        return job?.sessionID && job.status === "blocked" ? { snapshot, job } : undefined
      }, 90_000, "native execution session")
      expect(first.job.status).toBe("blocked")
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
        return job?.sessionID && job.status === "blocked" ? { snapshot, job } : undefined
      }, 90_000, "custom native agent execution")
      expect(first.job.status).toBe("blocked")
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

  it("publishes a real draft PR, reworks the same session and approves the exact new commit", async () => {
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
      }, 90_000, "native review gate")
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

  it("registers a distinct server status command instead of shadowing the TUI command", async () => {
    const repo = await makeRepo({ execution: "agent", publication: false })
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 4_000))
      await server.session(repo.project)
      const names = await waitFor(async () => {
        const auth = { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` }
        const response = await fetch(
          `${server.base}/api/command?${new URLSearchParams({ "location[directory]": repo.project }).toString()}`,
          { headers: auth },
        )
        const body = (await response.json()) as { data?: Array<{ name: string }> }
        const values = body.data?.map((command) => command.name) ?? []
        return values.includes("taskfeed-status") ? values : undefined
      }, 30_000, "Taskfeed server command")
      expect(names).toContain("taskfeed-status")
      expect(names).not.toContain("taskfeed")
    } finally {
      await server.close()
    }
  }, 60_000)

  it("executes a real Flowgraph planning agent and fails closed at the missing content-artifact contract", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({ execution: "workflow", publication: false, workflow: true, workflowKind: "plan", modelBaseUrl: model.url })
    await writeFile(path.join(repo.fake.fakeRoot, "no-link"), "")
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
      const blocked = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "blocked" && job.blocker?.code === "remote_artifact_missing" ? { snapshot, job } : undefined
      }, 90_000, "Flowgraph plan review blocker")
      expect(blocked.job.gate?.kind).toBe("workflow_human")
      expect(blocked.job.gate?.pullRequestURL).toBeUndefined()
      const session = await fetch(`${server.base}/api/session/${blocked.job.sessionID}`, {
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

  it("runs a real Flowgraph implementation agent and relays an authorized draft-PR approval", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const repo = await makeRepo({ execution: "workflow", publication: false, workflow: true, workflowKind: "implementation", modelBaseUrl: model.url })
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
      await writeApproval(
        repo.fake.fakeRoot,
        `/taskfeed request-changes ${waiting.job.gate.id} ${waiting.job.gate.revision}\n\nAdd the rework marker.\n`,
      )
      const reworked = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.gate?.id !== waiting.job.gate?.id && job.gate?.pullRequestURL && job.commitSHA !== waiting.job.commitSHA
          ? { snapshot, job }
          : undefined
      }, 120_000, "Flowgraph reworked review gate").catch(async (error) => {
        console.error("flowgraph rework snapshot", JSON.stringify(await server.rpc("taskfeed", "getSnapshot", {}, repo.project), null, 2).slice(0, 5000))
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
