import { readdir, readFile, writeFile } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

/** Why a number stays fixed. "range end" is the smallest or largest value of a setting: one
 * with a default names it in its range, for one without the entry names the setting after the reason. */
export const FIXED_KINDS = Object.freeze(["column width", "wire format", "algorithm", "security bound", "platform limit", "range end"])
export const SETTINGS_ROOTS = Object.freeze(["packages/core/src", "packages/adapters/src"])
const CONSTANT = /^[A-Z][A-Z0-9_]*$/
const RULES_TYPE = "SettingRules"

async function sources(directory) {
  const found = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...await sources(path))
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".generated.ts")) found.push(path)
  }
  return found.sort()
}

/** The text of the JSDoc before a node, on one line, without its tags. */
function docOf(node) {
  const doc = node.jsDoc?.at(-1)
  if (doc === undefined) return undefined
  const text = (typeof doc.comment === "string" ? doc.comment : ts.getTextOfJSDocComment(doc.comment)) ?? ""
  return text.replace(/\{@link ([^}]+)\}/g, "`$1`").replace(/\s+/g, " ").trim() || undefined
}

const unwrap = (node) => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression)
  : ts.isCallExpression(node) && node.expression.getText() === "Object.freeze" && node.arguments.length === 1 ? unwrap(node.arguments[0]) : node

/** Reads the settings of one source text: its constants, its rule objects, the properties a setting can name, and unnamed defaults. */
export function settingFactsIn(source, file) {
  const constants = new Map(), rules = new Map(), holders = [], unnamed = [], checked = []
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const line = (node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1

  const collect = (members, props, path) => {
    for (const member of members) {
      if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) continue
      const name = [...path, member.name.getText()].join(".")
      props.set(name, docOf(member))
      if (member.type && ts.isTypeLiteralNode(member.type)) collect(member.type.members, props, name.split("."))
    }
  }
  const collectType = (type, props) => {
    if (ts.isTypeLiteralNode(type)) collect(type.members, props, [])
    else if (ts.isIntersectionTypeNode(type)) for (const part of type.types) collectType(part, props)
  }
  const visit = (node) => {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      const props = new Map()
      if (ts.isInterfaceDeclaration(node)) collect(node.members, props, [])
      else collectType(node.type, props)
      const parents = (node.heritageClauses ?? []).flatMap((clause) => clause.types.map((type) => type.expression.getText()))
      holders.push({ name: node.name.text, file, props, parents })
    } else if (ts.isFunctionLike(node) && node.parameters.length > 0) {
      const named = node.name ?? (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent) ? node.parent.name : undefined)
      if (named !== undefined) {
        const props = new Map()
        for (const parameter of node.parameters) {
          if (ts.isIdentifier(parameter.name)) props.set(parameter.name.text, undefined)
          if (parameter.type !== undefined) collectType(parameter.type, props)
        }
        holders.push({ name: `${named.getText()}()`, file, props, parents: [] })
      }
    }
    const fallback = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ? [node.left, node.right]
      : ts.isBindingElement(node) && node.initializer !== undefined ? [node.propertyName ?? node.name, node.initializer] : undefined
    if (fallback !== undefined && !/status$/i.test(fallback[0].getText())) {
      const value = evaluate(fallback[1], () => undefined)
      if (value > 1) unnamed.push(`${file}:${line(node)} has the unnamed default ${fallback[1].getText()} for ${fallback[0].getText()}. Fix: name it DEFAULT_… and classify it in docs/governance/settings.json`)
    }
    // A range written where the setting is checked: `{ default: DEFAULT_X, min: 1, max: 100 }`.
    if (ts.isObjectLiteralExpression(node)) {
      const [standard, min, max] = ["default", "min", "max"].map((name) => property(node, name))
      if (standard && min && max && ts.isIdentifier(standard)) checked.push({ name: standard.text, min, max })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !CONSTANT.test(declaration.name.text) || declaration.initializer === undefined) continue
      const initializer = unwrap(declaration.initializer)
      if (declaration.type && ts.isTypeReferenceNode(declaration.type) && declaration.type.typeName.getText() === RULES_TYPE) rules.set(declaration.name.text, initializer)
      else constants.set(declaration.name.text, { node: initializer, doc: docOf(statement) })
    }
  }
  return { file, constants, rules, holders, unnamed, checked }
}

