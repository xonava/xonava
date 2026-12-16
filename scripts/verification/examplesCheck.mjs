// Checks for the runnable applications under examples/: they consume the packages exactly as an installed application would,
// they are never published, and the code in docs/guides/getting-started.md is the code in the examples. Pure functions here;
// verifyExamples.mjs reads the repository and examplesCheck.test.mjs proves each rule can fail.
import { builtinModules } from "node:module"
import { posix } from "node:path"
import ts from "typescript"

export const PACKAGE_NAMES = ["@xonava/core", "@xonava/adapters", "@xonava/testing"]
export const SHARED_FILES = ["src/authorization.ts", "src/session.ts", "src/completeTask.ts"]
export const REQUIRED_SCRIPTS = ["build:example", "typecheck:example", "test:example"]
export const EXAMPLE_SCOPE = "@xonava-examples/"

const BUILTINS = new Set(builtinModules)

/** The public entry points of a package: "." and "./sub" for every key of its `exports` map. */
export function publicEntries(packageJson) {
  return new Set(Object.keys(packageJson.exports ?? {}))
}

/** Every module specifier a source file loads: import, export-from, dynamic import and require with a literal. */
export function moduleSpecifiers(path, source) {
  const result = []
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      result.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) result.push(node.arguments[0].text)
      // createRequire(import.meta.url).resolve("@xonava/adapters") loads a package the same way an import does.
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve" && /^[@a-z]/.test(node.arguments[0].text)) result.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return result
}

/** String literals that reach into the repository's packages, such as "../../packages/adapters/dist". */
export function repositoryPathLiterals(path, source) {
  const found = []
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && /(^|[\\/])packages[\\/](core|adapters|testing)\b|node_modules[\\/]@xonava/.test(node.text)) found.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function packageNameOf(specifier) {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]
}

/**
 * Problems in one source file of an example.
 * `file` is relative to the example directory, `entries` maps each @xonava package to its public entry points,
 * `declared` is the set of dependencies the example's package.json lists.
 */
export function importProblems({ file, source, entries, declared }) {
  const problems = []
  for (const specifier of moduleSpecifiers(file, source)) {
    if (specifier.startsWith("node:")) continue
    if (specifier.startsWith(".")) {
      const resolved = posix.normalize(posix.join(posix.dirname(file), specifier))
      if (resolved === ".." || resolved.startsWith("../")) problems.push(`${file}: relative import "${specifier}" leaves the example`)
      continue
    }
    const name = packageNameOf(specifier)
    if (name.startsWith("@xonava/")) {
      const available = entries.get(name)
      if (!available) { problems.push(`${file}: "${specifier}" is not a package of this repository`); continue }
      const subpath = specifier === name ? "." : `./${specifier.slice(name.length + 1)}`
      if (!available.has(subpath)) problems.push(`${file}: "${specifier}" is not a public export of ${name}; an installed application cannot import it`)
      if (!declared.has(name)) problems.push(`${file}: imports ${name}, which package.json does not declare`)
      continue
    }
    if (BUILTINS.has(name)) { problems.push(`${file}: import Node's "${specifier}" as "node:${specifier}"`); continue }
    if (!declared.has(name)) problems.push(`${file}: imports "${name}", which package.json does not declare`)
  }
  for (const literal of repositoryPathLiterals(file, source)) problems.push(`${file}: reaches into the repository's packages with "${literal}"; use the public package exports`)
  return problems
}

/** Problems in one example's package.json and its place in the repository. */
export function manifestProblems({ directory, manifest, rootWorkspaces, changesetIgnore }) {
  const problems = []
  const where = `examples/${directory}/package.json`
  if (manifest.private !== true) problems.push(`${where}: must be "private": true so it can never be published`)
  if (typeof manifest.name !== "string" || !manifest.name.startsWith(EXAMPLE_SCOPE)) problems.push(`${where}: the name must start with ${EXAMPLE_SCOPE}`)
  for (const key of ["publishConfig", "files", "bin", "main", "exports"]) if (key in manifest) problems.push(`${where}: "${key}" has no place in an application that is not published`)
  for (const script of REQUIRED_SCRIPTS) if (typeof manifest.scripts?.[script] !== "string") problems.push(`${where}: missing script "${script}"`)
  for (const script of ["build", "typecheck", "test", "lint"]) if (script in (manifest.scripts ?? {})) problems.push(`${where}: script "${script}" would run inside the repository's own "npm run ${script} --workspaces"; name it "${script}:example"`)
  for (const section of ["dependencies", "devDependencies"]) {
    for (const [name, range] of Object.entries(manifest[section] ?? {})) {
      if (PACKAGE_NAMES.includes(name)) { if (range !== "*") problems.push(`${where}: ${name} must be "*" so the workspace link follows every release`) }
      else if (!/^\d+\.\d+\.\d+$/.test(range) && !(section === "devDependencies" && name === "vitest")) problems.push(`${where}: ${name} must be pinned to an exact version, not "${range}"`)
    }
  }
  if (!rootWorkspaces.includes(`examples/${directory}`)) problems.push(`package.json: workspaces must list examples/${directory}`)
  if (!changesetIgnore.some((pattern) => pattern === manifest.name || (pattern.endsWith("/*") && manifest.name?.startsWith(pattern.slice(0, -1))))) problems.push(`.changeset/config.json: "ignore" must cover ${manifest.name}`)
  return problems
}

