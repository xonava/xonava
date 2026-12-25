import { readdir, readFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import ts from "typescript"

/** Names that mark an exported interface as a call out of the framework. */
const PORT_NAME = /(?:Port|Store|Provider|Adapter|Sink|Backend|Writer|Reader|Publisher|Transport|Repository|Bus)$|^(?:SpanHandle|LiveTopic)$/
export const PORT_CLASSES = Object.freeze(["extra", "safety", "data"])

async function sources(directory) {
  const found = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...await sources(path))
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) found.push(path)
  }
  return found.sort()
}

const isFunctionType = (type) => type !== undefined && (ts.isFunctionTypeNode(type) || (ts.isParenthesizedTypeNode(type) && isFunctionType(type.type)))

/** Every exported port interface or alias of one source text: its own methods, and the ports it extends or stands for. */
export function portDeclarationsIn(source, file) {
  const declarations = []
  ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true).forEachChild((node) => {
    if (!ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)) return
    if (!PORT_NAME.test(node.name.text) || !node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return
    const inherits = new Set()
    const reference = (child) => {
      const name = ts.isTypeReferenceNode(child) ? child.typeName.getText() : ts.isExpressionWithTypeArguments(child) ? child.expression.getText() : undefined
      if (name !== undefined && PORT_NAME.test(name)) inherits.add(name)
      ts.forEachChild(child, reference)
    }
    for (const clause of node.heritageClauses ?? []) reference(clause)
    let members = []
    if (ts.isInterfaceDeclaration(node)) members = node.members
    else if (ts.isTypeLiteralNode(node.type)) members = node.type.members
    else reference(node.type)
    const methods = members.filter((member) => ts.isMethodSignature(member) || (ts.isPropertySignature(member) && isFunctionType(member.type))).map((member) => member.name.getText())
    declarations.push({ name: node.name.text, file, methods: [...new Set(methods)], inherits: [...inherits] })
  })
  return declarations
}

export async function portDeclarations(coreRoot) {
  const all = []
  for (const path of await sources(coreRoot)) all.push(...portDeclarationsIn(await readFile(path, "utf8"), relative(coreRoot, path).split(sep).join("/")))
  return all
}

const same = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())

/** Compares the declared ports with the committed table. Every method is classified once, and nothing stale stays. */
export function portClassFailures(declarations, table) {
  const failures = []
  const ports = table.ports ?? {}
  const seen = new Map()
  for (const port of declarations) {
    if (seen.has(port.name)) failures.push(`port ${port.name} is declared in ${seen.get(port.name)} and ${port.file}`)
    seen.set(port.name, port.file)
    const entry = Object.hasOwn(ports, port.name) ? ports[port.name] : undefined
    if (entry === undefined) { failures.push(`port ${port.name} (${port.file}) is not classified. Fix: add it to docs/governance/port-classes.json`); continue }
    if (entry.file !== port.file) failures.push(`port ${port.name} is declared in ${port.file}, not in ${entry.file}`)
    if (!same(entry.inherits ?? [], port.inherits)) failures.push(`port ${port.name} inherits [${port.inherits.join(", ")}], the table says [${(entry.inherits ?? []).join(", ")}]`)
    const classified = new Set()
    for (const group of entry.classes ?? []) {
      if (!PORT_CLASSES.includes(group.class)) failures.push(`port ${port.name} has the unknown class "${group.class}"`)
      if (typeof group.reason !== "string" || group.reason.trim().length < 10) failures.push(`port ${port.name} gives no reason for its class "${group.class}"`)
      for (const [setting, value] of Object.entries(group.when ?? {})) if (!PORT_CLASSES.includes(value)) failures.push(`port ${port.name} has the unknown class "${value}" for "${setting}"`)
      if (!Array.isArray(group.methods) || group.methods.length === 0) { failures.push(`port ${port.name} has a class "${group.class}" without methods`); continue }
      for (const method of group.methods) {
        if (classified.has(method)) failures.push(`port method ${port.name}.${method} is classified twice`)
        classified.add(method)
        if (!port.methods.includes(method)) failures.push(`port method ${port.name}.${method} is classified but no longer exists`)
      }
    }
    for (const method of port.methods) if (!classified.has(method)) failures.push(`port method ${port.name}.${method} is not classified`)
  }
  for (const name of Object.keys(ports)) if (!seen.has(name)) failures.push(`port ${name} is classified but no longer exists`)
  return failures
}