/** The number an expression of literals, constants and arithmetic stands for, or `undefined`. */
function evaluate(node, constant) {
  const expression = unwrap(node)
  if (ts.isNumericLiteral(expression)) return Number(expression.text)
  if (ts.isIdentifier(expression)) return constant(expression.text)
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) return constant(expression.expression.text, expression.name.text)
  if (!ts.isBinaryExpression(expression)) return undefined
  const left = evaluate(expression.left, constant), right = evaluate(expression.right, constant)
  if (left === undefined || right === undefined) return undefined
  switch (expression.operatorToken.kind) {
    case ts.SyntaxKind.AsteriskToken: return left * right
    case ts.SyntaxKind.AsteriskAsteriskToken: return left ** right
    case ts.SyntaxKind.PlusToken: return left + right
    case ts.SyntaxKind.MinusToken: return left - right
    case ts.SyntaxKind.SlashToken: return left / right
    default: return undefined
  }
}

const property = (node, name) => ts.isObjectLiteralExpression(node)
  ? node.properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText() === name)?.initializer : undefined

/** Resolves names across files: the constant of the same file, else of the same folder, else of the one other file that declares it. */
export function settingFacts(files) {
  const byFile = new Map(files.map((facts) => [facts.file, facts]))
  const find = (kind, file, name) => {
    if (byFile.get(file)?.[kind].has(name)) return { file, entry: byFile.get(file)[kind].get(name) }
    const others = files.filter((facts) => facts[kind].has(name)), folder = (path) => path.slice(0, path.lastIndexOf("/"))
    const near = others.filter((facts) => folder(facts.file) === folder(file)), one = near.length > 0 ? near : others
    return one.length === 1 ? { file: one[0].file, entry: one[0][kind].get(name) } : undefined
  }
  const numberOf = (file, node, depth = 0) => depth > 20 ? undefined : evaluate(node, (name, member) => {
    const found = find("constants", file, name)
    const target = found && (member === undefined ? found.entry.node : property(found.entry.node, member))
    return target && numberOf(found.file, target, depth + 1)
  })
  const constant = (file, name) => { const found = find("constants", file, name); return found && numberOf(found.file, found.entry.node) }
  const rulesOf = (file, node) => {
    const rules = {}
    for (const entry of node.properties) {
      if (ts.isSpreadAssignment(entry)) { const found = find("rules", file, entry.expression.getText()); Object.assign(rules, found && rulesOf(found.file, found.entry)); continue }
      const words = property(entry.initializer, "oneOf"), standard = property(entry.initializer, "default")
      rules[entry.name.getText()] = words
        ? { default: standard?.text, oneOf: (ts.isIdentifier(words) ? find("constants", file, words.text).entry.node : words).elements.map((word) => word.text) }
        : { default: standard && numberOf(file, standard), min: numberOf(file, property(entry.initializer, "min")), max: numberOf(file, property(entry.initializer, "max")) }
    }
    return rules
  }
  /** The defaults and limits of an object constant such as `DEFAULT_BACKOFF`, as `DEFAULT_BACKOFF.maxMs`. */
  const membersOf = (file, name, node) => !ts.isObjectLiteralExpression(node) ? [] : node.properties.flatMap((entry) => {
    const value = ts.isPropertyAssignment(entry) ? numberOf(file, entry.initializer) : undefined
    if (value === undefined || !(name.startsWith("DEFAULT_") || /^(max|min)[A-Z]|(Ms|Bytes)$/.test(entry.name.getText()))) return []
    return [{ file, name: `${name}.${entry.name.getText()}`, value, group: name }]
  })
  return {
    constants: files.flatMap((facts) => [...facts.constants].flatMap(([name, { node, doc }]) => { const value = constant(facts.file, name); return value === undefined ? membersOf(facts.file, name, node) : [{ file: facts.file, name, value, doc }] })),
    rules: files.flatMap((facts) => [...facts.rules].map(([name, node]) => ({ file: facts.file, name, rules: rulesOf(facts.file, node) }))),
    unnamed: files.flatMap((facts) => facts.unnamed),
    checked: files.flatMap(({ file, checked }) => checked.map(({ name, min, max }) => ({ file, name, min: numberOf(file, min), max: numberOf(file, max) }))),
    constant,
    /** The documentation of `Holder.property`, `null` when it has none, `undefined` when it does not exist. */
    property(setting, near) {
      const dot = setting.indexOf("."), name = setting.slice(0, dot), path = setting.slice(dot + 1)
      const named = files.flatMap((facts) => facts.holders).filter((holder) => holder.name === name).sort((a, b) => Number(b.file === near) - Number(a.file === near))
      const holders = named.filter((holder) => holder.props.has(path))
      if (holders.length > 0) return holders.map((holder) => holder.props.get(path)).find((doc) => doc !== undefined) ?? null
      return named.flatMap((holder) => holder.parents).map((parent) => this.property(`${parent}.${path}`, near)).find((doc) => doc !== undefined)
    },
  }
}

