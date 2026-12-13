import { z } from "zod"
import type { Logger } from "../../util/logger.js"
import type { IssueContext } from "../../core/types.js"
import { GitHubClient, GitHubError, issuePath } from "./client.js"

const Issue = z.object({
  number: z.number().int().positive(), title: z.string(), html_url: z.string().url(),
  body: z.string().nullable().optional(), pull_request: z.unknown().optional(),
})
export class GitHubSource {
  private readonly client: GitHubClient
  private readonly repository: string

  constructor(options: { client: GitHubClient; repository: string; logger?: Logger }) {
    this.client = options.client
    this.repository = options.repository
  }

  private async issue(repository: string, number: number, url: string) {
    if (repository.toLowerCase() !== this.repository.toLowerCase()) throw new Error("Issue belongs to a different repository")
    const issue = Issue.parse(await this.client.api(issuePath(this.repository, number)))
    const expected = `https://github.com/${this.repository}/issues/${number}`.toLowerCase()
    if (issue.pull_request || issue.number !== number || issue.html_url !== url || url.toLowerCase() !== expected) {
      throw new Error("GitHub issue identity does not match the authorized source")
    }
    return issue
  }

  async loadContext(summary: Pick<IssueContext, "repository" | "number" | "url">): Promise<IssueContext> {
    const issue = await this.issue(summary.repository, summary.number, summary.url)
    return {
      repository: this.repository, number: issue.number, title: issue.title, url: issue.html_url,
      body: (issue.body ?? "").slice(0, 32000),
    }
  }

  async remoteStatus() {
    const diagnostics = await this.client.diagnostics()
    const retryAt = Math.max(0, ...Object.values(diagnostics.resources).map((resource) => resource.cooldownUntil ?? 0))
    const activeRetryAt = retryAt > Date.now() ? retryAt : undefined
    return {
      available: activeRetryAt === undefined,
      ...(activeRetryAt === undefined ? {} : { retryAt: activeRetryAt }),
      ...(activeRetryAt === undefined ? {} : {
        reason: Object.values(diagnostics.resources).some((resource) => resource.cooldownUntil === activeRetryAt && resource.cooldownReason === "rate_limit")
          ? "rate_limit" as const
          : "transient" as const,
      }),
      diagnostics,
    }
  }

}
