export function trustedAgentsKey(projectKey: string): string {
  return `${projectKey}/trusted-agents`
}

export interface AgentEditorLike {
  list(): readonly unknown[]
  get(id: string): unknown
  update(id: string, update: (agent: Record<string, unknown>) => void): void
  remove(id: string): void
}

function idOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined
  const id = (value as Record<string, unknown>).id
  return typeof id === "string" ? id : undefined
}

/**
 * Replaces every resolved agent with the canonical definition and removes
 * agents that do not exist canonically. Missing canonical agents are left
 * missing so the trusted-context comparison fails closed instead of inventing
 * an agent from an untrusted source.
 */
export function applyTrustedAgents(
  editor: AgentEditorLike,
  definitions: Readonly<Record<string, unknown>>,
): void {
  const allowed = new Set(Object.keys(definitions))
  for (const agent of editor.list()) {
    const id = idOf(agent)
    if (id && !allowed.has(id)) editor.remove(id)
  }
  for (const id of allowed) {
    if (!editor.get(id)) continue
    const definition = definitions[id]
    if (definition === null || typeof definition !== "object" || Array.isArray(definition)) continue
    editor.update(id, (agent) => {
      for (const key of Object.keys(agent)) {
        if (!(key in (definition as Record<string, unknown>))) delete agent[key]
      }
      Object.assign(agent, definition)
    })
  }
}