export async function readSettingFacts(repositoryRoot, skip = () => false) {
  const files = []
  for (const root of SETTINGS_ROOTS) for (const path of await sources(join(repositoryRoot, root))) {
    const file = relative(repositoryRoot, path).split(sep).join("/")
    if (!skip(file)) files.push(settingFactsIn(await readFile(path, "utf8"), file))
  }
  return settingFacts(files)
}

/** The entry of a constant. A number that a rule object uses has the entry `rules: LIVE_LIMIT_RULES`; an object may have one entry for all its numbers. */
const entryOf = (table, { file, name, group }) => table.constants[file]?.[name] ?? table.constants[file]?.[group]

const SETTING = /^([\w]+(?:\(\))?\.[\w.]+) (\w+)\.\.(\w*)$/
const NUMBER = /^[0-9][0-9_]*$/

/** Splits one entry: `default: CacheConfig.ttlMs 1..`, `ceiling: LiveLimits.maxX 1..MAX_X`, `format: algorithm; why`. */
export function parseEntry(entry) {
  const [, kind, rest] = /^(default|ceiling|format|rules): (.+)$/s.exec(entry) ?? []
  if (kind === undefined) return undefined
  if (kind === "rules") return { kind, name: rest }
  if (kind === "format") { const [reason, ...why] = rest.split("; "); return { kind, reason, why: why.join("; ") } }
  const settings = rest.split(", ").map((text) => SETTING.exec(text))
  return settings.includes(null) ? undefined : { kind, settings: settings.map(([, setting, min, max]) => ({ setting, min, max })) }
}