/** The text between `// --8<-- name` and the next `// --8<-- end`, without the markers, dedented. */
export function extractRegion(source, name) {
  const lines = source.split("\n")
  const start = lines.findIndex((line) => line.trim() === `// --8<-- ${name}`)
  if (start < 0) return undefined
  const end = lines.findIndex((line, index) => index > start && line.trim() === "// --8<-- end")
  if (end < 0) return undefined
  const body = lines.slice(start + 1, end)
  const indent = Math.min(...body.filter((line) => line.trim() !== "").map((line) => line.length - line.trimStart().length), Infinity)
  return body.map((line) => line.slice(Number.isFinite(indent) ? Math.min(indent, line.length - line.trimStart().length) : 0)).join("\n")
}

const normalize = (text) => text.replace(/\s+$/gm, "").replace(/\n+$/, "").replace(/^\n+/, "")

const MARKER = /^<!--\s*example:\s*(\S+?)(?:#(\S+))?\s*-->$/
const INSTALL = /^<!--\s*install:\s*(\S+)\s+(dependencies|devDependencies)\s*-->$/

/**
 * The fenced code blocks of a guide, each with the marker line that precedes it (if any).
 * A marker is the last non-blank line before the fence.
 */
export function fencedBlocks(markdown) {
  const lines = markdown.split("\n")
  const blocks = []
  let previous = ""
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const fence = /^```(\S*)\s*$/.exec(line)
    if (fence) {
      const body = []
      let close = index + 1
      while (close < lines.length && !/^```\s*$/.test(lines[close])) body.push(lines[close++])
      blocks.push({ language: fence[1], marker: previous, body: body.join("\n"), line: index + 1 })
      index = close
      previous = ""
      continue
    }
    if (line.trim() !== "") previous = line.trim()
  }
  return blocks
}

/**
 * Problems in a guide: every `ts` block must be copied from an example (the marker names the file and the region), every
 * marked block must equal that source, and every install block must install the dependencies the example declares.
 * `readExample(path)` returns a file under examples/ or undefined; `manifestOf(directory)` returns its package.json.
 */
export function guideProblems({ guide, markdown, readExample, manifestOf }) {
  const problems = []
  for (const block of fencedBlocks(markdown)) {
    const where = `${guide}:${block.line}`
    const install = INSTALL.exec(block.marker)
    if (install) {
      const manifest = manifestOf(install[1])
      if (!manifest) { problems.push(`${where}: no example ${install[1]}`); continue }
      const names = Object.keys(manifest[install[2]] ?? {})
      const expected = `npm install ${install[2] === "devDependencies" ? "--save-dev " : ""}--save-exact ${names.join(" ")}`
      if (normalize(block.body) !== expected) problems.push(`${where}: the install command must be \`${expected}\` (the ${install[2]} of ${install[1]})`)
      continue
    }
    const marker = MARKER.exec(block.marker)
    if (!marker) {
      if (/^(ts|typescript|tsx|js|mjs|sql)$/.test(block.language)) problems.push(`${where}: a \`${block.language}\` block needs an <!-- example: <file>#<region> --> line above it; guide code is copied from the examples`)
      continue
    }
    const [, path, region] = marker
    const source = readExample(path)
    if (source === undefined) { problems.push(`${where}: examples/${path} does not exist`); continue }
    const expected = region === undefined ? source : extractRegion(source, region)
    if (expected === undefined) { problems.push(`${where}: examples/${path} has no region "${region}" (// --8<-- ${region} ... // --8<-- end)`); continue }
    if (normalize(block.body) !== normalize(expected)) problems.push(`${where}: the block differs from examples/${path}${region ? `#${region}` : ""}; copy it again`)
  }
  return problems
}

/** The files two examples must share byte for byte: the domain, authorization and operation do not depend on the database. */
export function sharedFileProblems({ readExample, directories }) {
  const problems = []
  for (const file of SHARED_FILES) {
    const contents = directories.map((directory) => readExample(`${directory}/${file}`))
    if (contents.some((content) => content === undefined)) problems.push(`${file}: missing from an example`)
    else if (new Set(contents).size !== 1) problems.push(`${file}: differs between ${directories.join(" and ")}; the same domain code runs on both databases`)
  }
  return problems
}
