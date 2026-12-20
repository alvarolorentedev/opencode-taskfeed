import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const gui = path.join(root, "gui")
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  version: string
  exports: Record<string, string>
  files: string[]
  scripts: Record<string, string>
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
}

function manifestValue(source: string, key: string): string | undefined {
  return new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "mu").exec(source)?.[1]
}

function runtimeSpecifiers(source: string): string[] {
  const withoutTypes = source
    .replace(/import\s+type\s+[\s\S]*?from\s+["'][^"']+["']\s*;?/gu, "")
    .replace(/export\s+type\s+[\s\S]*?from\s+["'][^"']+["']\s*;?/gu, "")
  const found = new Set<string>()
  for (const pattern of [/\b(?:from|import)\s*["']([^"']+)["']/gu, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu]) {
    for (const match of withoutTypes.matchAll(pattern)) {
      if (match[1]) found.add(match[1])
    }
  }
  return [...found]
}

describe("Psychoscript GUI package contract", () => {
  const manifest = readFileSync(path.join(gui, "plugin.toml"), "utf8")
  const schema = JSON.parse(
    readFileSync(path.join(root, "node_modules/@opencode/plugin/gui-experimental/plugin.schema.json"), "utf8"),
  ) as { properties: Record<string, { enum?: string[]; pattern?: string }>; required: string[] }

  it("declares Taskfeed's id, version and the supported 1.22 contract with minimal capabilities", () => {
    expect(manifestValue(manifest, "id")).toBe("taskfeed")
    expect(manifestValue(manifest, "name")).toBe("Taskfeed")
    expect(manifestValue(manifest, "version")).toBe(pkg.version)
    expect(manifestValue(manifest, "contract")).toBe("1.22")
    expect(manifestValue(manifest, "entry")).toBe("init.ts")
    expect(manifestValue(manifest, "app")).toBe("app.ts")
    expect(manifest).toMatch(/^#:schema\s+\.\.\/node_modules\/@opencode\/plugin\/gui-experimental\/plugin\.schema\.json$/mu)
    expect(/^capabilities\s*=\s*\[([^\]]*)\]/mu.exec(manifest)?.[1]).toBe('"server-rpc"')
    for (const required of schema.required) expect(manifestValue(manifest, required)).toBeTruthy()
    const contract = manifestValue(manifest, "contract")!
    expect(contract).toMatch(new RegExp(schema.properties.contract!.pattern!, "u"))
    expect(contract).toBe("1.22")
    expect(manifestValue(manifest, "id")!).toMatch(new RegExp(schema.properties.id!.pattern!, "u"))
    expect(manifestValue(manifest, "version")!).toMatch(new RegExp(schema.properties.version!.pattern!, "u"))
    const capabilities = schema.properties.capabilities as { items?: { enum?: string[] } } | undefined
    expect(capabilities?.items?.enum).toContain("server-rpc")
  })

  it("keeps the GUI folder and export native, packaged and free of the retired Electron bundle", () => {
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
    expect(pkg.files).toContain("gui")
    expect(pkg.scripts["build:gui"]).toBeUndefined()
    expect(pkg.scripts.build).not.toMatch(/build:gui|vite/u)
    expect(pkg.devDependencies.vite).toBeUndefined()
    expect(pkg.devDependencies["vite-plugin-solid"]).toBeUndefined()
    expect(Object.entries(pkg.exports).some(([key, value]) => key.includes("gui") && value.endsWith(".cjs"))).toBe(false)
    for (const legacy of ["src/gui.tsx", "src/gui/dashboard.tsx", "src/gui/actions.ts", "vite.gui.config.ts", "dist/gui-experimental.cjs"]) {
      expect(existsSync(path.join(root, legacy)), `${legacy} should be removed`).toBe(false)
    }
    for (const file of ["plugin.toml", "init.ts", "app.ts", "tsconfig.json"]) {
      expect(existsSync(path.join(gui, file)), `gui/${file} missing`).toBe(true)
    }
  })

  it("imports only host GUI modules and local GUI modules at runtime", () => {
    const hostModules = new Set(["@opencode/plugin", "@opencode/ui", "@rune/signal"])
    const files = readdirSync(gui).filter((name) => name.endsWith(".ts"))
    expect(files.length).toBeGreaterThan(5)
    for (const file of files) {
      const source = readFileSync(path.join(gui, file), "utf8")
      expect(source, `${file} uses legacy plugin GUI import`).not.toMatch(/@opencode\/plugin\/gui|@opencode\/client|solid-js|from\s+["']vite|from\s+["']zod/u)
      for (const specifier of runtimeSpecifiers(source)) {
        if (specifier.startsWith("./")) {
          const target = specifier.endsWith(".js")
            ? path.join(gui, `${specifier.slice(2, -3)}.ts`)
            : path.join(gui, specifier)
          expect(existsSync(target), `${file} imports missing module ${specifier}`).toBe(true)
        } else {
          expect(hostModules.has(specifier), `${file} imports unexpected runtime module ${specifier}`).toBe(true)
        }
      }
    }
  })
})
