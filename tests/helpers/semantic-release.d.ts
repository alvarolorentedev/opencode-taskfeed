declare module "@semantic-release/commit-analyzer" {
  export function analyzeCommits(
    config: { preset?: string },
    context: unknown,
  ): Promise<string | null | undefined>
}
