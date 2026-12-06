import type { JobPriority } from "./types.js"

/** Fixed priority labels. They are read-only inputs and are never created by Taskfeed. */
export const PRIORITY_LABELS: Readonly<Record<JobPriority, string>> = {
  high: "priority-high",
  normal: "priority-normal",
  low: "priority-low",
}

const ORDER: readonly JobPriority[] = ["high", "normal", "low"]

const RANK: Readonly<Record<JobPriority, number>> = { high: 0, normal: 1, low: 2 }

export interface PrioritySelection {
  readonly priority: JobPriority
  /** Every recognized priority label when more than one is present, highest first. */
  readonly conflicts: readonly string[]
}

/** Absent labels mean normal. Conflicting labels prefer the highest priority. */
export function parsePriority(labels: readonly string[]): PrioritySelection {
  const present = ORDER.filter((priority) => labels.includes(PRIORITY_LABELS[priority]))
  return {
    priority: present[0] ?? "normal",
    conflicts: present.length > 1 ? present.map((priority) => PRIORITY_LABELS[priority]) : [],
  }
}

export function priorityConflictWarning(issueNumber: number, selection: PrioritySelection): string | undefined {
  if (selection.conflicts.length < 2) return undefined
  return `Issue #${issueNumber} has conflicting priority labels ${selection.conflicts.join(", ")}; using ${selection.priority}.`
}

/** Priority first, then durable admission order and the stable task key as tie-breakers. */
export function compareByPriority(
  left: { priority: JobPriority; createdAt: number; taskKey: string },
  right: { priority: JobPriority; createdAt: number; taskKey: string },
): number {
  return RANK[left.priority] - RANK[right.priority] ||
    left.createdAt - right.createdAt ||
    left.taskKey.localeCompare(right.taskKey)
}
