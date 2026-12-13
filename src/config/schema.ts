import { z } from "zod"

const Login = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/u, "must be a GitHub login")

const Repository = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, "must be owner/repository")


const Ref = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._/-]+$/u, "invalid Git ref")
  .refine((value) => !value.startsWith("/") && !value.endsWith("/") && !value.includes(".."), "invalid Git ref")

const BranchPrefix = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9._/-]+$/u, "invalid branch prefix")
  .refine((value) => !value.startsWith("/") && !value.includes(".."), "invalid branch prefix")

const Config = z.object({
  version: z.literal(4),
  source: z.object({
    repository: z.union([z.literal("auto"), Repository]).default("auto"),
    enqueue_users: z.array(Login).min(1).max(100),
  }).strict(),
  execution: z.object({ type: z.enum(["agent", "workflow"]), name: z.string().min(1).max(100),
    conflict_agent: z.string().min(1).max(100).optional() }).strict(),
  scheduler: z.object({
    enabled: z.boolean().default(false),
    poll_interval_seconds: z.number().int().min(5).max(3600).default(60),
    concurrency: z.number().int().min(1).max(16).default(1),
  }).strict().prefault({}),
  workspace: z.object({
    base_branch: Ref.optional(),
    local_only: z.boolean().default(false),
    remote: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/u).default("origin"),
    branch_prefix: BranchPrefix.refine((value) => value.endsWith("/")).default("taskfeed/"),
  }).strict().prefault({}),
  limits: z.object({
    max_attempts: z.number().int().min(1).max(10).default(2),
    execution_timeout_seconds: z.number().int().min(60).max(7 * 86400).default(14400),
  }).strict().prefault({}),
  publication: z.object({
    enabled: z.boolean().default(false),
  }).strict().prefault({}),
  delivery: z.object({
    mode: z.enum(["manual", "automatic"]).default("manual"),
    reviewers: z.array(Login).max(100).default([]),
  }).strict().prefault({}),
}).strict()

export const TaskfeedConfigSchema = z.preprocess((input) => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return input
  const config = input as Record<string, unknown>
  const strip = (value: unknown, fields: readonly string[]) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value
    const result = { ...value as Record<string, unknown> }
    for (const field of fields) delete result[field]
    return result
  }
  const limits = strip(config.limits, ["max_feedback_iterations"])
  const publication = strip(config.publication, ["protected_paths", "secret_exceptions"])
  const delivery = strip(config.delivery, [])
  if (delivery && typeof delivery === "object" && !Array.isArray(delivery)) {
    const value = delivery as Record<string, unknown>
    if (value.mode === "autonomous") value.mode = "automatic"
  }
  const source = strip(config.source, ["labels", "ready_after"])
  return { ...config, source, limits, publication, delivery }
}, Config).superRefine((config, ctx) => {
  if (config.workspace.local_only && config.publication.enabled) {
    ctx.addIssue({ code: "custom", path: ["publication"], message: "Local-only workspaces cannot publish" })
  }
})

export type TaskfeedConfig = z.infer<typeof TaskfeedConfigSchema>
