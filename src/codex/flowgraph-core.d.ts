declare module "@alvarolorentedev/opencode-flowgraph/core" {
  import type { ZodType } from "zod"

  export interface NodeResult {
    outcome: string
    summary: string
    feedback: string
    evidence: { kind: "file" | "command" | "url" | "note"; value: string }[]
  }

  export const NodeResultSchema: ZodType<NodeResult>
  export const NodeResultJsonSchema: Record<string, unknown>
}
