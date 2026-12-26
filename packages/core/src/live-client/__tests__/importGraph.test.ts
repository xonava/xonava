import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SOURCE = path.resolve(import.meta.dirname, "../..")

/** Every module a bundler would load for `entry`: imports that vanish with the types are left out, dynamic ones are not. */
function modulesOf(entry: string): { files: Set<string>; outside: Set<string>; code: string } {
  const files = new Set<string>(); const outside = new Set<string>(); const queue = [entry]; let code = ""
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file)) continue
    files.add(file)
    // Compiled as the build does it, so what is read is what is shipped.
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } })
    code += outputText
    for (const { fileName } of ts.preProcessFile(outputText, true, true).importedFiles) {
      if (!fileName.startsWith(".")) { outside.add(fileName); continue }
      const target = path.resolve(path.dirname(file), fileName.replace(/\.js$/, ""))
      queue.push([`${target}.ts`, path.join(target, "index.ts")].find((candidate) => ts.sys.fileExists(candidate)) ?? target)
    }
  }
  return { files, outside, code }
}

describe("the live client in a browser", () => {
  it("loads a few small modules and nothing of a server or of Node", () => {
    const { files, outside, code } = modulesOf(path.join(SOURCE, "live-client/index.ts"))
    expect([...outside]).toEqual([])
    expect([...files].map((file) => path.relative(SOURCE, file)).sort()).toEqual([
      "domain/errors.ts", "domain/settings.ts", "kernel/clock.ts", "live-client/index.ts", "live-client/liveClient.ts", "live/liveEntityTopics.ts", "live/liveProtocol.ts",
    ])
    expect(code).not.toMatch(/\bprocess\.|\bBuffer\b|\brequire\(/)
  })

  it("the walk sees what a server module pulls in", () => {
    expect(modulesOf(path.join(SOURCE, "live/index.ts")).files.size).toBeGreaterThan(20)
  })
})
