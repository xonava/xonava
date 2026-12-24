import { lexSql, SqlLexError, type SqlDialect, type SqlToken } from "./lexer"

/** What a statement is recorded as when it cannot be read without doubt: never its text. */
export const UNPARSABLE_SHAPE = "unparsable"
export const MAX_SHAPE_LENGTH = 2000
/** A longer statement is not read at all (and recorded as unparsable), so one bulk statement cannot stall a request. */
export const MAX_STATEMENT_LENGTH = 262_144
const TRUNCATED = " …"

interface Item { readonly text: string; readonly gap: boolean; readonly value: boolean }

const lower = (token: SqlToken | undefined): string => token === undefined ? "" : token.kind === "word" || token.kind === "punct" ? token.text.toLowerCase() : ""

/**
 * SQLite reads `"x"` as a string when no column has that name, so a double-quoted token is kept only where the grammar allows a name and
 * no value: beside a dot, after FROM, JOIN, INTO, UPDATE, TABLE or AS, in an INSERT or ON CONFLICT column list, and as a SET target.
 * Everywhere else it is masked, also where it was a column.
 */
function sqliteNames(tokens: readonly SqlToken[]): Set<number> {
  const names = new Set<number>()
  const parens: { columns: boolean; query: boolean }[] = []
  let clause = ""
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const word = lower(token)
    if (word === "(") {
      let j = i - 1
      while (j >= 0 && (tokens[j]!.kind === "quoted" || tokens[j]!.kind === "word" || tokens[j]!.text === ".") && lower(tokens[j]) !== "into" && lower(tokens[j]) !== "values") j -= 1
      const following = lower(tokens[i + 1])
      parens.push({ columns: (j < i - 1 && lower(tokens[j]) === "into") || lower(tokens[i - 1]) === "conflict", query: following === "select" || following === "with" })
    } else if (word === ")") parens.pop()
    else if (parens.length === 0 && (word === "set" || word === "where" || word === "from" || word === "returning" || word === "values" || word === "select")) clause = word
    if (token.kind !== "quoted" || !token.text.startsWith("\"")) continue
    const previous = lower(tokens[i - 1])
    const next = lower(tokens[i + 1])
    const top = parens[parens.length - 1]
    const tablePosition = previous === "into" || previous === "update" || previous === "table" || previous === "join"
      || (previous === "from" && lower(tokens[i - 2]) !== "distinct" && (top === undefined || top.query))
    if (previous === "." || next === "." || tablePosition || previous === "as"
      || (top?.columns === true && (previous === "(" || previous === ","))
      || (next === "=" && parens.length === 0 && (previous === "set" || (previous === "," && clause === "set")))) names.add(i)
  }
  return names
}

function itemsOf(tokens: readonly SqlToken[], dialect: SqlDialect): Item[] {
  const names = dialect === "sqlite" ? sqliteNames(tokens) : undefined
  // A SET statement may give its value as a bare word, so every word after its `=` or `TO` is a value.
  const setStatement = lower(tokens[0]) === "set"
  let assigned = false
  return tokens.map((token, i): Item => {
    const value = token.kind === "string" || token.kind === "number" || token.kind === "param"
      || (names !== undefined && token.kind === "quoted" && token.text.startsWith("\"") && !names.has(i))
      || (assigned && (token.kind === "word" || token.kind === "quoted"))
    if (setStatement && (token.text === "=" || lower(token) === "to")) assigned = true
    return value ? { text: "?", gap: token.gap, value: true } : { text: token.text, gap: token.gap, value: false }
  })
}

const LIST_WORDS = new Set([",", "(", ")", "null", "true", "false", "default"])
const listPart = (item: Item): boolean => item.value || LIST_WORDS.has(item.text.toLowerCase())

/** The index of the bracket that closes the one at `open`, or -1. */
/** Each opening bracket's closing one, found in one pass so that a text of unclosed brackets costs no more than any other. */
function closings(items: readonly Item[]): Map<number, number> {
  const open: number[] = []
  const found = new Map<number, number>()
  for (let i = 0; i < items.length; i += 1) {
    const text = items[i]!.text
    if (text === "(" || text === "[") open.push(i)
    else if (text === ")" || text === "]") { const start = open.pop(); if (start !== undefined) found.set(start, i) }
  }
  return found
}

/** IN lists, ARRAY lists and VALUES rows of values only read the same whatever their length; further VALUES rows are dropped. */
function collapse(items: readonly Item[]): Item[] {
  const out: Item[] = []
  const closing = closings(items)
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    out.push(item)
    const word = item.text.toLowerCase()
    const next = items[i + 1]
    const list = (word === "in" || word === "values") ? next?.text === "(" : word === "array" && next?.text === "["
    if (!list) continue
    let end = closing.get(i + 1)
    if (end === undefined) continue
    let onlyValues = end > i + 2
    for (let j = i + 2; j < end && onlyValues; j += 1) onlyValues = listPart(items[j]!)
    if (onlyValues) out.push(next!, { text: "?+", gap: false, value: true }, { ...items[end]!, gap: false })
    else if (word === "values") { for (let j = i + 1; j <= end; j += 1) out.push(items[j]!) }
    else continue
    if (word === "values") while (items[end + 1]?.text === "," && items[end + 2]?.text === "(") { const row = closing.get(end + 2); if (row === undefined) break; end = row }
    i = end
  }
  return out
}

export interface SqlShape {
  /** The statement with every value written `?` (a list of values `?+`), comments removed and space collapsed. */
  readonly shape: string
  /** Cut at a token because it was longer than the limit. */
  readonly truncated: boolean
  /** PostgreSQL only: the statement uses the `?` JSON operator, which a shape cannot tell from a value. */
  readonly questionOperator: boolean
}

