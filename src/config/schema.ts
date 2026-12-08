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

export const StatusLabelsSchema = z
  .object({
    running: Label.default("agent-running"),
    review: Label.default("agent-review"),
    blocked: Label.default("agent-blocked"),
    completed: Label.default("agent-completed"),
  })
  .strict()

const CurrentConfig = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    source: z
      .object({
        repository: z.union([z.literal("auto"), Repository]).default("auto"),
        labels: z.array(Label).min(1).max(10).default(["agent-ready"]),
        status_labels: StatusLabelsSchema.default({
          running: "agent-running",
          review: "agent-review",
          blocked: "agent-blocked",
          completed: "agent-completed",
        }),
      })
      .strict(),
    execution: z.discriminatedUnion("type", [
      z
        .object({
          type: z.literal("agent"),
          name: z.string().min(1).max(100),
        })
        .strict(),
      z
        .object({
          type: z.literal("workflow"),
          name: z.string().min(1).max(100),
        })
        .strict(),
    ]),
    scheduler: z
      .object({
        enabled: z.boolean().default(false),
        poll_interval_seconds: z.number().int().min(5).max(3_600).default(60),
        concurrency: z.number().int().min(1).max(16).default(1),
      })
      .strict()
      .default({ enabled: false, poll_interval_seconds: 60, concurrency: 1 }),
    workspace: z
      .object({
        base_branch: Ref.optional(),
        /**
         * Explicit opt-in for repositories without a remote. Remote-backed is
         * the default so losing the remote cannot silently downgrade freshness.
         */
        local_only: z.boolean().default(false),
      })
      .strict()
      .default({ local_only: false }),
    limits: z
      .object({
        max_attempts: z.number().int().min(1).max(10).default(2),
        max_feedback_iterations: z.number().int().min(1).max(20).default(3),
        native_execution_timeout_seconds: z.number().int().min(60).max(7 * 24 * 60 * 60).default(4 * 60 * 60),
        retry_backoff_seconds: z.number().int().min(1).max(3_600).default(30),
        /** Bounded threshold for meaningful provider-side progress in one stage. */
        stall_seconds: z.number().int().min(60).max(7 * 24 * 60 * 60).default(3_600),
        /** Optional per-stage override; absent stages fall back to stall_seconds. */
        stall_seconds_by_stage: z
          .object({
            implementation: z.number().int().min(60).max(7 * 24 * 60 * 60).optional(),
            review_publication: z.number().int().min(60).max(7 * 24 * 60 * 60).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .default({
        max_attempts: 2,
        max_feedback_iterations: 3,
        native_execution_timeout_seconds: 4 * 60 * 60,
        retry_backoff_seconds: 30,
        stall_seconds: 3_600,
      }),
    approvals: z
      .object({
        authorized_users: z.array(Login).max(100).default([]),
        /** Who may apply the ready label. Defaults to authorized_users. */
        enqueue_users: z.array(Login).max(100).optional(),
      })
      .strict()
      .default({ authorized_users: [] }),
    delivery: z.object({
      mode: z.enum(["manual", "autonomous"]).default("manual"),
      reviewer: z.string().min(1).max(100).optional(),
    }).strict().default({ mode: "manual" }),
    publication: z
      .object({
        enabled: z.boolean().default(false),
        remote: z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/u).default("origin"),
        base_branch: Ref.optional(),
        draft_pull_request: z.boolean().default(false),
        branch_prefix: BranchPrefix.default("taskfeed/"),
        protected_paths: z
          .array(z.string().min(1).max(300))
          .max(200)
          .default([]),
        generated_artifacts: z
          .array(z.string().min(1).max(300))
          .max(200)
          .default([]),
        max_file_bytes: z.number().int().min(1_024).max(100 * 1024 * 1024).optional(),
        secret_exceptions: z.array(z.object({
          path: z.string().min(1).max(1024).refine((value) =>
            !/[\\\x00-\x1f]/u.test(value) && value.split("/").every((part) => part && part !== "." && part !== "..")),
          blob_sha: z.string().regex(/^[0-9a-f]{40}$/u),
          rule: z.string().regex(/^@secretlint\/secretlint-rule-[a-z0-9-]+$/u),
          line: z.number().int().positive(),
          reason: z.string().trim().min(1).max(300),
        }).strict()).max(100).default([]),
      })
      .strict()
      .default({
        secret_exceptions: [],
        enabled: false,
        remote: "origin",
        draft_pull_request: false,
        branch_prefix: "taskfeed/",
        protected_paths: [],
        generated_artifacts: [],
      }),
  })
  .strict()
  .superRefine((value, context) => {
    const trigger = new Set(value.source.labels)
    for (const [name, label] of Object.entries(value.source.status_labels)) {
      if (trigger.has(label)) context.addIssue({ code: "custom", path: ["source", "status_labels", name], message: `status label "${label}" is also a trigger label` })
    }
    const statuses = Object.values(value.source.status_labels)
    if (new Set(statuses).size !== statuses.length) {
      context.addIssue({ code: "custom", path: ["source", "status_labels"], message: "status labels must be distinct" })
    }
    const enqueue = value.approvals.enqueue_users ?? value.approvals.authorized_users
    if (enqueue.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["approvals", "enqueue_users"],
        message: "configure at least one enqueue user; a ready label alone is never sufficient authorization",
      })
    }
    if (value.publication.enabled && value.delivery.mode === "manual" && value.approvals.authorized_users.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["approvals", "authorized_users"],
        message: "manual publication requires at least one authorized approval user",
      })
    }
    if (value.delivery.mode === "autonomous" && (!value.publication.enabled || !value.delivery.reviewer ||
        (value.execution.type === "agent" && value.execution.name === value.delivery.reviewer))) {
      context.addIssue({ code: "custom", path: ["delivery"], message: "autonomous delivery requires publication and a distinct OpenCode reviewer" })
    }
    if (value.workspace.local_only && value.publication.enabled) {
      context.addIssue({
        code: "custom",
        path: ["workspace", "local_only"],
        message: "local_only cannot be combined with publication.enabled; publishing requires the configured remote",
      })
    }
    if (value.publication.enabled && !value.publication.branch_prefix.endsWith("/")) {
      context.addIssue({
        code: "custom",
        path: ["publication", "branch_prefix"],
        message: "branch_prefix must end with /",
      })
    }
  })

export const TaskfeedConfigSchema = z.preprocess((input) => {
  if (!input || typeof input !== "object" || Array.isArray(input) || !("version" in input) || input.version !== 1) return input
  const config: Record<string, unknown> = { ...input }
  const fields = [
    ["source", "type", "github"], ["workspace", "isolation", "worktree"],
    ["approvals", "provider", "github"], ["publication", "provider", "github"],
  ] as const
  for (const [section, key, legacy] of fields) {
    const value = config[section]
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const object: Record<string, unknown> = { ...value }
    if (object[key] === legacy) delete object[key]
    config[section] = object
  }
  if (config.limits && typeof config.limits === "object" && !Array.isArray(config.limits)) {
    const limits: Record<string, unknown> = { ...config.limits }
    if (Object.hasOwn(limits, "execution_timeout_seconds") && !Object.hasOwn(limits, "native_execution_timeout_seconds")) {
      limits.native_execution_timeout_seconds = limits.execution_timeout_seconds
      delete limits.execution_timeout_seconds
    }
    config.limits = limits
  }
  return config
}, CurrentConfig)

export type TaskfeedConfig = z.infer<typeof TaskfeedConfigSchema>
export type PublicationConfig = TaskfeedConfig["publication"]
