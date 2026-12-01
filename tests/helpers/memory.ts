import type { Schema } from "effect"
import type { Logger, LogLevel } from "../../src/util/logger.js"
import type { KVPort } from "../../src/storage/jobs.js"

export class MemoryKV implements KVPort {
  private readonly values = new Map<string, Schema.Json>()

  async get(key: string): Promise<Schema.Json | undefined> {
    const value = this.values.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }

  async set(key: string, value: Schema.Json): Promise<void> {
    this.values.set(key, structuredClone(value))
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: readonly { key: string; value: Schema.Json }[]
    next?: string
  }> {
    const entries = [...this.values.entries()]
      .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, options.limit ?? 100)
      .map(([key, value]) => ({ key, value: structuredClone(value) }))
    const last = entries.at(-1)?.key
    return { entries, ...(entries.length === (options.limit ?? 100) && last !== undefined ? { next: last } : {}) }
  }
}

export class MemoryLogger implements Logger {
  readonly entries: Array<{ level: LogLevel; message: string; fields?: Record<string, unknown> }> = []

  debug(message: string, fields?: Record<string, unknown>): void {
    this.entries.push({ level: "debug", message, fields })
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.entries.push({ level: "info", message, fields })
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.entries.push({ level: "warn", message, fields })
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.entries.push({ level: "error", message, fields })
  }
}
