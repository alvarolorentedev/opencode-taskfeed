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

export const DEFAULT_PROTECTED_PATHS = [
  ".taskfeed.yaml",
  ".taskfeed/config.yaml",
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "*.pem",
  "**/*.pem",
  "*.key",
  "**/*.key",
  "*.p12",
  "**/*.p12",
  "*.pfx",
  "**/*.pfx",
  "id_rsa*",
  "**/id_rsa*",
  "id_ed25519*",
  "**/id_ed25519*",
  ".npmrc",
  "**/.npmrc",
  ".pypirc",
  "**/.pypirc",
  ".aws/**",
  "**/.aws/**",
  ".ssh/**",
  "**/.ssh/**",
  "**/credentials",
  "**/credentials.json",
  "**/*.crt",
  "**/*.cer",
  "**/*.der",
] as const

export const DEFAULT_GENERATED_ARTIFACTS = [
  "**/node_modules/**",
  "**/dist/**",
  "**/coverage/**",
  "**/*.tgz",
  "**/*.tar.gz",
  "**/*.zip",
  "**/*.log",
] as const

export const StatusLabelsSchema = z
  .object({
    running: Label.default("agent-running"),
    review: Label.default("agent-review"),
    blocked: Label.default("agent-blocked"),
    completed: Label.default("agent-completed"),
  })
  .strict()

export const TaskfeedConfigSchema = z
  .object({
    version: z.literal(1),
    source: z
      .object({
        type: z.literal("github"),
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
        isolation: z.literal("worktree").default("worktree"),
        base_branch: Ref.optional(),
        /**
         * Explicit opt-in for repositories without a remote. Remote-backed is
         * the default so losing the remote cannot silently downgrade freshness.
         */
        local_only: z.boolean().default(false),
      })
      .strict()
      .default({ isolation: "worktree", local_only: false }),
    limits: z
      .object({
        max_attempts: z.number().int().min(1).max(10).default(2),
        max_feedback_iterations: z.number().int().min(1).max(20).default(3),
        execution_timeout_seconds: z.number().int().min(60).max(7 * 24 * 60 * 60).default(4 * 60 * 60),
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
        execution_timeout_seconds: 4 * 60 * 60,
        retry_backoff_seconds: 30,
        stall_seconds: 3_600,
      }),
    blocker_validation: z.object({
      agent: z.string().min(1).max(100),
      max_attempts: z.number().int().min(1).max(3).default(1),
      timeout_seconds: z.number().int().min(10).max(600).default(90),
    }).strict().optional(),
    approvals: z
      .object({
        provider: z.literal("github").default("github"),
        authorized_users: z.array(Login).max(100).default([]),
        /** Who may apply the ready label. Defaults to authorized_users. */
        enqueue_users: z.array(Login).max(100).optional(),
      })
      .strict()
      .default({ provider: "github", authorized_users: [] }),
    publication: z
      .object({
        enabled: z.boolean().default(false),
        provider: z.literal("github").default("github"),
        remote: z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/u).default("origin"),
        base_branch: Ref.optional(),
        draft_pull_request: z.boolean().default(false),
        branch_prefix: BranchPrefix.default("taskfeed/"),
        protected_paths: z
          .array(z.string().min(1).max(300))
          .max(200)
          .default([...DEFAULT_PROTECTED_PATHS]),
        generated_artifacts: z
          .array(z.string().min(1).max(300))
          .max(200)
          .default([...DEFAULT_GENERATED_ARTIFACTS]),
        max_file_bytes: z.number().int().min(1_024).max(100 * 1024 * 1024).default(1_048_576),
      })
      .strict()
      .default({
        enabled: false,
        provider: "github",
        remote: "origin",
        draft_pull_request: false,
        branch_prefix: "taskfeed/",
        protected_paths: [...DEFAULT_PROTECTED_PATHS],
        generated_artifacts: [...DEFAULT_GENERATED_ARTIFACTS],
        max_file_bytes: 1_048_576,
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
    if (value.execution.type === "agent" && value.approvals.authorized_users.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["approvals", "authorized_users"],
        message: "native agent execution requires at least one authorized approval user",
      })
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

export type TaskfeedConfig = z.infer<typeof TaskfeedConfigSchema>
export type PublicationConfig = TaskfeedConfig["publication"]
