import { createHash, randomUUID } from "node:crypto"

export function uuid(): string {
  return randomUUID()
}

export function stableHash(value: string, length = 16): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length)
}

export function slug(value: string, max = 40): string {
  const result = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, max)
  return result || "task"
}
