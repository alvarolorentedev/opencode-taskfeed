import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { OpenCode } from "@opencode/client"
import { TaskfeedRpc } from "../../src/rpc.js"
import { projectKeyFor } from "../../src/storage/jobs.js"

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
import json, os, sys
from datetime import datetime, timezone
args = sys.argv[1:]
root = os.environ["FAKE_GH_ROOT"]
base_sha = open(os.path.join(root, "base-sha")).read().strip()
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
    out([{"event":"labeled","actor":{"login":"alice"},"label":{"name":"agent-ready"},"created_at":now},
         {"event":"cross-referenced","source":{"issue":{"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","pull_request":{}}}}])
if ep.startswith("repos/owner/repo/pulls/9"):
    out({"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","draft":True,"head":{"sha":base_sha}})
if ep.startswith("repos/owner/repo/pulls"):
    if method == "POST":
        body = json.loads(sys.stdin.read() or "{}")
        out({"number":9,"html_url":"https://github.com/owner/repo/pull/9","draft":True,"head":{"ref":body.get("head",""),"sha":base_sha},"base":{"ref":body.get("base","main")}})
    out([])
if ep.startswith("repos/owner/repo/issues/1/comments"):
    if method == "POST":
        body = sys.stdin.read()
        open(os.path.join(root, "last-comment"), "w").write(body)
        out({"id":501,"html_url":"https://github.com/owner/repo/issues/1#issuecomment-501"})
    if method == "PATCH": out({"id":501})
    comments = []
    approval = os.path.join(root, "approval.txt")
    if os.path.exists(approval):
        comments.append({"id":601,"user":{"login":"alice"},"body":open(approval).read(),"created_at":now,"updated_at":now})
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

async function writeFakeGh(root: string): Promise<{ bin: string; fakeRoot: string }> {
  const bin = path.join(root, "bin")
  const fakeRoot = path.join(root, "fake")
  await mkdir(bin, { recursive: true })
  await mkdir(fakeRoot, { recursive: true })
  await writeFile(path.join(bin, "gh"), fakeGh)
  await chmod(path.join(bin, "gh"), 0o755)
  return { bin, fakeRoot }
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

async function clearLocks(projectID: string, project: string, runtime: string): Promise<void> {
  const projectKey = projectKeyFor(projectID, project)
  const root = path.join(runtime, "opencode-taskfeed")
  await rm(path.join(root, "scheduler", `${projectKey}.lock`), { recursive: true, force: true }).catch(() => undefined)
  await rm(path.join(root, "state", `${projectKey}.lock`), { recursive: true, force: true }).catch(() => undefined)
}

function mockModelServer() {
  let calls = 0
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
      const id = `chatcmpl-${calls}`
      const created = Math.floor(Date.now() / 1000)
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      const send = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`)
      send({ id, object: "chat.completion.chunk", created, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: "Acknowledged without using a paid provider." }, finish_reason: null }] })
      send({ id, object: "chat.completion.chunk", created, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      response.write("data: [DONE]\n\n")
      response.end()
    })
  })
  return {
    start: async (port: number) => {
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve))
      return { url: `http://127.0.0.1:${port}/v1`, calls: () => calls }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function makeRepo(input: {
  execution: "agent" | "workflow"
  publication: boolean
  workflow?: boolean
  modelBaseUrl?: string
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
      path.join(project, ".flowgraph", "workflows", "taskfeed-gate.yaml"),
      `version: 1
name: taskfeed-gate
entry: signoff
limits:
  max_steps: 3
  timeout_seconds: 300
nodes:
  signoff:
    human: true
    label: Review
    routes:
      approved: complete
      changes_requested: complete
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
  name: ${input.execution === "agent" ? "build" : "taskfeed-gate"}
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
  const plugins = [...(input.workflow ? [flowgraphPlugin] : []), taskfeedPlugin]
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    plugin: plugins,
    experimental: { location_idle_timeout: false },
  }
  if (input.modelBaseUrl) {
    config.model = "mock/mock"
    config.default_agent = "build"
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
      const callsBeforeRestart = model.calls()
      expect(callsBeforeRestart).toBeGreaterThan(0)
      await server.close()
      await clearLocks(first.snapshot.project.id, repo.project, path.join(repo.root, "runtime"))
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

  it("runs a Flowgraph human gate in a real worktree and relays an authorized approval", async () => {
    const repo = await makeRepo({ execution: "workflow", publication: false, workflow: true })
    const port = await freePort()
    const server = await startServer({
      root: repo.root,
      project: repo.project,
      xdg: repo.xdg,
      fakeRoot: repo.fake.fakeRoot,
      port,
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      let waiting
      try {
        waiting = await waitFor(async () => {
          const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs[0]
          return job?.gate?.pullRequestURL ? { snapshot, job } : undefined
        }, 90_000, "Flowgraph approval gate")
      } catch (error) {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project).catch((failure) => failure)
        console.error(JSON.stringify(snapshot, null, 2).slice(0, 4_000))
        console.error(
          server
            .output()
            .split("\n")
            .filter((line) => /taskfeed|flowgraph|warning|error|failed|prepare/i.test(line))
            .slice(-80)
            .join("\n"),
        )
        throw error
      }
      expect(waiting.job.status).toBe("awaiting_approval")
      expect(waiting.job.gate?.pullRequestURL).toContain("/pull/9")
      const session = await fetch(`${server.base}/api/session/${waiting.job.sessionID}`, {
        headers: { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}` },
      }).then((response) => response.json() as Promise<any>)
      expect(session.data.location.directory).not.toBe(repo.project)
      expect(session.data.metadata?.plugin).toBe("flowgraph")
      const worktree = session.data.location.directory as string
      const observer = await server.rpc("taskfeed", "getSnapshot", {}, worktree)
      expect(observer.scheduler.leader).toBe(false)
      await writeFile(
        path.join(repo.fake.fakeRoot, "approval.txt"),
        `/taskfeed approve ${waiting.job.gate.id} ${waiting.job.gate.revision}\n\nApproved by external reviewer.\n`,
      )
      const completed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "completed" ? snapshot : undefined
      }, 60_000, "Flowgraph approval completion")
      expect(completed.jobs[0]?.status).toBe("completed")
      const comment = await waitFor(async () => {
        const value = await readFile(path.join(repo.fake.fakeRoot, "last-comment"), "utf8").catch(() => undefined)
        return value?.includes("Taskfeed completed") ? value : undefined
      }, 15_000, "result comment")
      expect(comment).toContain("Taskfeed completed")
    } finally {
      await server.close()
    }
  }, 180_000)
})
