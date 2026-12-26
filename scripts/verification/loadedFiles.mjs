// How many files Node loads when an application imports one part of the core, and why.
//   node scripts/verification/loadedFiles.mjs              every import with its count and budget
//   node scripts/verification/loadedFiles.mjs ./cache      each file the import loads, and the file that asked for it
//   node scripts/verification/loadedFiles.mjs --write      record the current counts as the budget (say why in the commit)
import ts from "typescript"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const BUDGET_FILE = "scripts/verification/loadedFilesBudget.json"

/** Relative specifiers of one module: `runtime` ones load a file, the rest are types and vanish from the output. */
export function relativeSpecifiers(source, path) {
  const found = []
  for (const statement of ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS).statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
    if (!statement.moduleSpecifier || !/^\.{1,2}\//.test(statement.moduleSpecifier.text) && !/^\.{1,2}$/.test(statement.moduleSpecifier.text)) continue
    // `import { type A } from "./a"` still loads ./a (verbatimModuleSyntax); only `import type` and `export type` do not.
    const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true : statement.isTypeOnly
    found.push({ specifier: statement.moduleSpecifier.text, runtime: !typeOnly })
  }
  return found
}

/** `sources` maps absolute paths to text. Returns the runtime graph, and the complete one with type imports. */
export function moduleGraph(sources) {
  const runtime = new Map(), complete = new Map()
  for (const [path, source] of sources) {
    const targets = relativeSpecifiers(source, path).flatMap(({ specifier, runtime }) => {
      const base = resolve(dirname(path), specifier.replace(/\.js$/, ""))
      const target = [`${base}.ts`, join(base, "index.ts"), base].find((candidate) => sources.has(candidate))
      return target ? [{ target, runtime }] : []
    })
    complete.set(path, targets.map(({ target }) => target))
    runtime.set(path, targets.filter((entry) => entry.runtime).map(({ target }) => target))
  }
  return { runtime, complete }
}

/** Every file loaded for `entry`, mapped to the file that first asked for it. */
export function loadedFiles(graph, entry) {
  const askedBy = new Map([[entry, undefined]])
  for (const path of askedBy.keys()) for (const next of graph.get(path) ?? []) if (!askedBy.has(next)) askedBy.set(next, path)
  return askedBy
}

export function budgetFailures(counts, budget) {
  const failures = []
  for (const [name, count] of Object.entries(counts)) {
    if (!Object.hasOwn(budget, name)) failures.push(`core import ${name} has no loaded-files budget: add it with "node scripts/verification/loadedFiles.mjs --write"`)
    else if (count > budget[name]) failures.push(`core import ${name} loads ${count} files, its budget is ${budget[name]}. See which file asks for each with "node scripts/verification/loadedFiles.mjs ${name}"; import the file that declares the name, or raise the budget with --write and say why`)
  }
  for (const name of Object.keys(budget)) if (!Object.hasOwn(counts, name)) failures.push(`the loaded-files budget names ${name}, which is not a core import`)
  return failures
}

/** A module may use an `index.ts` only inside its own folder; from another domain it takes the file it needs. */
export function indexImportFailures(graph, root) {
  const failures = []
  for (const [path, targets] of graph) for (const target of new Set(targets)) {
    // An index that imports nothing declares its names itself (entity/scalars).
    if (basename(target) !== "index.ts" || (graph.get(target) ?? []).length === 0 || target.startsWith(dirname(path) + sep)) continue
    failures.push(`${relative(root, path)} imports the whole of ${relative(root, dirname(target)) || "the core"}: import the file that declares the name`)
  }
  return failures
}

export async function coreSources(coreRoot) {
  const sources = new Map()
  for (const entry of await readdir(coreRoot, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (entry.isFile() && path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.includes(`${sep}__tests__${sep}`)) sources.set(path, await readFile(path, "utf8"))
  }
  return sources
}

export function publicEntries(manifest, coreRoot) {
  return Object.entries(manifest.exports).map(([name, target]) => [name, resolve(coreRoot, target.default.replace(/^\.\/dist\//, "").replace(/\.js$/, ".ts"))])
}

export function loadedCounts(graph, entries) {
  return Object.fromEntries(entries.map(([name, entry]) => [name, loadedFiles(graph, entry).size]))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("../..", import.meta.url))
  const coreRoot = join(root, "packages/core/src")
  const entries = publicEntries(JSON.parse(await readFile(join(root, "packages/core/package.json"), "utf8")), coreRoot)
  const { runtime } = moduleGraph(await coreSources(coreRoot))
  const counts = loadedCounts(runtime, entries)
  const asked = process.argv[2]
  if (asked === "--write") {
    await writeFile(join(root, BUDGET_FILE), `${JSON.stringify(Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a < b ? -1 : 1)), null, 2)}\n`)
  } else if (asked !== undefined) {
    const entry = entries.find(([name]) => name === asked)?.[1]
    if (!entry) throw new Error(`${asked} is not an import of @xonava/core; write it as in package.json, for example ./cache`)
    for (const [path, by] of loadedFiles(runtime, entry)) console.log(`${relative(coreRoot, path)}${by ? `  <-  ${relative(coreRoot, by)}` : ""}`)
  } else {
    const budget = JSON.parse(await readFile(join(root, BUDGET_FILE), "utf8"))
    for (const [name, count] of Object.entries(counts)) console.log(`${name}: ${count} (budget ${budget[name] ?? "none"})`)
  }
}
