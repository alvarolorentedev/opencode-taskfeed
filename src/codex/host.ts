import { hostExecutionIdentity, type TaskfeedHostContext } from "../runtime/host.js"
import { stableHash } from "../util/ids.js"

export function codexHost(input: {
  readonly directory: string
  readonly canonical: string
  readonly projectID?: string
  readonly globalConcurrency?: number
}): TaskfeedHostContext {
  const identity = hostExecutionIdentity({ app: { name: "Codex" } })
  return {
    harness: identity.harness,
    ...(identity.instance === undefined ? {} : { instance: identity.instance }),
    location: {
      directory: input.directory,
      project: {
        id: input.projectID ?? `codex_${stableHash(input.canonical, 32)}`,
        canonical: input.canonical,
      },
    },
    ...(input.globalConcurrency === undefined ? {} : { globalConcurrency: input.globalConcurrency }),
  }
}

export const codexHostContext = (context: { readonly project: string }): TaskfeedHostContext =>
  codexHost({ directory: context.project, canonical: context.project })
