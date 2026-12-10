import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import manifest from "../../../package.json"

const srcRoot = path.resolve(import.meta.dirname, "../..")

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) return entry === "__tests__" ? [] : sources(full)
    return full.endsWith(".ts") ? [full] : []
  })
}

describe("@xonava/adapters/opentelemetry isolation", () => {
  it("is the only place @opentelemetry/api is imported, so no other subpath can load it", () => {
    const offenders = sources(srcRoot).filter((file) => !file.startsWith(path.join(srcRoot, "opentelemetry") + path.sep)).filter((file) => readFileSync(file, "utf8").includes("@opentelemetry"))
    expect(offenders).toEqual([])
  })

  it("is not re-exported by the package root", () => {
    expect(readFileSync(path.join(srcRoot, "index.ts"), "utf8")).not.toMatch(/opentelemetry/i)
  })

  it("is an optional peer dependency pinned as an exact devDependency, with its own export", () => {
    expect(manifest.exports["./opentelemetry"]).toEqual({ types: "./dist/opentelemetry/index.d.ts", default: "./dist/opentelemetry/index.js" })
    expect(manifest.peerDependenciesMeta["@opentelemetry/api"]).toEqual({ optional: true })
    expect(manifest.peerDependencies["@opentelemetry/api"]).toBe("^1.9.0")
    expect(manifest.devDependencies["@opentelemetry/api"]).toMatch(/^1\.\d+\.\d+$/)
    expect(manifest.devDependencies["@opentelemetry/sdk-trace-base"]).toMatch(/^\d+\.\d+\.\d+$/)
    expect((manifest as unknown as { dependencies: Record<string, string> }).dependencies).not.toHaveProperty("@opentelemetry/api")
  })
})