/** Every setting with its default and range, in the order of the places, for the check and for the reference. */
export function resolvedSettings(facts, table) {
  const rows = [], failures = []
  const bound = (file, text) => NUMBER.test(text) ? Number(text.replaceAll("_", "")) : facts.constant(file, text)
  for (const constant of facts.constants) {
    const parsed = parseEntry(entryOf(table, constant) ?? "")
    for (const { setting, min, max } of parsed?.settings ?? []) {
      const where = `${constant.file} ${constant.name}`
      const row = { setting, default: constant.value, min: bound(constant.file, min), max: max === "" ? undefined : bound(constant.file, max), about: facts.property(setting, constant.file) || constant.doc, exists: facts.property(setting, constant.file) !== undefined }
      if (!row.exists) failures.push(`${where} names the setting ${setting}, which does not exist`)
      if (row.min === undefined || (max !== "" && row.max === undefined)) failures.push(`${where} has a range for ${setting} that names no number`)
      else if (constant.value < row.min || constant.value > (row.max ?? Infinity)) failures.push(`${where} is ${constant.value}, outside the range ${row.min}..${row.max ?? ""} of ${setting}`)
      const limits = /(?:^|\.)max[A-Z]\w*$/.test(setting) && max !== ""
      if (limits !== (parsed.kind === "ceiling")) failures.push(`${where}: ${setting} ${limits ? "is a limit with a hard maximum, so its class is ceiling" : "is not a limit with a hard maximum, so its class is default"}`)
      for (const range of facts.checked) if (range.file === constant.file && range.name === constant.name && (range.min !== row.min || range.max !== row.max)) {
        failures.push(`${where} is checked against ${range.min}..${range.max}, but the range of ${setting} says ${min}..${max}`)
      }
      rows.push(row)
    }
  }
  for (const group of facts.rules) {
    const holder = table.rules[group.name]
    if (holder === undefined) { failures.push(`${group.file} ${group.name} has no holder. Fix: add it to "rules" in docs/governance/settings.json`); continue }
    for (const [name, rule] of Object.entries(group.rules)) {
      const setting = `${holder}.${name}`, about = facts.property(setting, group.file)
      if (about === undefined) failures.push(`${group.file} ${group.name} names the setting ${setting}, which does not exist`)
      if (!rule.oneOf && (rule.min === undefined || rule.max === undefined)) failures.push(`${group.file} ${group.name}.${name} has a range that cannot be read`)
      if (!rows.some((row) => row.setting === setting)) rows.push({ setting, ...rule, about, exists: about !== undefined })
    }
  }
  // The end of a range whose setting has no default: the setting is required, or off until it is set.
  for (const { file, name, value } of facts.constants) {
    const parsed = parseEntry(table.constants[file]?.[name] ?? "")
    if (parsed?.kind !== "format" || parsed.reason !== "range end" || parsed.why === "") continue
    for (const setting of parsed.why.split(", ")) {
      const about = facts.property(setting, file), known = rows.find((row) => row.setting === setting), end = name.startsWith("MIN_") ? { min: value } : { max: value }
      if (known === undefined) rows.push({ setting, ...end, about, exists: about !== undefined })
    }
  }
  for (const [setting, text] of Object.entries(table.others)) {
    const about = facts.property(setting, ""), [standard, range] = text.split("; ")
    if (about === undefined) failures.push(`"others" names the setting ${setting}, which does not exist`)
    if (range === undefined) failures.push(`"others" gives no default and range for ${setting}: write them as "default; range"`)
    if (rows.some((row) => row.setting === setting)) failures.push(`"others" repeats the setting ${setting}. Fix: remove it there`)
    rows.push({ setting, text: standard, rangeText: range, about, exists: about !== undefined })
  }
  for (const row of rows) {
    const holder = row.setting.slice(0, row.setting.indexOf("."))
    if (table.places[holder] === undefined) failures.push(`${row.setting}: "${holder}" has no place. Fix: say in "places" of docs/governance/settings.json where it is set`)
    const name = row.setting.slice(row.setting.lastIndexOf(".") + 1)
    row.about = withoutDefault(row.about ?? "")
    if (/^(See .*)?$/.test(row.about)) row.about = table.names[name] ?? ""
    if (row.exists && !row.about) failures.push(`${row.setting} has no description. Fix: write a JSDoc comment on the property, or add ${name} to "names" when it means the same everywhere`)
  }
  for (const name of Object.keys(table.names)) if (!rows.some((row) => row.setting.endsWith(`.${name}`))) failures.push(`the name "${name}" is described but no setting has it. Fix: remove it`)
  for (const holder of Object.keys(table.places)) if (!rows.some((row) => row.setting.startsWith(`${holder}.`))) failures.push(`the place "${holder}" has no setting. Fix: remove it`)
  return { rows, failures: [...new Set(failures)] }
}

