// Verifies the runnable examples under examples/ (see examplesCheck.mjs for the rules).
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { fencedBlocks, guideProblems, importProblems, manifestProblems, publicEntries, sharedFileProblems } from "./examplesCheck.mjs"

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const examplesRoot = join(root, "examples")
const GUIDE = "docs/guides/getting-started.md"
const SKIPPED = new Set(["node_modules", "dist", ".state", ".wrangler"])

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
const entries = new Map(["core", "adapters", "testing"].map((name) => [`@xonava/${name}`, publicEntries(readJson(join(root, "packages", name, "package.json")))]))
const rootManifest = readJson(join(root, "package.json"))
const changesetIgnore = readJson(join(root, ".changeset/config.json")).ignore ?? []
const directories = readdirSync(examplesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !SKIPPED.has(entry.name)).map((entry) => entry.name).sort()
const failures = []

if (directories.length === 0) failures.push("examples/ holds no example")

function* sourceFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIPPED.has(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) yield* sourceFiles(path)
    else if (/\.(ts|mts|mjs|js)$/.test(entry.name)) yield path
  }
}

for (const directory of directories) {
  const exampleRoot = join(examplesRoot, directory)
  const manifest = readJson(join(exampleRoot, "package.json"))
  failures.push(...manifestProblems({ directory, manifest, rootWorkspaces: rootManifest.workspaces, changesetIgnore }))
  const declared = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }))
  for (const path of sourceFiles(exampleRoot)) {
    failures.push(...importProblems({ file: relative(exampleRoot, path).split("\\").join("/"), source: readFileSync(path, "utf8"), entries, declared }).map((problem) => `examples/${directory}/${problem}`))
  }
  const tsconfig = readJson(join(exampleRoot, "tsconfig.json"))
  if (tsconfig.compilerOptions?.strict !== true) failures.push(`examples/${directory}/tsconfig.json: strict must be on`)
  if (tsconfig.extends !== undefined) failures.push(`examples/${directory}/tsconfig.json: must stand alone, as an installed application's does`)
}

const readExample = (path) => {
  const full = join(examplesRoot, path)
  return existsSync(full) ? readFileSync(full, "utf8") : undefined
}
failures.push(...sharedFileProblems({ readExample, directories }))
failures.push(...guideProblems({
  guide: GUIDE,
  markdown: readFileSync(join(root, GUIDE), "utf8"),
  readExample,
  manifestOf: (directory) => (existsSync(join(examplesRoot, directory, "package.json")) ? readJson(join(examplesRoot, directory, "package.json")) : undefined),
}))

if (failures.length > 0) {
  console.error(failures.map((failure) => `- ${failure}`).join("\n"))
  console.error(`examples verification failed: ${failures.length} problem(s)`)
  process.exit(1)
}
const blocks = fencedBlocks(readFileSync(join(root, GUIDE), "utf8")).filter((block) => block.marker.startsWith("<!--")).length
console.log(`examples verified: ${directories.length} examples, ${blocks} guide blocks copied from them`)
