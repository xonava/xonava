// The guides for one domain on its own show complete programs. Each is type-checked and run by plain Node against the built
// packages, and must print exactly what its `console.log(...) // result` comments say.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import ts from "typescript"

const root = fileURLToPath(new URL("../..", import.meta.url))
const GUIDES = { "use-one-domain.md": 14, "permissions-on-their-own.md": 3 }

const examplesOf = (guide) => [...guide.matchAll(/^```ts\n([\s\S]*?)^```/gm)].map(([, code]) => code)
const promised = (code) => code.split("\n").filter((line) => /console\.log\(/.test(line) && / \/\/ /.test(line)).map((line) => line.slice(line.lastIndexOf(" // ") + 4))

for (const [name, count] of Object.entries(GUIDES)) test(`the examples of ${name} compile, run and print what they say`, async () => {
  const examples = examplesOf(await readFile(join(root, "docs/guides", name), "utf8"))
  assert.equal(examples.length, count)
  // Inside the workspace, so that `@xonava/*` resolves as it does for an application that installed the packages.
  const directory = await mkdtemp(join(root, "packages/testing/.docs-examples-"))
  try {
    const files = await Promise.all(examples.map(async (code, index) => {
      const file = join(directory, `example${index}.mts`)
      await writeFile(file, code)
      return file
    }))
    const program = ts.createProgram(files, { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true, types: ["node"], typeRoots: [join(root, "node_modules/@types")] })
    const problems = ts.getPreEmitDiagnostics(program).map((item) => `${item.file?.fileName.slice(directory.length + 1) ?? ""}: ${ts.flattenDiagnosticMessageText(item.messageText, "\n")}`)
    assert.deepEqual(problems, [])
    for (const [index, code] of examples.entries()) {
      const expected = promised(code)
      assert.ok(expected.length > 0, `example ${index} of ${name} shows no result`)
      const script = join(directory, `example${index}.mjs`)
      await writeFile(script, ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext } }).outputText)
      const { stdout } = await promisify(execFile)(process.execPath, [script], { timeout: 30_000 })
      assert.deepEqual(stdout.trimEnd().split("\n"), expected, `example ${index} of ${name}`)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
