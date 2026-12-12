import { z } from "zod"

const Login = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/u, "must be a GitHub login")

const Repository = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, "must be owner/repository")

const Label = z.string().min(1).max(100).regex(/^[^\s]+$/u, "label names cannot contain whitespace")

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

const Paths = z.array(z.string().min(1).max(1024).refine((value) =>
  !/[\\\x00-\x1f]/u.test(value) && value.split("/").every((part) => part && part !== "." && part !== ".."),
)).max(100).default([])

export const TaskfeedConfigSchema = z.object({
  version: z.literal(4),
  source: z.object({
    repository: z.union([z.literal("auto"), Repository]).default("auto"),
    labels: z.array(Label).min(1).max(10).refine((labels) => new Set(labels).size === labels.length, "ready labels must be distinct").default(["agent-ready"]),
    enqueue_users: z.array(Login).min(1).max(100),
    ready_after: z.iso.datetime().optional(),
  }).strict(),
  execution: z.object({ type: z.enum(["agent", "workflow"]), name: z.string().min(1).max(100) }).strict(),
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
    max_feedback_iterations: z.number().int().min(1).max(20).default(3),
    execution_timeout_seconds: z.number().int().min(60).max(7 * 86400).default(14400),
  }).strict().prefault({}),
  publication: z.object({
    enabled: z.boolean().default(false),
    protected_paths: Paths,
    secret_exceptions: z.array(z.object({
      path: z.string().min(1).max(1024),
      blob_sha: z.string().regex(/^[0-9a-f]{40}$/u),
      rule: z.string().regex(/^@secretlint\/secretlint-rule-[a-z0-9-]+$/u),
      line: z.number().int().positive(),
      reason: z.string().trim().min(1).max(300),
    }).strict()).max(100).default([]),
  }).strict().prefault({}),
  delivery: z.object({
    mode: z.enum(["manual", "autonomous"]).default("manual"),
    reviewers: z.array(Login).max(100).default([]),
  }).strict().prefault({}),
}).strict().superRefine((config, ctx) => {
  if (config.workspace.local_only && config.publication.enabled ||
      config.delivery.mode === "autonomous" && (!config.publication.enabled || !config.delivery.reviewers.length)) {
    ctx.addIssue({ code: "custom", path: ["delivery"], message: "Autonomous delivery requires publication and explicit reviewers; local-only workspaces cannot publish" })
  }
})

export type TaskfeedConfig = z.infer<typeof TaskfeedConfigSchema>
export type PublicationConfig = TaskfeedConfig["publication"]
