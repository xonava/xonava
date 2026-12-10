import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import manifest from "../../../package.json"

const srcRoot = path.resolve(import.meta.dirname, "../..")
const coreRoot = path.resolve(srcRoot, "../../core")

function sources(dir: string, skip: string[] = ["__tests__", "node_modules", "dist"]): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) return skip.includes(entry) ? [] : sources(full, skip)
    return full.endsWith(".ts") ? [full] : []
  })
}

describe("@xonava/adapters/openfeature isolation", () => {
  it("is the only place @openfeature is imported, so no other subpath can load it", () => {
    const offenders = sources(srcRoot).filter((file) => !file.startsWith(path.join(srcRoot, "openfeature") + path.sep)).filter((file) => readFileSync(file, "utf8").includes("@openfeature"))
    expect(offenders).toEqual([])
  })
  it("core never imports or declares OpenFeature", () => {
    expect(sources(path.join(coreRoot, "src")).filter((file) => /@openfeature/i.test(readFileSync(file, "utf8")))).toEqual([])
    const core = JSON.parse(readFileSync(path.join(coreRoot, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>
    for (const field of ["dependencies", "peerDependencies", "devDependencies", "optionalDependencies"]) expect(Object.keys(core[field] ?? {}).filter((name) => name.startsWith("@openfeature"))).toEqual([])
  })
  it("is not re-exported by the package root", () => {
    expect(readFileSync(path.join(srcRoot, "index.ts"), "utf8")).not.toMatch(/openfeature/i)
  })
  it("is an optional peer dependency pinned as an exact devDependency, with its own export", () => {
    expect(manifest.exports["./openfeature"]).toEqual({ types: "./dist/openfeature/index.d.ts", default: "./dist/openfeature/index.js" })
    expect(manifest.peerDependenciesMeta["@openfeature/server-sdk"]).toEqual({ optional: true })
    expect(manifest.peerDependencies["@openfeature/server-sdk"]).toBe("^1.23.0")
    expect(manifest.devDependencies["@openfeature/server-sdk"]).toMatch(/^1\.\d+\.\d+$/)
    expect(manifest.devDependencies["@openfeature/core"]).toMatch(/^1\.\d+\.\d+$/)
    expect((manifest as unknown as { dependencies: Record<string, string> }).dependencies).not.toHaveProperty("@openfeature/server-sdk")
  })
})