/** Compares the numbers in the code with the committed table. Every number has one class, and nothing stale stays. */
export function settingFailures(facts, table) {
  const failures = [...facts.unnamed]
  const seen = new Set(), ends = new Set()
  for (const [file, entries] of Object.entries(table.constants)) for (const entry of Object.values(entries)) {
    for (const { min, max } of parseEntry(entry)?.settings ?? []) for (const end of [min, max]) if (end !== "" && !NUMBER.test(end)) ends.add(`${file} ${end}`).add(end)
  }
  for (const constant of facts.constants) {
    const { file, name, group } = constant, where = `${file} ${name}`, entry = entryOf(table, constant)
    seen.add(table.constants[file]?.[name] === undefined && group !== undefined ? `${file} ${group}` : where)
    if (entry === undefined) { failures.push(`${where} is not classified. Fix: add it to docs/governance/settings.json as default, ceiling or format`); continue }
    const parsed = parseEntry(entry)
    if (parsed === undefined) failures.push(`${where} has an entry that cannot be read: ${entry}`)
    else if (parsed.kind === "rules") {
      if (!facts.rules.some((rules) => rules.name === parsed.name)) failures.push(`${where} names the rules ${parsed.name}, which do not exist`)
    } else if (parsed.kind === "format") {
      if (!FIXED_KINDS.includes(parsed.reason)) failures.push(`${where} has the unknown reason "${parsed.reason}". Fix: start with one of ${FIXED_KINDS.join(", ")}`)
      else if (parsed.reason === "range end") {
        if (parsed.why === "") { if (!ends.has(name)) failures.push(`${where} is the end of no range. Fix: name it in the range of its setting, or name after "range end; " the setting it bounds`) }
        else for (const setting of parsed.why.split(", ")) if (facts.property(setting, file) === undefined) failures.push(`${where} bounds the setting ${setting}, which does not exist`)
      }
      else if (parsed.why.length < 10) failures.push(`${where} does not say why it is fixed`)
    }
  }
  for (const [file, entries] of Object.entries(table.constants)) for (const name of Object.keys(entries)) if (!seen.has(`${file} ${name}`)) failures.push(`${file} ${name} is classified but no longer exists`)
  for (const name of Object.keys(table.rules)) if (!facts.rules.some((group) => group.name === name)) failures.push(`the rules ${name} are listed but no longer exist`)
  return [...failures, ...resolvedSettings(facts, table).failures]
}

const grouped = (value) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ")
const UNITS = [["Ms", [[86_400_000, "d"], [3_600_000, "h"], [60_000, "min"], [1_000, "s"]]], ["Bytes", [[1_073_741_824, "GiB"], [1_048_576, "MiB"], [1_024, "KiB"]]]]
/** `60000` of a `…Ms` setting as `60 000 (1 min)`. */
function readable(name, value) {
  const units = UNITS.find(([suffix]) => name.toLowerCase().endsWith(suffix.toLowerCase()) || name.includes(`_${suffix.toUpperCase()}`))?.[1] ?? []
  const [size, unit] = units.find(([factor]) => value >= factor && value % factor === 0) ?? []
  return unit === undefined ? grouped(value) : `${grouped(value)} (${grouped(value / size)} ${unit})`
}
/** The table has a column for the default and the range, so the text does not repeat them. */
const withoutDefault = (text) => text.replace(/ ?\((?:[Dd]efaults?|\d)[^()]*\)/g, "").replace(/(?:^|(?<=[.;]) ?)(?:Defaults?|defaults) [^.;]*(?:\.(?=\s|$)|;|$)/g, "").replaceAll("|", "\\|").trim().replace(/[;:,]$/, ".").replace(/; (?=[A-Z])/g, ". ")

