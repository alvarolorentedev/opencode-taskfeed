import type { HostMethod, HostResponse, HostTarget, HostTransport } from "./host.js"
import type { TaskfeedActionRpc } from "./actions.js"
import type {
  GlobalCapacity,
  MaintenanceReport,
  OrphanAssessmentView,
  ProjectInspection,
  ProjectOverview,
  ProjectRef,
  TaskfeedOperation,
  TaskfeedSnapshot,
} from "./types.js"
import {
  parseGlobalCapacity,
  parseInspection,
  parseMaintenance,
  parseOperation,
  parseOrphanAssessment,
  parseOverview,
  parseSnapshot,
} from "./validate.js"

const READ_TIMEOUT = 12
const ACTION_TIMEOUT = 60

function responseError(res: HostResponse, label: string): Error {
  const body = res.json
  const message = body && typeof body === "object" && typeof body.message === "string"
    ? body.message
    : body && typeof body === "object" && typeof body.error === "string"
      ? body.error
      : res.error
  return new Error(message || `${label} failed (HTTP ${res.status})`)
}

function unwrapRpc(res: HostResponse, label: string): unknown {
  if (!res.ok) throw responseError(res, label)
  const json = res.json
  if (json && typeof json === "object" && "output" in json) return (json as { output: unknown }).output
  return json
}

export class TaskfeedApi {
  private readonly transport: HostTransport
  readonly target: HostTarget

  constructor(transport: HostTransport, target: HostTarget) {
    this.transport = transport
    this.target = target
  }

  private options(timeout: number): { server: string; directory?: string; timeout: number } {
    return {
      server: this.target.server,
      ...(this.target.directory ? { directory: this.target.directory } : {}),
      timeout,
    }
  }

  async rpc(method: string, input: unknown = {}, timeout = READ_TIMEOUT): Promise<unknown> {
    const res = await this.transport.rpc("taskfeed", method, input, this.options(timeout))
    return unwrapRpc(res, `Taskfeed RPC ${method}`)
  }

  async rpcAction(method: string, input: unknown = {}): Promise<unknown> {
    return await this.rpc(method, input, ACTION_TIMEOUT)
  }

  async request(method: HostMethod, path: string, body?: unknown, timeout = READ_TIMEOUT, directory = this.target.directory): Promise<unknown> {
    const res = await this.transport.request(method, path, body, {
      server: this.target.server,
      ...(directory ? { directory } : {}),
      timeout,
    })
    if (!res.ok) throw responseError(res, `${method} ${path}`)
    return res.json
  }

  withDirectory(directory: string): TaskfeedApi {
    return new TaskfeedApi(this.transport, { server: this.target.server, directory })
  }

  async inspectProject(project: ProjectRef, directory = this.target.directory): Promise<ProjectInspection> {
    const api = directory && directory !== this.target.directory ? this.withDirectory(directory) : this
    return parseInspection(await api.rpc("inspectProject", project))
  }

  async getSnapshot(directory = this.target.directory): Promise<TaskfeedSnapshot> {
    const api = directory && directory !== this.target.directory ? this.withDirectory(directory) : this
    return parseSnapshot(await api.rpc("getSnapshot", {}))
  }

  async getProjectOverview(directory = this.target.directory): Promise<ProjectOverview> {
    const api = directory && directory !== this.target.directory ? this.withDirectory(directory) : this
    return parseOverview(await api.rpc("getProjectOverview", {}))
  }

  async getGlobalCapacity(directory = this.target.directory): Promise<GlobalCapacity> {
    const api = directory && directory !== this.target.directory ? this.withDirectory(directory) : this
    return parseGlobalCapacity(await api.rpc("getGlobalCapacity", {}))
  }

  async setPaused(paused: boolean): Promise<TaskfeedSnapshot> {
    return parseSnapshot(await this.rpcAction("setPaused", { paused }))
  }

  async refresh(): Promise<TaskfeedSnapshot> {
    return parseSnapshot(await this.rpcAction("refresh", {}))
  }

  async cancel(jobID: string): Promise<TaskfeedOperation> {
    return parseOperation(await this.rpcAction("cancel", { jobID }))
  }

  async retry(jobID: string): Promise<TaskfeedOperation> {
    return parseOperation(await this.rpcAction("retry", { jobID }))
  }

  async cleanupWorkspace(jobID: string): Promise<TaskfeedOperation> {
    return parseOperation(await this.rpcAction("cleanupWorkspace", { jobID }))
  }

  async archiveJob(jobID: string): Promise<TaskfeedOperation> {
    return parseOperation(await this.rpcAction("archiveJob", { jobID }))
  }

  async deleteJob(input: { jobID: string; expectedRevision: number; confirm: true }): Promise<TaskfeedOperation> {
    return parseOperation(await this.rpcAction("deleteJob", input))
  }

  async assessOrphan(jobID: string): Promise<OrphanAssessmentView> {
    return parseOrphanAssessment(await this.rpcAction("assessOrphan", { jobID }))
  }

  async recoverOrphan(input: { jobID: string; expectedRevision: number; mode: "confirm" | "attest"; reason?: string }): Promise<TaskfeedOperation> {
    return parseOperation(await this.rpcAction("recoverOrphan", input))
  }

  async maintenance(): Promise<MaintenanceReport> {
    return parseMaintenance(await this.rpcAction("maintenance", {}))
  }

  async reEnqueue(issueNumber: number): Promise<TaskfeedSnapshot> {
    return parseSnapshot(await this.rpcAction("reEnqueue", { issueNumber }))
  }
}


export function apiFor(transport: HostTransport, target: HostTarget): TaskfeedApi {
  return new TaskfeedApi(transport, target)
}

export function actionRpcFor(api: TaskfeedApi): TaskfeedActionRpc {
  return {
    setPaused: (input) => api.setPaused(input.paused),
    refresh: () => api.refresh(),
    cancel: (input) => api.cancel(input.jobID),
    retry: (input) => api.retry(input.jobID),
    cleanupWorkspace: (input) => api.cleanupWorkspace(input.jobID),
    archiveJob: (input) => api.archiveJob(input.jobID),
    deleteJob: (input) => api.deleteJob(input),
    assessOrphan: (input) => api.assessOrphan(input.jobID),
    recoverOrphan: (input) => api.recoverOrphan(input),
    maintenance: () => api.maintenance(),
    reEnqueue: (input) => api.reEnqueue(input.issueNumber),
  }
}
