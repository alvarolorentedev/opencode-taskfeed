import { randomInt } from "node:crypto"
import { z } from "zod"
import type { ProjectDatabase } from "./database.js"

const ResourceSchema = z.object({
  limit: z.number().int().nonnegative().optional(),
  remaining: z.number().int().nonnegative().optional(),
  used: z.number().int().nonnegative().optional(),
  resetAt: z.number().int().nonnegative().optional(),
  cooldownUntil: z.number().int().nonnegative().optional(),
  cooldownReason: z.enum(["rate_limit", "transient"]).optional(),
  failures: z.number().int().nonnegative().default(0),
  knownRequests: z.number().int().nonnegative().default(0),
  deferredOperations: z.number().int().nonnegative().default(0),
}).strict()

const GroupSchema = z.object({
  cliInvocations: z.number().int().nonnegative().default(0),
  knownRequests: z.number().int().nonnegative().default(0),
  estimatedRequests: z.number().int().nonnegative().default(0),
  unmeasuredApiInvocations: z.number().int().nonnegative().default(0),
}).strict()

const StateSchema = z.object({
  version: z.literal(1),
  nextRequestAt: z.number().int().nonnegative().default(0),
  resources: z.record(z.string(), ResourceSchema).default({}),
  repositories: z.record(z.string(), z.record(z.string(), GroupSchema)).default({}),
  recentFailures: z.array(z.object({
    at: z.number().int().nonnegative(),
    resource: z.string(),
    retryAt: z.number().int().nonnegative(),
    kind: z.enum(["rate_limit", "transient"]),
  }).strict()).max(10).default([]),
}).strict()

type State = z.infer<typeof StateSchema>

export interface RateLimitHeaders {
  readonly limit?: number
  readonly remaining?: number
  readonly used?: number
  readonly resetAt?: number
  readonly resource?: string
  readonly retryAfterMs?: number
}

export interface GitHubApiDiagnostics {
  readonly host: string
  readonly cliInvocations: number
  readonly knownApiRequests: number
  readonly estimatedApiRequests: number
  readonly unmeasuredApiInvocations: number
  readonly resources: Readonly<Record<string, {
    limit?: number
    remaining?: number
    used?: number
    resetAt?: number
    cooldownUntil?: number
    cooldownReason?: "rate_limit" | "transient"
    knownRequests: number
    deferredOperations: number
  }>>
  readonly repositories: Readonly<Record<string, Readonly<Record<string, {
    cliInvocations: number
    knownRequests: number
    estimatedRequests: number
    unmeasuredApiInvocations: number
  }>>>>
  readonly recentFailures: State["recentFailures"]
}

function emptyState(): State {
  return StateSchema.parse({ version: 1 })
}

function parseState(value: string): State {
  return StateSchema.parse(JSON.parse(value))
}

function resourceName(value: string | undefined, fallback: string): string {
  return value && /^[a-z][a-z0-9_-]{0,39}$/iu.test(value) ? value.toLowerCase() : fallback
}

export class GitHubRateLimitStore {
  constructor(
    readonly host: string,
    private readonly database: ProjectDatabase,
    private readonly now: () => number = Date.now,
    private readonly minimumSpacingMs = 100,
  ) {}

  private async withState<T>(update: (state: State) => { state: State; result: T }): Promise<T> {
    return this.database.remoteState(this.host, (raw) => {
      const changed = update(raw === undefined ? emptyState() : parseState(raw))
      return { body: JSON.stringify(changed.state), result: changed.result }
    })
  }

  async reserve(
    repository: string,
    operation: string,
    resource: string,
    knownApiRequest: boolean,
    estimatedApiRequest: boolean,
    unmeasuredApiInvocation: boolean,
  ): Promise<{
    readonly retryAt?: number
    readonly waitMs?: number
  }> {
    const now = this.now()
    return await this.withState<{ readonly retryAt?: number; readonly waitMs?: number }>((state) => {
      const key = resourceName(resource, "core")
      const current = state.resources[key] ?? ResourceSchema.parse({})
      const cooldownUntil = Math.max(
        current.cooldownUntil ?? 0,
        state.resources.host?.cooldownUntil ?? 0,
        ...(key === "unknown" ? Object.values(state.resources).map((item) => item.cooldownUntil ?? 0) : []),
      )
      if (cooldownUntil > now) {
        const resources = {
          ...state.resources,
          [key]: { ...current, deferredOperations: current.deferredOperations + 1 },
        }
        return { state: { ...state, resources }, result: { retryAt: cooldownUntil } }
      }
      const waitMs = Math.max(0, state.nextRequestAt - now)
      if (waitMs > 0) return { state, result: { waitMs } }
      const group = state.repositories[repository] ?? {}
      const previous = group[operation] ?? GroupSchema.parse({})
      const nextGroup = {
        ...group,
        [operation]: {
          ...previous,
          cliInvocations: previous.cliInvocations + 1,
          knownRequests: previous.knownRequests + Number(knownApiRequest),
          estimatedRequests: previous.estimatedRequests + Number(estimatedApiRequest),
          unmeasuredApiInvocations: previous.unmeasuredApiInvocations + Number(unmeasuredApiInvocation),
        },
      }
      const nextResources = {
        ...state.resources,
        [key]: { ...current, knownRequests: current.knownRequests + Number(knownApiRequest) },
      }
      return {
        state: {
          ...state,
          nextRequestAt: now + this.minimumSpacingMs,
          resources: nextResources,
          repositories: { ...state.repositories, [repository]: nextGroup },
        },
        result: {},
      }
    })
  }