/** The tables of docs/reference/settings.md: the settings of each domain, and the numbers that stay fixed with their reasons. */
export function settingsReference(facts, table) {
  const { rows } = resolvedSettings(facts, table), lines = []
  const placeOf = (row) => table.places[row.setting.slice(0, row.setting.indexOf("."))]
  for (const domain of [...new Set(Object.values(table.places).map((place) => place.domain))]) {
    lines.push(`## ${domain}`, "", "| Setting | Default | Range | Set on | What it does |", "| --- | --- | --- | --- | --- |")
    for (const [holder, place] of Object.entries(table.places)) for (const row of place.domain === domain ? rows.filter((entry) => entry.setting.startsWith(`${holder}.`)) : []) {
      const name = row.setting.slice(row.setting.indexOf(".") + 1)
      const standard = row.text ?? (row.default === undefined ? "none" : row.oneOf ? `\`"${row.default}"\`` : readable(name, row.default))
      const range = row.rangeText ?? (row.oneOf ? row.oneOf.map((word) => `\`"${word}"\``).join(", ") : row.min === undefined ? `up to ${readable(name, row.max)}` : row.max === undefined ? `${readable(name, row.min)} or more` : `${grouped(row.min)} to ${readable(name, row.max)}`)
      lines.push(`| \`${name}\` | ${standard} | ${range} | ${placeOf(row).on} | ${row.about} |`)
    }
    lines.push("")
  }
  const fixed = new Map()
  for (const constant of facts.constants) {
    const parsed = parseEntry(entryOf(table, constant) ?? "")
    if (parsed?.kind !== "format" || parsed.reason === "range end") continue
    const why = `${parsed.reason} | ${parsed.why[0].toUpperCase()}${parsed.why.slice(1)}.`
    if (!fixed.has(why)) fixed.set(why, new Set())
    fixed.get(why).add(`\`${constant.name}\` ${readable(constant.name, constant.value)}`)
  }
  const guards = ["| Fixed number | Kind | Why it is fixed |", "| --- | --- | --- |"]
  for (const kind of FIXED_KINDS) for (const [why, names] of fixed) if (why.startsWith(`${kind} |`)) guards.push(`| ${[...names].join(", ")} | ${why} |`)
  return { settings: lines.join("\n").trimEnd(), guards: guards.join("\n") }
}

/** Puts the tables between the markers of the page. */
export function withReference(page, reference) {
  let text = page
  for (const [name, body] of Object.entries(reference)) {
    const start = `<!-- ${name}: written by scripts/verification/settings.mjs --write -->`, end = `<!-- ${name}: end -->`
    const from = text.indexOf(start), to = text.indexOf(end)
    if (from < 0 || to < from) throw new Error(`docs/reference/settings.md has no "${name}" markers`)
    text = `${text.slice(0, from + start.length)}\n\n${body}\n\n${text.slice(to)}`
  }
  return text
}

export const SETTINGS_TABLE = "docs/governance/settings.json"
export const SETTINGS_PAGE = "docs/reference/settings.md"

/** Everything the verify run checks: the classes, and that the page says what the code says. */
export async function checkSettings(repositoryRoot) {
  const facts = await readSettingFacts(repositoryRoot), table = JSON.parse(await readFile(join(repositoryRoot, SETTINGS_TABLE), "utf8"))
  const failures = settingFailures(facts, table)
  if (failures.length > 0) return failures
  const page = await readFile(join(repositoryRoot, SETTINGS_PAGE), "utf8")
  return withReference(page, settingsReference(facts, table)) === page ? [] : [`${SETTINGS_PAGE} does not say what the code says. Fix: run node scripts/verification/settings.mjs --write`]
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
  const root = fileURLToPath(new URL("../..", import.meta.url)), path = join(root, SETTINGS_PAGE)
  const facts = await readSettingFacts(root), table = JSON.parse(await readFile(join(root, SETTINGS_TABLE), "utf8"))
  const failures = settingFailures(facts, table)
  if (failures.length > 0) { console.error(failures.join("\n")); process.exitCode = 1 }
  else await writeFile(path, withReference(await readFile(path, "utf8"), settingsReference(facts, table)))
}