const UNPARSABLE: SqlShape = Object.freeze({ shape: UNPARSABLE_SHAPE, truncated: false, questionOperator: false })

/** The one normalisation of a statement. It never throws, and no literal of the text survives it. */
export function normaliseSql(sql: string, dialect: SqlDialect, maxLength: number = MAX_SHAPE_LENGTH): SqlShape {
  if (typeof sql !== "string" || sql.length > MAX_STATEMENT_LENGTH) return UNPARSABLE
  let tokens: readonly SqlToken[]
  try { tokens = lexSql(sql, { dialect }).tokens } catch (error) {
    if (error instanceof SqlLexError) return UNPARSABLE
    throw error
  }
  let items = collapse(itemsOf(tokens, dialect))
  while (items[items.length - 1]?.text === ";") items = items.slice(0, -1)
  if (items.length === 0) return UNPARSABLE
  const questionOperator = dialect === "postgres" && tokens.some((token) => token.kind === "punct" && token.text.includes("?"))
  let shape = ""
  let truncated = false
  for (const item of items) {
    const part = item.gap && shape !== "" ? ` ${item.text}` : item.text
    if (shape.length + part.length > maxLength) { truncated = true; break }
    shape += part
  }
  if (truncated) shape = shape === "" ? UNPARSABLE_SHAPE : `${shape}${TRUNCATED}`
  return { shape, truncated, questionOperator }
}

/** Words no plan needs: a shape that holds one is not planned. */
const FORBIDDEN_WORDS = new Set(["merge", "truncate", "drop", "alter", "create", "grant", "revoke", "copy", "call", "execute", "outfile", "dumpfile", "analyze", "explain", "vacuum", "reset", "begin", "commit", "rollback", "savepoint", "release", "pragma", "attach", "detach", "listen", "notify", "load", "handler", "prepare", "deallocate", "replace_into"])
/** Functions a planner may run while it plans, or that act on the server: a shape that calls one is not planned. */
const FORBIDDEN_CALLS = new Set(["sleep", "benchmark", "get_lock", "release_lock", "load_file", "load_extension", "pg_sleep", "pg_sleep_for", "pg_sleep_until", "set_config", "nextval", "setval", "dblink", "dblink_exec", "lo_import", "lo_export", "pg_read_file", "pg_read_binary_file", "pg_ls_dir", "pg_terminate_backend", "pg_cancel_backend", "pg_reload_conf", "pg_advisory_lock", "pg_advisory_xact_lock", "pg_try_advisory_lock", "master_pos_wait", "source_pos_wait"])
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const DML = new Set(["insert", "update", "delete"])

/**
 * Why a recorded shape is not one plain SELECT, UPDATE, DELETE or INSERT ... SELECT that reads a table, or `undefined` when it is.
 * The export writes only shapes this accepts and `xonava explain --from` refuses a file with any other, so a file is never trusted.
 * The reason never quotes the statement.
 */
export function unplannableReason(shape: string, dialect: SqlDialect): string | undefined {
  if (shape.length > MAX_STATEMENT_LENGTH) return "it is too long"
  if (shape === UNPARSABLE_SHAPE || shape.endsWith(TRUNCATED)) return "it was not recorded in full"
  // A shape is printed: a quoted name must not forge lines or move the cursor of a terminal.
  if (CONTROL_CHARACTERS.test(shape)) return "it holds a control character"
  let tokens: readonly SqlToken[]
  try {
    const lexed = lexSql(shape, { dialect, questionIsParam: true })
    if (lexed.comment) return "it holds a comment"
    tokens = lexed.tokens
  } catch { return "it cannot be tokenised" }
  if (tokens.some((token) => token.kind === "string" || token.kind === "number")) return "it holds a literal value"
  if (tokens.some((token) => token.kind === "punct" && token.text === ";")) return "it holds more than one statement"
  const first = lower(tokens[0])
  if (first !== "select" && first !== "with" && !DML.has(first)) return "it is not a SELECT, UPDATE, DELETE or INSERT ... SELECT"
  let depth = 0
  let verb: string | undefined
  let reads = false
  let selects = false
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const word = lower(token)
    if (word === "(") depth += 1
    else if (word === ")") depth -= 1
    const name = token.kind === "word" ? word : token.kind === "quoted" ? token.text.slice(1, -1).toLowerCase() : ""
    if (tokens[i + 1]?.text === "(" && FORBIDDEN_CALLS.has(name)) return "it calls a function that acts on the server"
    if (token.kind !== "word") continue
    if (FORBIDDEN_WORDS.has(word)) return "it uses a word a read does not need"
    if (word === "from") reads = true
    const previous = lower(tokens[i - 1])
    if (verb === undefined && depth === 0 && (word === "select" || DML.has(word))) { verb = word; continue }
    if (verb === "insert" && depth === 0 && word === "select") selects = true
    if (DML.has(word) && !(word === "update" && (previous === "for" || previous === "do" || previous === "key"))) return "it writes in more than one place"
    if (word === "into" && !(verb === "insert" && depth === 0 && ["insert", "ignore"].includes(previous))) return "it writes INTO somewhere"
    if (word === "set" && !(verb === "update" || previous === "update")) return "it changes a setting"
    if (word === "lock" && lower(tokens[i + 1]) !== "in") return "it takes a lock"
    if (word === "do" && previous !== "conflict" && lower(tokens[i + 1]) !== "update" && lower(tokens[i + 1]) !== "nothing") return "it runs a block"
  }
  if (verb === undefined || depth !== 0) return "it is not one complete statement"
  if (verb === "insert" && !selects) return "it is an INSERT with no SELECT to plan"
  if ((verb === "select" || verb === "insert") && !reads) return "it reads no table"
  return undefined
}
