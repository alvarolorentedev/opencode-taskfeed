import path from "node:path"
import type { PublicationConfig } from "../config/schema.js"

export type SecretException = PublicationConfig["secret_exceptions"][number]

type Finding = { rule: string; line: number }

const runtime = async () => {
  const [{ lintSource }, { recommendedRules }, { creator: pypi }, { creator: pattern }] = await Promise.all([
    import("@secretlint/core"), import("@secretlint/core/builtin"),
    import("@secretlint/core/builtin/rules/pypi"), import("@secretlint/core/builtin/rules/pattern"),
  ])
  const rules = recommendedRules.filter((rule) => !rule.meta.id.endsWith("-filter-comments"))
  return {
    lintSource,
    config: {
      rules: [
        ...[...rules, pypi].map((rule) => ({ id: rule.meta.id, rule })),
        {
          id: pattern.meta.id,
          rule: pattern,
          options: { patterns: [{
            name: "plaintext-password-or-registry-auth",
            patterns: [String.raw`/^\s*(?:[^\n=]*:_authToken|_auth|password)\s*=\s*(?!\$\{|<|changeme\b|placeholder\b|example\b)[^\s\n]{8,}/imu`],
            keywords: [],
          }] },
        },
      ],
    },
  }
}

let scanner: ReturnType<typeof runtime> | undefined

export async function scanSecrets(file: string, content: string): Promise<Finding[]> {
  // Project files are data. The scanner never discovers config or directives from them.
  const { lintSource, config } = await (scanner ??= runtime().catch((error: unknown) => {
    scanner = undefined
    throw error
  }))
  const result = await lintSource({
    source: { content, contentType: "text", filePath: file, ext: path.extname(file) },
    options: { maskSecrets: true, config },
  })
  return result.messages.map((finding) => ({ rule: finding.ruleId, line: finding.loc.start.line }))
}

export function unapprovedFinding(
  findings: readonly Finding[],
  exceptions: readonly SecretException[],
  file: string,
  blob: string,
): Finding | undefined {
  return findings.find((finding) => !exceptions.some((exception) => exception.path === file &&
    exception.blob_sha === blob && exception.rule === finding.rule && exception.line === finding.line))
}
