import { redactRecord } from "./redact.js"

export type LogLevel = "debug" | "info" | "warn" | "error"

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

export class ConsoleLogger implements Logger {
  constructor(private readonly prefix = "taskfeed", private readonly stderr = false) {}

  private write(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
    const safe = redactRecord(fields)
    const suffix = typeof safe !== "object" || safe === null || Object.keys(safe).length === 0 ? "" : ` ${JSON.stringify(safe)}`
    const line = `${this.prefix}: ${level}: ${message}${suffix}`
    if (this.stderr || level === "error") console.error(line)
    else if (level === "warn") console.warn(line)
    else console.log(line)
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.write("debug", message, fields)
  }
  info(message: string, fields?: Record<string, unknown>): void {
    this.write("info", message, fields)
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.write("warn", message, fields)
  }
  error(message: string, fields?: Record<string, unknown>): void {
    this.write("error", message, fields)
  }
}
