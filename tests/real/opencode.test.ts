import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { chmod, cp, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { spawn, type ChildProcess } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { OpenCode } from "@opencode/client"
import type { OpenCodeClient } from "@opencode/client/promise"
import { TaskfeedRpc } from "../../src/rpc.js"
import { FlowgraphRpc } from "../../src/executors/flowgraph/rpc.js"
import { resolveSessionTarget } from "../../src/client/session-target.js"
import { resolveCurrentProject } from "../../src/client/projects.js"
import { TaskfeedDashboardController, type DashboardState } from "../../src/client/dashboard.js"
import { filterAggregateJobs, projectFilterValue } from "../../src/ui/view-model.js"
import { approvalCommand, changesCommand } from "../../src/core/approval.js"
import {
  ProjectBoardController,
  projectBoardMutable,
  type ProjectBoardState,
} from "../../src/client/project-board.js"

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
from urllib.parse import parse_qs, urlsplit
args = sys.argv[1:]
project = os.path.realpath(os.getcwd())
project_fixture = os.path.join(os.path.dirname(project), "fake")
if os.path.isfile(os.path.join(project_fixture, "base-sha")):
    root = project_fixture
else:
    root = os.environ["FAKE_GH_ROOT"]
    project = os.path.realpath(os.environ.get("FAKE_PROJECT", ""))
base_sha = open(os.path.join(root, "base-sha")).read().strip()
def head_sha(branch):
    return subprocess.check_output(["git", "--git-dir", os.path.join(os.path.dirname(project), "remote.git"), "rev-parse", "--verify", "refs/heads/" + branch], text=True).strip()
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
    return json.load(open(stored)) if os.path.exists(stored) else (["agent-ready"] if number in issue_numbers() else [])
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
method = (args[args.index("--method")+1] if "--method" in args else "GET").upper()
if "user" in args: out({"login":"taskfeed"})
if ep.startswith("repos/owner/repo/labels"):
    if method == "POST":
        body = json.loads(sys.stdin.read() or "{}")
        out({"name": body.get("name"), "color": body.get("color")})
    out([{"name": "agent-ready"}, {"name": "agent-running"}, {"name": "agent-review"}, {"name": "agent-blocked"}, {"name": "agent-completed"}])
if ep == "repos/owner/repo":
    out({"full_name":"owner/repo","default_branch":"main","permissions":{"push":True,"admin":True}})
m = re.match(r"repos/owner/repo/issues/(\\d+)/labels$", ep)
if m and method == "POST":
    number = int(m.group(1))
    body = json.loads(sys.stdin.read() or "{}")
    current = set(labels(number))
    for name in body.get("labels", []):
        current.add(name)
    json.dump(sorted(current), open(label_file(number), "w"))
    out([{"name": name} for name in sorted(current)])
m = re.match(r"repos/owner/repo/issues/(\\d+)/labels/(.+)$", ep)
if m and method == "DELETE":
    number = int(m.group(1))
    current = set(labels(number))
    current.discard(re.sub(r"%([0-9A-Fa-f]{2})", lambda x: chr(int(x.group(1), 16)), m.group(2)))
    json.dump(sorted(current), open(label_file(number), "w"))
    out("")
if ep.startswith("repos/owner/repo/issues?"):
    trigger = parse_qs(urlsplit(ep).query).get("labels", ["agent-ready"])[0].split(",")
    out([issue_summary(number) for number in issue_numbers() if set(trigger).issubset(labels(number))])
m = re.match(r"repos/owner/repo/issues/(\\d+)/timeline", ep)
if m:
    number = int(m.group(1))
    events = [{"id":10*number+index,"event":"labeled","actor":{"login":"alice"},"label":{"name":name},"created_at":stable_time}
              for index, name in enumerate(["agent-ready", "agent-ready-second"]) if name in labels(number)]
    events.append({"event":"cross-referenced","source":{"issue":{"number":9,"html_url":"https://github.com/owner/repo/pull/9","state":"open","pull_request":{}}}})
    out(events)
if "graphql" in args:
    store = os.path.join(root, "pulls.json")
    pulls = json.load(open(store))
    pull = pulls[0]
    pull["draft"] = False
    json.dump(pulls, open(store, "w"))
    out({"data":{"markPullRequestReadyForReview":{"pullRequest":{"id":pull["node_id"],"isDraft":False,"headRefOid":head_sha(pull["head"]["ref"])}}}})
if ep.startswith("repos/owner/repo/pulls/9"):
    store = os.path.join(root, "pulls.json")
    if os.path.exists(store):
        pulls = json.load(open(store))
        pull = pulls[0]
        if method == "PATCH":
            body = json.loads(sys.stdin.read() or "{}")
            pull.update(body)
            json.dump(pulls, open(store, "w"))
        pull["head"]["sha"] = head_sha(pull["head"]["ref"]) or pull["head"]["sha"]
        pull["labels"] = [{"name": name} for name in labels(pull["number"])]
        out(pull)
    print("not found", file=sys.stderr); sys.exit(1)
if ep.startswith("repos/owner/repo/pulls"):
    store = os.path.join(root, "pulls.json")
    pulls = json.load(open(store)) if os.path.exists(store) else []
    if method == "POST":
        body = json.loads(sys.stdin.read() or "{}")
        branch = body.get("head","")
        pull = {"number":9,"node_id":"PR_test","user":{"login":"taskfeed"},"html_url":"https://github.com/owner/repo/pull/9","state":"open","draft":bool(body.get("draft")),"merged":False,"merged_at":None,"merge_commit_sha":None,"mergeable_state":"clean","head":{"ref":branch,"sha":head_sha(branch),"repo":{"full_name":"owner/repo"}},"base":{"ref":body.get("base","main"),"sha":base_sha,"repo":{"full_name":"owner/repo"}}}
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
        json.dump({"id":sequence,"user":{"login":"alice"},"body":open(approval).read(),"created_at":now,"updated_at":now,"issue_url":"https://api.github.com/repos/owner/repo/issues/9"}, open(stored, "w"))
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
    if number == 9 and os.path.exists(approval):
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
m = re.match(r"repos/owner/repo/issues/(\\d+)/labels(?:/.*)?$", ep)
if m:
    number = int(m.group(1))
    if method == "POST":
        body = json.loads(sys.stdin.read() or "{}")
        current = set(labels(number))
        for name in body.get("labels", []): current.add(name)
        json.dump(sorted(current), open(label_file(number), "w"))
        out([{"name": name} for name in sorted(current)])
    if method == "DELETE":
        name = re.sub(r"%([0-9A-Fa-f]{2})", lambda x: chr(int(x.group(1), 16)), ep.rsplit("/", 1)[-1])
        current = set(labels(number)); current.discard(name)
        json.dump(sorted(current), open(label_file(number), "w"))
        out("")
print("unhandled "+ep, file=sys.stderr); sys.exit(1)
`


async function startFakeGitHubApi(input: { root: string; fakeRoot: string; project: string }): Promise<{ url: string; close(): Promise<void> }> {
  const binary = path.join(input.root, "bin", "gh")
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8")
      const endpoint = (request.url ?? "/").replace(/^\//, "")
      const args = ["api", "--method", request.method ?? "GET", endpoint]
      if (body) args.push("--input", "-")
      const child = spawn(binary, args, {
        cwd: input.project,
        env: { ...process.env, FAKE_GH_ROOT: input.fakeRoot, FAKE_PROJECT: input.project },
        stdio: ["pipe", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk) => { stdout += chunk })
      child.stderr.on("data", (chunk) => { stderr += chunk })
      child.on("close", (code) => {
        if (code === 0) {
          if (stdout.trim()) {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(stdout)
          } else {
            response.writeHead(204)
            response.end()
          }
          return
        }
        response.writeHead(/not found|404/iu.test(stderr) ? 404 : 502, { "content-type": "application/json" })
        response.end(JSON.stringify({ message: stderr || "GitHub request failed" }))
      })
      if (body) child.stdin.end(body)
      else child.stdin.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("fake GitHub API failed to bind")
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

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
  liveGitHubToken?: string
}): Promise<ServerHandle> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) => value !== undefined && !/^(VITEST|VITE_|NODE_ENV|NODE_OPTIONS)/u.test(key),
    ),
  )
  const githubApi = input.liveGitHubToken ? undefined :
    await startFakeGitHubApi({ root: input.root, fakeRoot: input.fakeRoot, project: input.project })
  const child = spawn(opencodeBin(), ["serve", "--hostname", "127.0.0.1", "--port", String(input.port), "--print-logs"], {
    cwd: input.project,
    env: {
      ...inherited,
      NODE_ENV: "production",
      PATH: input.liveGitHubToken ? process.env.PATH : `${path.join(input.root, "bin")}:${process.env.PATH ?? ""}`,
      XDG_CONFIG_HOME: path.join(input.xdg, "config"),
      XDG_DATA_HOME: path.join(input.xdg, "data"),
      XDG_STATE_HOME: path.join(input.xdg, "state"),
      XDG_CACHE_HOME: path.join(input.xdg, "cache"),
      XDG_RUNTIME_DIR: path.join(input.root, "runtime"),
      OPENCODE_SERVER_PASSWORD: "",
      FAKE_GH_ROOT: input.fakeRoot,
      FAKE_PROJECT: input.project,
      GITHUB_API_URL: githubApi?.url ?? "https://api.github.com",
      GITHUB_TOKEN: input.liveGitHubToken ?? "test",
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
      await githubApi?.close().catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 500))
    },
    async close() {
      child.kill("SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      child.kill("SIGKILL")
      await githubApi?.close().catch(() => undefined)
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

async function markPullMerged(fakeRoot: string, number = 9): Promise<void> {
  const file = path.join(fakeRoot, "pulls.json")
  const pulls = JSON.parse(await readFile(file, "utf8")) as Array<{ number: number; state: string; head: { ref: string; sha: string } }>
  const pull = pulls.find((item) => item.number === number)
  if (!pull) throw new Error(`fake pull ${number} not found`)
  const head = await git(path.dirname(fakeRoot), "--git-dir", "remote.git", "rev-parse", `refs/heads/${pull.head.ref}`)
  pull.head.sha = head
  pull.state = "closed"
  Object.assign(pull, { merged: true, merge_commit_sha: head, merged_at: new Date().toISOString() })
  await writeFile(file, JSON.stringify(pulls))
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
  let firstTurn: Promise<void> | undefined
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
      if (calls === 1 && firstTurn) {
        await firstTurn
        if (response.destroyed) return
      }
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
        holdFirstTurn: () => {
          let release!: () => void
          firstTurn = new Promise((resolve) => { release = resolve })
          return release
        },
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
  extraIssues?: readonly number[]
  concurrency?: number
  name?: string
}): Promise<{ root: string; project: string; xdg: string; baseSHA: string; fake: { bin: string; fakeRoot: string } }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskfeed-real-"))
  roots.push(root)
  const project = path.join(root, input.name ?? "project")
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
  implement: { agent: build, next: complete }
`,
    )
  }
  await writeFile(
    path.join(project, ".taskfeed.yaml"),
    `version: 3
source:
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
workspace:
  base_branch: main
approvals:
  mode: human
  authorized_users: [alice]
  enqueue_users: [alice]
delivery:
  mode: manual
publication:
  enabled: ${input.publication}
${
  input.executionTimeoutSeconds === undefined
    ? ""
    : `limits:
  execution_timeout_seconds: ${input.executionTimeoutSeconds}`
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
      const remoteClient = server.client()
      const canonicalProject = await resolveCurrentProject({
        client: remoteClient,
        directory: repo.project,
        signal: new AbortController().signal,
      })
      const worktreeProject = await resolveCurrentProject({
        client: remoteClient,
        directory: worktree,
        signal: new AbortController().signal,
      })
      expect(canonicalProject.project.canonical).toBe(await realpath(repo.project))
      expect(worktreeProject.project).toEqual(canonicalProject.project)
      expect(worktreeProject.snapshot.jobs.some((job) => job.jobID === first.job.jobID)).toBe(true)

      const boardScope = async (directory: string): Promise<{
        state: ProjectBoardState
        scope: ReturnType<ProjectBoardController["scope"]>
        actionable: boolean
      }> => {
        const states: ProjectBoardState[] = []
        const board = new ProjectBoardController({
          server: () => ({ connected: true, client: remoteClient }),
          anchorDirectory: () => directory,
          autoResolve: true,
          showAll: () => false,
          onState: (state) => states.push(state),
          onSnapshot: () => {},
        })
        await board.load(undefined)
        const state = states.at(-1)!
        const scope = board.scope()
        const actionable = scope?.actionable() ?? false
        board.dispose()
        return { state, scope, actionable }
      }
      for (const directory of [repo.project, worktree]) {
        const { state, scope, actionable } = await boardScope(directory)
        expect(state.project).toEqual(canonicalProject.project)
        expect(state.snapshot?.jobs.some((job) => job.jobID === first.job.jobID)).toBe(true)
        expect(projectBoardMutable(state, { connected: true, client: remoteClient })).toBe(true)
        expect(scope?.project).toEqual(canonicalProject.project)
        expect(actionable).toBe(true)
      }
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
    // Both checkouts share a fake GitHub endpoint. Give them independent
    // admission labels so A consuming its label cannot hide the task from B.
    const secondConfig = path.join(second.project, ".taskfeed.yaml")
    await writeFile(secondConfig, (await readFile(secondConfig, "utf8")).replace("[agent-ready]", "[agent-ready-second]"))
    await writeFile(path.join(first.fake.fakeRoot, "labels-1.json"), JSON.stringify(["agent-ready", "agent-ready-second"]))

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
        return job?.status === "completed" && job.sessionID && a.jobs.find((item: any) => item.jobID === firstJob.jobID)?.status === "cancelled"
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
        return a && job?.status === "completed" ? { a, b, job } : undefined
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

  it("aggregates ongoing jobs across three real projects with overlapping issue numbers and partial data", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    model.slow(true)
    const repos = [
      await makeRepo({ execution: "agent", publication: false, modelBaseUrl: model.url, name: "alpha" }),
      await makeRepo({ execution: "agent", publication: false, modelBaseUrl: model.url, name: "beta" }),
      await makeRepo({ execution: "agent", publication: false, modelBaseUrl: model.url, name: "gamma" }),
    ]
    for (const repo of repos) await setSchedulerEnabled(repo.project, false)
    const first = repos[0]!
    const second = repos[1]!
    const third = repos[2]!
    const server = await startServer({
      root: first.root,
      project: first.project,
      xdg: first.xdg,
      fakeRoot: first.fake.fakeRoot,
      port: await freePort(),
    })
    const states: DashboardState[] = []
    const controller = new TaskfeedDashboardController({
      client: server.client() as unknown as OpenCodeClient,
      anchorDirectory: () => first.project,
      onState: (state) => states.push(state),
    })
    controller.start()
    try {
      await readySnapshot(server, first.project, 60_000)
      const client = server.client()
      for (const repo of repos.slice(1)) await client.location.get({ location: { directory: repo.project } })
      const canonical = await Promise.all(repos.map(async (repo) => await realpath(repo.project)))
      await waitFor(async () => {
        const values = await Promise.all(
          repos.map((repo) => server.rpc("taskfeed", "getSnapshot", {}, repo.project).catch(() => undefined)),
        )
        return values.every((value) => value?.config?.status === "valid") ? values : undefined
      }, 90_000, "three registered Taskfeed projects")
      for (const repo of repos) {
        const snapshot = await server.rpc("taskfeed", "reEnqueue", { issueNumber: 1 }, repo.project)
        expect(snapshot.jobs).toHaveLength(1)
        expect(snapshot.jobs[0].status).toBe("queued")
      }
      await server.rpc("taskfeed", "setAutomation", { enabled: true }, first.project)
      const firstJob = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, first.project)
        const job = snapshot.jobs.find((item: any) => item.task.issueNumber === 1)
        return job && ["starting", "running"].includes(job.status) ? job : undefined
      }, 90_000, "project A running")

      await controller.refresh()
      let modelView = states.at(-1)!.model
      expect(modelView.scope).toBe("all")
      expect(modelView.projects).toHaveLength(3)
      expect(modelView.jobs).toHaveLength(3)
      expect(modelView.jobs.map((item) => item.job.task.issueNumber)).toEqual([1, 1, 1])
      expect(new Set(modelView.jobs.map((item) => item.key)).size).toBe(3)
      expect(modelView.capacity).toEqual({ limit: 1, used: 1, ambiguous: 0 })
      expect(modelView.running).toBe(1)
      expect(modelView.queued).toBe(2)
      expect(modelView.integrating).toBe(0)
      expect(modelView.interventions).toBe(0)

      const secondSummary = modelView.projects.find((item) => item.entry.project.canonical === canonical[1])!
      const filtered = filterAggregateJobs(modelView.jobs, {
        project: projectFilterValue(secondSummary.entry.project),
      })
      expect(filtered).toHaveLength(1)
      expect(filtered[0]!.job.project.canonical).toBe(canonical[1])
      expect(filtered[0]!.job.task.issueNumber).toBe(1)

      // A reduced client has no native project namespace, but the host synced list still yields the full aggregate.
      const reducedClient = { rpc: client.rpc.bind(client) } as unknown as OpenCodeClient
      const reducedStates: DashboardState[] = []
      const reduced = new TaskfeedDashboardController({
        client: reducedClient,
        anchorDirectory: () => first.project,
        listProjects: async () => (await client.project.list({ archived: true })).map((item) => ({
          id: item.id,
          canonical: item.canonical,
          name: item.name,
          archived: item.time.archived !== undefined,
        })),
        onState: (state) => reducedStates.push(state),
      })
      await reduced.refresh()
      const reducedView = reducedStates.at(-1)!.model
      expect(reducedView.scope).toBe("all")
      expect(reducedView.projects).toHaveLength(3)
      expect(reducedView.jobs).toHaveLength(3)
      expect(new Set(reducedView.jobs.map((item) => item.key)).size).toBe(3)
      expect(reducedView.capacity).toEqual({ limit: 1, used: 1, ambiguous: 0 })
      reduced.dispose()

      for (const { columns, lines } of [{ columns: 160, lines: 50 }, { columns: 80, lines: 24 }]) {
        const out = path.join(first.root, `tui-aggregate-${columns}x${lines}.txt`)
        try {
          await exec("python3", [
            path.resolve(import.meta.dirname, "tui-driver.py"),
            "--root", first.root,
            "--project", first.project,
            "--out", out,
            "--mode", "aggregate",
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
        expect(rendered).toContain("Queued")
      }

      await server.rpc("taskfeed", "cancel", { jobID: firstJob.jobID }, first.project)
      await server.rpc("taskfeed", "setAutomation", { enabled: true }, second.project)
      modelView = await waitFor(async () => {
        const next = states.at(-1)?.model
        return next &&
          next.running === 1 &&
          next.queued === 1 &&
          next.jobs.some(
            (item) => item.job.project.canonical === canonical[1] && ["starting", "running"].includes(item.status),
          )
          ? next
          : undefined
      }, 90_000, "aggregate live status update after job handoff")
      expect(modelView.running).toBe(1)
      expect(modelView.queued).toBe(1)
      expect(modelView.jobs.every((item) => item.job.project.canonical !== canonical[0])).toBe(true)

      // One unreadable project must not hide the readable ones or turn its totals into zero.
      await rm(third.project, { recursive: true, force: true })
      await controller.refresh()
      modelView = states.at(-1)!.model
      const unavailable = modelView.projects.find((item) => item.entry.project.canonical === canonical[2])
      expect(unavailable?.overview).toBeNull()
      expect(unavailable?.error).toBeTruthy()
      expect(modelView.queued).toBeNull()
      expect(modelView.jobs.every((item) => item.job.project.canonical !== canonical[2])).toBe(true)
      expect(modelView.projects.filter((item) => item.overview).length).toBeGreaterThanOrEqual(2)
    } finally {
      controller.dispose()
      await server.close()
      await modelServer.close()
    }
  }, 420_000)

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
  }, 240_000)

  it("publishes a real pull request, reworks the same session and approves the exact new commit", async () => {
    const modelPort = await freePort()
    const modelServer = mockModelServer()
    const model = await modelServer.start(modelPort)
    const releaseFirstTurn = model.holdFirstTurn()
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
      const initial = await waitFor(async () => {
        const job = (await server.rpc("taskfeed", "getSnapshot", {}, repo.project)).jobs[0]
        return job?.pullRequestNumber && model.calls() > 0 ? job : undefined
      }, 45_000, "draft at the first native model turn")
      const draft = JSON.parse(await readFile(path.join(repo.fake.fakeRoot, "pulls.json"), "utf8"))
      expect(draft).toMatchObject([{ number: initial.pullRequestNumber, draft: true, state: "open" }])
      expect(await git(initial.workspaceDirectory, "diff", repo.baseSHA, draft[0].head.sha)).toBe("")
      releaseFirstTurn()
      const waiting = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.gate?.pullRequestURL ? { snapshot, job } : undefined
      }, 90_000, "native review gate").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "native review gate")
        throw error
      })
      expect(waiting.job.status).toBe("awaiting_approval")
      expect(waiting.job.pullRequestNumber).toBe(initial.pullRequestNumber)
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
      await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "integrating" ? snapshot : undefined
      }, 60_000, "native approval acceptance")
      await markPullMerged(repo.fake.fakeRoot)
      const completed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "completed" ? snapshot : undefined
      }, 60_000, "native approval completion").catch(async (error) => {
        console.error("completion snapshot", JSON.stringify(await server.rpc("taskfeed", "getSnapshot", {}, repo.project), null, 2).slice(0, 12000))
        throw error
      })
      expect(completed.jobs[0]?.status).toBe("completed")
    } finally {
      releaseFirstTurn()
      await server.close()
      await modelServer.close()
    }
  }, 240_000)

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

  it("completes a canonical Flowgraph no-change outcome and closes the draft", async () => {
    const modelServer = mockModelServer("no_change")
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: true, workflow: true, workflowKind: "no-change", modelBaseUrl: model.url,
    })
    // The canonical checkout is stale; the workflow exists only on the fetched
    // remote base used to create the worktree.
    await rm(path.join(repo.project, ".flowgraph", "workflows", "no-change.yaml"), { force: true })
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
      }, 90_000, "canonical no-change completion").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "flowgraph no-change")
        throw error
      })
      expect(await git(completed.workspaceDirectory, "rev-parse", "HEAD^")).toBe(repo.baseSHA)
      expect(await git(completed.workspaceDirectory, "diff", repo.baseSHA, "HEAD")).toBe("")
      expect({ status: completed.status, blocker: completed.blocker }).toMatchObject({ status: "completed" })
      expect(completed.gate).toBeFalsy()
      expect(completed.publication).toMatchObject({ status: "pending", pullRequestNumber: 9, closedByTaskfeed: true })
      const pulls = JSON.parse(await readFile(path.join(repo.fake.fakeRoot, "pulls.json"), "utf8"))
      expect(pulls).toMatchObject([{ number: 9, draft: true, state: "closed" }])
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
      const completed = await waitFor(async () => {
        const { jobs, scheduler } = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return jobs[0]?.status === "completed" && scheduler.globalUsed === 0 ? jobs[0] : undefined
      }, 80_000, "interrupted node recovered in Flowgraph").catch(async (error) => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        console.error("interrupted snapshot", JSON.stringify(snapshot.jobs[0]).slice(0, 4000))
        if (snapshot.jobs[0]?.runID) {
          const detail = await server.rpc("flowgraph", "getRun", { runID: snapshot.jobs[0].runID }, snapshot.jobs[0].workspaceDirectory).catch((e) => ({ error: String(e) }))
          console.error("flowgraph detail", JSON.stringify(detail).slice(0, 4000))
        }
        throw error
      })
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

  it("runs a real Flowgraph implementation agent through Taskfeed publication and approval", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: true, workflow: true, workflowKind: "implementation", modelBaseUrl: model.url,
    })
    const server = await startServer({
      root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort(),
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const waiting = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.gate?.pullRequestURL ? { snapshot, job } : undefined
      }, 90_000, "Flowgraph publication gate").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "Flowgraph publication")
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

      await writeApproval(repo.fake.fakeRoot, `/taskfeed approve ${waiting.job.gate!.id} ${waiting.job.gate!.revision}\n\nApproved.\n`)
      await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "integrating" ? snapshot : undefined
      }, 60_000, "Flowgraph approval acceptance")
      await markPullMerged(repo.fake.fakeRoot)
      const completed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "completed" ? snapshot : undefined
      }, 120_000, "Flowgraph approval completion").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "Flowgraph completion")
        throw error
      })
      expect(completed.jobs[0]?.status).toBe("completed")
      expect(model.commands().length).toBeGreaterThanOrEqual(1)
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 240_000)

  it("reworks a real Flowgraph implementation through the worktree worker across feedback iterations", async () => {
    const modelServer = mockModelServer()
    const model = await modelServer.start(await freePort())
    const repo = await makeRepo({
      execution: "workflow", publication: true, workflow: true, workflowKind: "implementation", modelBaseUrl: model.url,
    })
    const serverInput = { root: repo.root, project: repo.project, xdg: repo.xdg, fakeRoot: repo.fake.fakeRoot, port: await freePort() }
    let server = await startServer(serverInput)
    try {
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await server.session(repo.project)
      const initial = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        const job = snapshot.jobs[0]
        return job?.status === "awaiting_approval" && job.gate?.status === "open" && job.gate?.pullRequestURL
          ? job
          : undefined
      }, 90_000, "initial Flowgraph review gate").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "Flowgraph initial gate")
        throw error
      })
      const worktree = initial.workspaceDirectory as string
      const currentWorkflow = async (directory: string) => {
        const { workflows } = await server.rpc("flowgraph", "listWorkflows", {}, directory)
        return workflows.find((workflow: { id: string }) => workflow.id === "taskfeed-implementation")?.hash
      }
      const originalHash = await currentWorkflow(worktree)
      expect(originalHash).toBeTruthy()
      const workflowPath = ".flowgraph/workflows/taskfeed-implementation.yaml"
      await writeFile(path.join(repo.project, workflowPath),
        (await readFile(path.join(repo.project, workflowPath), "utf8")).replace("max_steps: 6", "max_steps: 7"))
      await git(repo.project, "add", workflowPath)
      await git(repo.project, "commit", "-qm", "Update trusted workflow")
      await git(worktree, "merge", "--no-edit", "main")
      const updatedHash = await waitFor(async () => {
        const hash = await currentWorkflow(repo.project)
        if (hash !== originalHash && hash === await currentWorkflow(worktree)) return hash
      }, 15_000, "updated workflow at both locations")
      expect(updatedHash).toBeTruthy()
      const requestChanges = async (
        current: typeof initial,
        feedback: string,
        label: string,
      ) => {
        await writeApproval(
          repo.fake.fakeRoot,
          `/taskfeed request-changes ${current.gate!.id} ${current.gate!.revision}\n\n${feedback}\n`,
        )
        return await waitFor(async () => {
          const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
          const job = snapshot.jobs[0]
          return job?.status === "awaiting_approval" && job.gate?.status === "open" &&
            job.gate.id !== current.gate!.id && job.commitSHA !== current.commitSHA &&
            job.gate.pullRequestNumber === current.gate!.pullRequestNumber &&
            job.gate.pullRequestURL === current.gate!.pullRequestURL
            ? job
            : undefined
        }, 120_000, label).catch(async (error) => {
          await reportNativeFailure(server, repo.project, label)
          throw error
        })
      }

      const firstRework = await requestChanges(initial, "Add the first rework marker.", "first Flowgraph rework gate")
      await server.close()
      const manifestPath = path.join(repo.root, "plugins", "flowgraph", "package.json")
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version: string }
      await writeFile(manifestPath, JSON.stringify({ ...manifest, version: "99.0.0" }))
      server = await startServer(serverInput)
      await server.session(repo.project)
      await readySnapshot(server, repo.project, 45_000)
      const secondRework = await requestChanges(firstRework, "Add the second rework marker.", "second Flowgraph rework gate")
      expect(secondRework.jobID).toBe(initial.jobID)
      expect(secondRework.workspaceDirectory).toBe(worktree)
      expect(secondRework.attempts).toBe(initial.attempts)
      expect(secondRework.gate?.pullRequestNumber).toBe(initial.gate?.pullRequestNumber)
      expect(secondRework.gate?.pullRequestURL).toBe(initial.gate?.pullRequestURL)
      expect(await readFile(path.join(worktree, "taskfeed-result.txt"), "utf8")).toContain("reworked by mock agent")

      const runs = await server.rpc("flowgraph", "listRuns", { limit: 200 }, worktree)
      expect(runs.runs).toHaveLength(3)

      await writeApproval(
        repo.fake.fakeRoot,
        `/taskfeed approve ${secondRework.gate!.id} ${secondRework.gate!.revision}\n\nApproved.\n`,
      )
      await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "integrating" ? snapshot : undefined
      }, 60_000, "Flowgraph rework approval acceptance")
      await markPullMerged(repo.fake.fakeRoot)
      const completed = await waitFor(async () => {
        const snapshot = await server.rpc("taskfeed", "getSnapshot", {}, repo.project)
        return snapshot.jobs[0]?.status === "completed" ? snapshot : undefined
      }, 120_000, "Flowgraph rework completion").catch(async (error) => {
        await reportNativeFailure(server, repo.project, "Flowgraph rework completion")
        throw error
      })
      expect(completed.jobs[0]?.status).toBe("completed")
      expect(completed.jobs[0]?.gate?.pullRequestNumber).toBe(initial.gate?.pullRequestNumber)
      expect(completed.jobs[0]?.feedbackIterations).toBe(2)
    } finally {
      await server.close()
      await modelServer.close()
    }
  }, 360_000)

})

describe.skipIf(process.env.RUN_REAL_GITHUB !== "1")("real GitHub and OpenCode Flowgraph lifecycle", () => {
  it("opens one empty draft before implementation and keeps it through rework and delivery", async () => {
    const repository = process.env.TASKFEED_TEST_REPOSITORY ?? ""
    const allowlist = (process.env.TASKFEED_GITHUB_ALLOWLIST ?? "").split(",").map((value) => value.trim())
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repository) || !allowlist.includes(repository) ||
        repository.toLowerCase() === "alvarolorentedev/opencode-taskfeed") {
      throw new Error("The combined suite requires an explicitly allowlisted disposable GitHub repository")
    }
    const gh = async (...args: string[]) => (await exec("gh", args)).stdout.trim()
    const actor = await gh("api", "user", "--jq", ".login")
    if (!/^[a-zA-Z0-9-]+$/u.test(actor)) throw new Error("Could not verify the GitHub test account")
    const liveGitHubToken = await gh("auth", "token")
    const baseBranch = `taskfeed-e2e-${randomUUID()}`
    const trigger = baseBranch
    const modelServer = mockModelServer()
    let server: ServerHandle | undefined
    let project: string | undefined
    let issueNumber: number | undefined
    let pullNumber: number | undefined
    let taskBranch: string | undefined
    let pushedBase = false
    let createdLabel = false
    let releaseFirstTurn: (() => void) | undefined
    try {
      const model = await modelServer.start(await freePort())
      releaseFirstTurn = model.holdFirstTurn()
      const fixture = await makeRepo({
        execution: "workflow", publication: true, workflow: true, workflowKind: "implementation", modelBaseUrl: model.url,
      })
      project = fixture.project
      const configFile = path.join(project, ".taskfeed.yaml")
      const config = (await readFile(configFile, "utf8"))
        .replace("repository: owner/repo", `repository: ${repository}`)
        .replace("labels: [agent-ready]", `labels: [${trigger}]`)
        .replace("base_branch: main", `base_branch: ${baseBranch}`)
        .replaceAll("[alice]", `[${actor}]`)
      await writeFile(configFile, config)
      await git(project, "add", ".taskfeed.yaml")
      await git(project, "commit", "-m", "Configure disposable GitHub lifecycle fixture")
      const base = await git(project, "rev-parse", "HEAD")
      await git(project, "remote", "set-url", "origin", `https://github.com/${repository}.git`)
      await git(project, "config", "credential.https://github.com.helper", "!gh auth git-credential")
      await git(project, "push", "origin", `HEAD:refs/heads/${baseBranch}`)
      pushedBase = true
      await gh("label", "create", trigger, "--repo", repository, "--color", "BFD4F2")
      createdLabel = true
      const issue = await gh("issue", "create", "--repo", repository, "--title", "Taskfeed draft lifecycle fixture",
        "--body", "Commit a fixture file and verify the result.")
      issueNumber = Number(issue.split("/").at(-1))
      await gh("issue", "edit", String(issueNumber), "--repo", repository, "--add-label", trigger)

      server = await startServer({
        ...fixture, fakeRoot: fixture.fake.fakeRoot, port: await freePort(), liveGitHubToken,
      })
      await server.session(project)
      const snapshot = () => server!.rpc("taskfeed", "getSnapshot", {}, project)
      const findJob = async () => (await snapshot()).jobs.find((value: { issueNumber: number }) => value.issueNumber === issueNumber)
      const readPull = async () => JSON.parse(await gh("pr", "view", String(pullNumber), "--repo", repository,
        "--json", "number,isDraft,headRefOid,headRefName,baseRefName,body,labels")) as {
          number: number; isDraft: boolean; headRefOid: string; headRefName: string; baseRefName: string
          body: string; labels: Array<{ name: string }>
        }
      const initial = await waitFor(async () => {
        const job = await findJob()
        if (!job?.pullRequestNumber || !job.runID || model.calls() < 1) return
        return job
      }, 100_000, "draft associated with the running Flowgraph job")
      pullNumber = initial.pullRequestNumber
      taskBranch = initial.branch
      const draft = await readPull()
      expect(draft).toMatchObject({ isDraft: true, headRefName: taskBranch, baseRefName: baseBranch })
      expect(draft.body).toContain(issue)
      expect(draft.body).not.toContain("## Summary")
      expect(await git(initial.workspaceDirectory, "rev-parse", `${draft.headRefOid}^`)).toBe(base)
      expect(await git(initial.workspaceDirectory, "diff", base, draft.headRefOid)).toBe("")
      expect(draft.labels.map((label) => label.name)).toContain("agent-running")
      expect(await gh("issue", "view", String(issueNumber), "--repo", repository, "--json", "labels", "--jq", ".labels[].name")).toBe("")
      releaseFirstTurn()

      const gateAfter = (revision: number) => waitFor(async () => {
        const job = await findJob()
        if (job?.status === "awaiting_approval" && job.gate?.commentID && job.gate.revision > revision &&
            (await snapshot()).scheduler.globalUsed === 0 && (await readPull()).labels.some((label) => label.name === "agent-review")) return job
      }, 100_000, "fresh Taskfeed review gate")
      const comment = (body: string) => gh("pr", "comment", String(pullNumber), "--repo", repository, "--body", body)
      let review = await gateAfter(0)
      for (let iteration = 0; iteration <= 2; iteration++) {
        const pull = await readPull()
        expect(pull).toMatchObject({ number: pullNumber, isDraft: false, headRefName: taskBranch, headRefOid: review.gate.remoteHeadSHA })
        expect(pull.body).toContain("## Evidence")
        expect(pull.labels.map((label) => label.name)).toEqual(["agent-review"])
        expect(review.workspaceDirectory).toBe(initial.workspaceDirectory)
        if (iteration === 2) break
        const { id, revision, remoteHeadSHA } = review.gate
        await comment(`${changesCommand(id, revision).split("\n")[0]}\n\nAdd fixture verification marker ${iteration + 1}.`)
        review = await gateAfter(revision)
        expect(review.gate.remoteHeadSHA).not.toBe(remoteHeadSHA)
      }
      await comment(approvalCommand(review.gate.id, review.gate.revision))
      await waitFor(async () => (await findJob())?.status === "integrating" ? true : undefined, 60_000, "exact-candidate approval")
      await gh("pr", "merge", String(pullNumber), "--repo", repository, "--squash", "--match-head-commit", review.gate.remoteHeadSHA)
      await waitFor(async () => {
        const job = await findJob()
        if (job?.status === "completed" && (await readPull()).labels.length === 0) return job
      }, 90_000, "merged Taskfeed lifecycle")
      expect(await gh("issue", "view", String(issueNumber), "--repo", repository, "--json", "labels", "--jq", ".labels[].name")).toBe("agent-completed")
      expect(await gh("pr", "list", "--repo", repository, "--head", taskBranch!, "--state", "all", "--json", "number", "--jq", ".[].number")).toBe(String(pullNumber))
    } finally {
      releaseFirstTurn?.()
      await server?.close()
      await modelServer.close()
      if (pushedBase && !pullNumber) {
        const associated = await gh("pr", "list", "--repo", repository, "--base", baseBranch, "--state", "all",
          "--json", "number,headRefName").catch(() => "[]")
        const [pull, ...rest] = JSON.parse(associated) as Array<{ number: number; headRefName: string }>
        if (pull && !rest.length && pull.headRefName.startsWith("taskfeed/")) {
          pullNumber = pull.number
          taskBranch = pull.headRefName
        }
      }
      if (pullNumber) await gh("pr", "close", String(pullNumber), "--repo", repository).catch(() => undefined)
      if (issueNumber) await gh("issue", "close", String(issueNumber), "--repo", repository).catch(() => undefined)
      if (project && taskBranch) await git(project, "push", "origin", "--delete", taskBranch).catch(() => undefined)
      if (project && pushedBase) await git(project, "push", "origin", "--delete", baseBranch).catch(() => undefined)
      if (createdLabel) await gh("label", "delete", trigger, "--repo", repository, "--yes").catch(() => undefined)
    }
  }, 420_000)
})