  async recordResponse(resource: string, headers: RateLimitHeaders): Promise<void> {
    const now = this.now()
    await this.withState((state) => {
      const key = resourceName(headers.resource ?? resource, "core")
      const current = state.resources[key] ?? ResourceSchema.parse({})
      const exhausted = headers.remaining === 0 && headers.resetAt !== undefined
      const resetExpired = (current.cooldownUntil ?? 0) <= now
      const next: z.input<typeof ResourceSchema> = {
        ...current,
        ...(headers.limit === undefined ? {} : { limit: headers.limit }),
        ...(headers.remaining === undefined ? {} : { remaining: headers.remaining }),
        ...(headers.used === undefined ? {} : { used: headers.used }),
        ...(headers.resetAt === undefined ? {} : { resetAt: headers.resetAt }),
        ...(exhausted ? { cooldownUntil: headers.resetAt, cooldownReason: "rate_limit" as const } : {}),
        ...(resetExpired && !exhausted ? { cooldownUntil: undefined, cooldownReason: undefined, failures: 0 } : {}),
      }
      return { state: { ...state, resources: { ...state.resources, [key]: ResourceSchema.parse(next) } }, result: undefined }
    })
  }

  async recordFailure(input: {
    readonly resource: string
    readonly kind: "rate_limit" | "transient"
    readonly headers?: RateLimitHeaders
  }): Promise<number> {
    const now = this.now()
    return await this.withState((state) => {
      const key = input.kind === "transient" || input.headers?.retryAfterMs !== undefined ||
          (input.kind === "rate_limit" && input.headers?.remaining !== 0)
        ? "host"
        : resourceName(input.headers?.resource ?? input.resource, "core")
      const current = state.resources[key] ?? ResourceSchema.parse({})
      const failures = Math.min(current.failures + 1, 16)
      const exponential = Math.min(300_000, 1_000 * 2 ** (failures - 1))
      const retryAt = input.headers?.retryAfterMs !== undefined
        ? now + input.headers.retryAfterMs
        : input.headers?.resetAt !== undefined && (input.headers.remaining === 0 || input.kind === "rate_limit")
          ? input.headers.resetAt
          : now + exponential + randomInt(0, Math.min(1_000, exponential + 1))
      const retry = Math.max(now + 1_000, retryAt)
      const next: z.input<typeof ResourceSchema> = {
        ...current,
        failures,
        cooldownUntil: Math.max(current.cooldownUntil ?? 0, retry),
        cooldownReason: input.kind,
        ...(input.headers?.limit === undefined ? {} : { limit: input.headers.limit }),
        ...(input.headers?.remaining === undefined ? {} : { remaining: input.headers.remaining }),
        ...(input.headers?.used === undefined ? {} : { used: input.headers.used }),
        ...(input.headers?.resetAt === undefined ? {} : { resetAt: input.headers.resetAt }),
      }
      return {
        state: {
          ...state,
          resources: { ...state.resources, [key]: ResourceSchema.parse(next) },
          recentFailures: [...state.recentFailures, { at: now, resource: key, retryAt: retry, kind: input.kind }].slice(-10),
        },
        result: retry,
      }
    })
  }

  private state(): State {
    const raw = this.database.readRemoteState(this.host)
    return raw === undefined ? emptyState() : parseState(raw)
  }

  async cooldown(resource?: string): Promise<number | undefined> {
    const now = this.now()
    const active = Object.entries(this.state().resources).filter(([name]) => !resource || name === resource)
      .reduce((latest, [, item]) => Math.max(latest, item.cooldownUntil ?? 0), 0)
    return active > now ? active : undefined
  }

  async diagnostics(): Promise<GitHubApiDiagnostics> {
    const { resources, repositories, recentFailures } = this.state()
    const operations = Object.values(repositories).flatMap(Object.values)
    const sum = (field: keyof z.infer<typeof GroupSchema>) => operations.reduce((total, item) => total + item[field], 0)
    return {
      host: this.host, resources: Object.fromEntries(Object.entries(resources).map(([name, { failures, ...snapshot }]) => [name, snapshot])),
      repositories, recentFailures, cliInvocations: sum("cliInvocations"), knownApiRequests: sum("knownRequests"),
      estimatedApiRequests: sum("estimatedRequests"), unmeasuredApiInvocations: sum("unmeasuredApiInvocations"),
    }
  }
}
