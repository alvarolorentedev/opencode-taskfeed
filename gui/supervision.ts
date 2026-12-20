import type { AttentionCondition } from "./view-model.js"

export interface SupervisionNotification {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly condition: AttentionCondition
}

function conditionTitle(condition: AttentionCondition): string {
  switch (condition.kind) {
    case "review": return "Review needed"
    case "blocked": return "Task blocked"
    case "failed": return "Execution needs attention"
    case "scheduler": return "Scheduler needs action"
    case "recovery": return "Recovery decision needed"
  }
}

export function supervisionNotification(condition: AttentionCondition, scope = ""): SupervisionNotification {
  const prefix = scope ? `${scope}:` : ""
  const repository = condition.repository.includes("/") ? condition.repository : condition.projectName
  const task = condition.issueNumber === null ? null : `#${condition.issueNumber}`
  const subject = task ? `${task} ${condition.taskTitle ?? ""}`.trim() : condition.projectName
  return {
    id: `${prefix}${condition.id}`,
    title: `${repository} · ${conditionTitle(condition)}`,
    body: `${subject} — ${condition.reason}`,
    condition,
  }
}

export class AttentionNotifier {
  private initialized = false
  private open = new Set<string>()

  observe(conditions: readonly AttentionCondition[], scope = ""): SupervisionNotification[] {
    const next = new Map<string, AttentionCondition>()
    for (const condition of conditions) next.set(`${scope ? `${scope}:` : ""}${condition.id}`, condition)
    const fresh = this.initialized
      ? [...next].filter(([id]) => !this.open.has(id)).map(([, condition]) => supervisionNotification(condition, scope))
      : []
    this.open = new Set(next.keys())
    this.initialized = true
    return fresh
  }
}
