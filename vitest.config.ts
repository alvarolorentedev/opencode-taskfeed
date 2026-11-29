import os from "node:os"
import path from "node:path"
import { defineConfig } from "vitest/config"

export default defineConfig({
  cacheDir: path.join(os.tmpdir(), "taskfeed-vitest-cache"),
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
})
