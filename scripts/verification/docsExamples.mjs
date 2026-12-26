// The guides for one domain on its own show complete programs. This compiles each and runs it in plain Node, and it must print
// exactly what its `console.log(...) // result` comments say. docsExamples.test.mjs does so in the workspace, and
// verifyStandaloneExamples.mjs in a directory where the packed packages are installed. The guides are the only copy of the code.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import ts from "typescript"

const root = fileURLToPath(new URL("../..", import.meta.url))

/** The guides, and how many programs each shows. */
export const GUIDES = { "use-one-domain.md": 14, "use-one-domain-with-a-database.md": 13, "permissions-on-their-own.md": 3 }

/** The `ts` blocks of a guide. One that starts with `// name.ts` is a file the others import, and shows no result. */
export function examplesOf(guide) {
  const blocks = [...guide.matchAll(/^```ts\n([\s\S]*?)^```/gm)].map(([, code]) => ({ code, file: /^\/\/ (\w+)\.ts\n/.exec(code)?.[1] }))
  return { programs: blocks.filter(({ file }) => file === undefined).map(({ code }) => code), files: blocks.filter(({ file }) => file !== undefined) }
}

export const promisedOutput = (code) => code.split("\n").filter((line) => /console\.log\(/.test(line) && / \/\/ /.test(line)).map((line) => line.slice(line.lastIndexOf(" // ") + 4))

/** Compiles and runs the programs of a guide in `directory`, from which `@xonava/*` must resolve. Returns how many ran. */
export async function runGuideExamples(name, directory) {
  const { programs, files } = examplesOf(await readFile(join(root, "docs/guides", name), "utf8"))
  assert.equal(programs.length, GUIDES[name], `${name} shows ${programs.length} programs`)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "package.json"), `{"type":"module"}\n`)
  const sources = [...files.map(({ file, code }) => [file, code]), ...programs.map((code, index) => [`example${index}`, code])]
  for (const [file, code] of sources) await writeFile(join(directory, `${file}.ts`), code)
  const program = ts.createProgram(sources.map(([file]) => join(directory, `${file}.ts`)), { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true, types: ["node"], typeRoots: [join(root, "node_modules/@types")] })
  const problems = ts.getPreEmitDiagnostics(program).map((item) => `${item.file?.fileName.slice(directory.length + 1) ?? ""}: ${ts.flattenDiagnosticMessageText(item.messageText, "\n")}`)
  assert.deepEqual(problems, [])
  for (const [file, code] of sources) await writeFile(join(directory, `${file}.js`), ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext } }).outputText)
  for (const [index, code] of programs.entries()) {
    const expected = promisedOutput(code)
    assert.ok(expected.length > 0, `example ${index} of ${name} shows no result`)
    const { stdout } = await promisify(execFile)(process.execPath, [join(directory, `example${index}.js`)], { timeout: 30_000, cwd: directory })
    assert.deepEqual(stdout.trimEnd().split("\n"), expected, `example ${index} of ${name}`)
  }
  return programs.length
}
