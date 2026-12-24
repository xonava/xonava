import type { PlanDialect } from "./planReaders"

/**
 * What `xonava explain` may do with an application's declared statement text. The text is the application's own, but it still passes
 * through two gates before a database sees it: it must be one plain read, and anything printed about it has its literals removed.
 */

type TokenKind = "word" | "quoted" | "string" | "number" | "param" | "punct"
interface Token { readonly kind: TokenKind; readonly text: string; readonly start: number; readonly end: number }

/** A declared statement the command refuses to explain. The message names the reason and the Fix, and never the statement. */
export class UnsafeQueryError extends Error {
  constructor(message: string) { super(message); this.name = "UnsafeQueryError" }
}

function tokenize(sql: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]!
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === "-" && sql[i + 1] === "-") throw new UnsafeQueryError("The statement contains a comment, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
    if (ch === "/" && sql[i + 1] === "*") throw new UnsafeQueryError("The statement contains a comment, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
    if (ch === "#") throw new UnsafeQueryError("The statement contains a comment, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
    if (ch === "'" || ch === "\"" || ch === "`") {
      let j = i + 1
      for (;;) {
        if (j >= n) throw new UnsafeQueryError("The statement contains an unterminated quote, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
        if (sql[j] === ch) { if (sql[j + 1] === ch) { j += 2; continue } break }
        if (ch === "'" && sql[j] === "\\") { j += 2; continue }
        j += 1
      }
      tokens.push({ kind: ch === "'" ? "string" : "quoted", text: sql.slice(i + 1, j).replaceAll(ch + ch, ch), start: i, end: j + 1 })
      i = j + 1
      continue
    }
    if (ch === "$") {
      const tagged = /^\$([A-Za-z_]*)\$/.exec(sql.slice(i))
      if (tagged !== null) throw new UnsafeQueryError("The statement contains a dollar-quoted string, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
      const param = /^\$\d+/.exec(sql.slice(i))
      if (param !== null) { tokens.push({ kind: "param", text: param[0], start: i, end: i + param[0].length }); i += param[0].length; continue }
    }
    if (ch === "?") { tokens.push({ kind: "param", text: "?", start: i, end: i + 1 }); i += 1; continue }
    if (ch === ":" && /[A-Za-z_]/.test(sql[i + 1] ?? "")) { const named = /^:\w+/.exec(sql.slice(i))![0]; tokens.push({ kind: "param", text: named, start: i, end: i + named.length }); i += named.length; continue }
    const number = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(sql.slice(i))
    if (number !== null) { tokens.push({ kind: "number", text: number[0], start: i, end: i + number[0].length }); i += number[0].length; continue }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i))
    if (word !== null) { tokens.push({ kind: "word", text: word[0], start: i, end: i + word[0].length }); i += word[0].length; continue }
    const operator = /^(<=|>=|<>|!=|\|\||::|->>|->|[=<>(),.*;+\-/%])/.exec(sql.slice(i))
    if (operator !== null) { tokens.push({ kind: "punct", text: operator[0], start: i, end: i + operator[0].length }); i += operator[0].length; continue }
    throw new UnsafeQueryError("The statement contains a character the command does not read, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
  }
  return tokens
}

const FORBIDDEN = new Set(["insert", "update", "delete", "merge", "truncate", "drop", "alter", "create", "grant", "revoke", "copy", "call", "do", "execute", "into", "outfile", "dumpfile", "lock", "analyze", "explain", "vacuum", "set", "reset", "begin", "commit", "rollback", "pragma", "attach", "detach", "replace", "upsert", "load", "handler", "listen", "notify"])

/**
 * Refuses anything but one plain read: a single `SELECT` or `WITH ... SELECT`, without a word that writes, locks, creates, explains or
 * analyzes. It reads the statement the way a lexer does (words inside strings and quoted names do not count), and it errs on the side of
 * refusing: a column named `update` must be quoted. This is the first of two gates; the second is the read-only transaction the
 * inspector runs the `EXPLAIN` in.
 */
export function assertReadOnlyQuery(sql: string): void {
  if (typeof sql !== "string" || sql.trim() === "") throw new UnsafeQueryError("The statement is empty, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
  const tokens = tokenize(sql)
  const body = tokens[tokens.length - 1]?.text === ";" && tokens[tokens.length - 1]?.kind === "punct" ? tokens.slice(0, -1) : tokens
  if (body.some((token) => token.kind === "punct" && token.text === ";")) throw new UnsafeQueryError("The statement holds more than one statement, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
  const first = body[0]
  if (first?.kind !== "word" || !["select", "with"].includes(first.text.toLowerCase())) throw new UnsafeQueryError("The statement is not a SELECT or WITH statement, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
  const words = body.map((token) => token.kind === "word" ? token.text.toLowerCase() : "")
  for (const [index, word] of words.entries()) {
    if (FORBIDDEN.has(word)) throw new UnsafeQueryError(`The statement uses the word ${word.toUpperCase()}, which a read does not need, so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.`)
    if (word === "for" && ["update", "share", "no", "key"].includes(words[index + 1] ?? "")) throw new UnsafeQueryError("The statement locks rows (FOR UPDATE or FOR SHARE), so it was not sent to the database. Fix: declare one plain SELECT or WITH ... SELECT; explain never runs a write.")
  }
}

/** The statement with every string and number replaced by `?`: what a report may show without showing data. Parameters keep their placeholders. */
export function shapeOf(sql: string): string {
  let shaped = sql
  for (const token of tokenize(sql).reverse()) if (token.kind === "string" || token.kind === "number") shaped = `${shaped.slice(0, token.start)}?${shaped.slice(token.end)}`
  return shaped.replace(/\s+/g, " ").trim()
}

export interface IndexSuggestion {
  readonly table: string
  readonly columns: readonly string[]
  /** The columns the statement filters that table by, and the ones it orders by, as far as the index serves them. */
  readonly filterColumns: readonly string[]
  readonly orderColumns: readonly string[]
  /** The statement that creates it. */
  readonly statement: string
  readonly notes: readonly string[]
}

interface Scope { readonly tokens: Token[]; readonly refs: Map<string, string> }

function splitTop(tokens: readonly Token[], stop: (word: string) => boolean): { head: Token[]; byWord: Map<string, Token[]> } {
  // Depth-0 view: nested parentheses collapse to one opaque token so a clause is found at this level only.
  const byWord = new Map<string, Token[]>()
  const head: Token[] = []
  let current: Token[] = head
  let depth = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.kind === "punct" && token.text === "(") { depth += 1; if (depth === 1) { current.push({ kind: "punct", text: "(...)", start: token.start, end: token.end }); continue } }
    if (token.kind === "punct" && token.text === ")") { depth -= 1; continue }
    if (depth > 0) continue
    if (token.kind === "word" && stop(token.text.toLowerCase())) {
      const key = token.text.toLowerCase()
      const next = tokens[i + 1]
      const keyed = (key === "group" || key === "order") && next?.kind === "word" && next.text.toLowerCase() === "by" ? (i += 1, key) : key
      current = byWord.get(keyed) ?? []
      byWord.set(keyed, current)
      continue
    }
    current.push(token)
  }
  return { head, byWord }
}

const CLAUSES = (word: string): boolean => ["from", "where", "group", "order", "having", "limit", "offset", "join", "on", "union", "for", "returning"].includes(word)

/**
 * Without the parentheses that only group conditions (`WHERE (a = ? AND b = ?)`, as a query builder writes it): a group after WHERE or
 * AND with no OR, list or subquery of its own reads the same without them.
 */
function ungrouped(tokens: readonly Token[]): Token[] {
  const dropped = new Set<number>()
  for (let i = 1; i < tokens.length; i += 1) {
    const previous = tokens[i - 1]!
    if (tokens[i]!.kind !== "punct" || tokens[i]!.text !== "(" || !(dropped.has(i - 1) || ["where", "and"].includes(previous.kind === "word" ? previous.text.toLowerCase() : ""))) continue
    let depth = 0
    let plain = true
    let j = i
    for (; j < tokens.length; j += 1) {
      const { kind, text } = tokens[j]!
      if (kind === "punct" && text === "(") depth += 1
      else if (kind === "punct" && text === ")") { depth -= 1; if (depth === 0) break }
      else if (depth === 1 && ((kind === "punct" && text === ",") || (kind === "word" && ["or", "select"].includes(text.toLowerCase())))) plain = false
    }
    if (plain && j < tokens.length) { dropped.add(i); dropped.add(j) }
  }
  return tokens.filter((_token, index) => !dropped.has(index))
}

function scopesOf(tokens: readonly Token[]): Token[][] {
  const scopes: Token[][] = [[...tokens]]
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i]!.text === "(" && tokens[i]!.kind === "punct" && tokens[i + 1]!.kind === "word" && ["select", "with"].includes(tokens[i + 1]!.text.toLowerCase())) {
      let depth = 0
      let j = i
      for (; j < tokens.length; j += 1) { if (tokens[j]!.kind === "punct" && tokens[j]!.text === "(") depth += 1; if (tokens[j]!.kind === "punct" && tokens[j]!.text === ")") { depth -= 1; if (depth === 0) break } }
      scopes.push(...scopesOf(tokens.slice(i + 1, j)))
    }
  }
  return scopes
}

function refsOf(tokens: readonly Token[]): Map<string, string> {
  // Every `FROM` / `JOIN` / `,` operand at depth 0: `[schema.]table [AS] [alias]`.
  const refs = new Map<string, string>()
  let depth = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.kind === "punct" && token.text === "(") depth += 1
    if (token.kind === "punct" && token.text === ")") depth -= 1
    const word = token.text.toLowerCase()
    const updated = word === "update" && !["for", "do", "key"].includes(tokens[i - 1]?.text.toLowerCase() ?? "")
    if (depth !== 0 || token.kind !== "word" || !(updated || word === "from" || word === "join")) continue
    let j = i + 1
    for (;;) {
      let name = tokens[j]
      if (name === undefined || (name.kind !== "word" && name.kind !== "quoted") || (name.kind === "word" && CLAUSES(name.text.toLowerCase()))) break
      let table = name.text
      if (tokens[j + 1]?.text === "." && tokens[j + 1]!.kind === "punct") { name = tokens[j + 2]; table = name?.text ?? table; j += 2 }
      j += 1
      let alias = table
      if (tokens[j]?.kind === "word" && tokens[j]!.text.toLowerCase() === "as") j += 1
      const maybe = tokens[j]
      if (maybe !== undefined && (maybe.kind === "quoted" || (maybe.kind === "word" && !CLAUSES(maybe.text.toLowerCase()) && !["inner", "left", "right", "full", "cross", "natural", "using", "set"].includes(maybe.text.toLowerCase())))) { alias = maybe.text; j += 1 }
      refs.set(alias.toLowerCase(), table.toLowerCase())
      if (tokens[j]?.kind === "punct" && tokens[j]!.text === ",") { j += 1; continue }
      break
    }
  }
  return refs
}

function hash(text: string): string {
  let h = 5381
  for (const ch of text) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0
  return h.toString(16).padStart(8, "0")
}

function quoteFor(dialect: PlanDialect): (name: string) => string {
  return dialect === "mysql" ? (name) => `\`${name.replaceAll("`", "``")}\`` : (name) => `"${name.replaceAll("\"", "\"\"")}"`
}

/**
 * The index that would let `table` be read by the filters and the order of `sql`: equality columns first, then one range column, then
 * the `ORDER BY` columns when no range column stands between. It reads only the shape of the statement (column names and operators), so
 * it never needs a value. It returns `undefined` when the statement gives nothing to index (no filter on that table and no order).
 */
export function suggestIndex(dialect: PlanDialect, sql: string, table: string, schema?: string): IndexSuggestion | undefined {
  const tokens = tokenize(sql)
  const wanted = table.toLowerCase()
  const notes: string[] = []
  for (const scopeTokens of scopesOf(tokens)) {
    const refs = refsOf(scopeTokens)
    if (![...refs.values()].includes(wanted)) continue
    const scope: Scope = { tokens: scopeTokens, refs }
    const { byWord } = splitTop(ungrouped(scope.tokens), CLAUSES)
    const single = refs.size === 1
    const resolve = (parts: readonly Token[]): string | undefined => {
      const [first, dot, second] = parts
      if (first === undefined || (first.kind !== "word" && first.kind !== "quoted")) return undefined
      if (dot?.text === "." && second !== undefined && (second.kind === "word" || second.kind === "quoted")) return refs.get(first.text.toLowerCase()) === wanted ? second.text : undefined
      return single ? first.text : undefined
    }
    const equality: string[] = []
    let range: string | undefined
    const where = byWord.get("where") ?? []
    if (where.some((token) => token.kind === "word" && token.text.toLowerCase() === "or")) notes.push("the WHERE clause uses OR, which one index cannot serve as a whole: index each branch, or rewrite it as a UNION")
    else {
      const conjuncts: Token[][] = [[]]
      let between = false
      for (const token of where) {
        const word = token.kind === "word" ? token.text.toLowerCase() : ""
        if (word === "between") between = true
        if (word === "and") { if (between) { between = false; conjuncts[conjuncts.length - 1]!.push(token); continue } conjuncts.push([]); continue }
        conjuncts[conjuncts.length - 1]!.push(token)
      }
      for (const conjunct of conjuncts) {
        const named = conjunct[1]?.text === "." && conjunct[1]!.kind === "punct" ? 3 : 1
        const column = resolve(conjunct.slice(0, named))
        const operator = conjunct[named]
        if (column === undefined || operator === undefined) continue
        const opText = operator.text.toLowerCase()
        if (opText === "=" || opText === "in" || (opText === "is" && conjunct[named + 1]?.text.toLowerCase() === "null")) { if (!equality.includes(column)) equality.push(column) }
        else if (["<", ">", "<=", ">=", "between"].includes(opText)) { range ??= column }
        else if (opText === "like" || opText === "ilike") {
          const pattern = conjunct[named + 1]
          if (pattern?.kind === "string" && /^[%_]/.test(pattern.text)) notes.push(`${column} is matched with a leading wildcard, which no ordinary index serves: use the full-text index generator for this field`)
          else { range ??= column; notes.push(`${column} is matched by prefix: on PostgreSQL the index needs text_pattern_ops (see pgPrefixSearchIndexSql)`) }
        }
      }
    }
    const order: string[] = []
    const orderTokens = byWord.get("order") ?? []
    if (orderTokens.length > 0 && range === undefined) {
      const items: Token[][] = [[]]
      for (const token of orderTokens) { if (token.kind === "punct" && token.text === ",") items.push([]); else items[items.length - 1]!.push(token) }
      for (const item of items) {
        const named = item[1]?.text === "." && item[1]!.kind === "punct" ? 3 : 1
        const column = item[named]?.text === "(...)" ? undefined : resolve(item.slice(0, named))
        if (column === undefined) break
        const direction = item[named]?.text.toLowerCase() === "desc" ? " DESC" : ""
        if (!equality.includes(column)) order.push(`${column}${direction}`)
      }
    }
    const columns = [...equality, ...(range === undefined ? [] : [range]), ...order]
    if (columns.length === 0) continue
    const q = quoteFor(dialect)
    const bare = columns.map((column) => column.replace(/ DESC$/, ""))
    const base = `${table}_${bare.join("_")}_idx`
    const name = base.length <= 63 ? base : `${base.slice(0, 54)}_${hash(base).slice(0, 8)}`
    const target = schema === undefined ? q(table) : `${q(schema)}.${q(table)}`
    const list = columns.map((column) => (column.endsWith(" DESC") ? `${q(column.slice(0, -5))} DESC` : q(column))).join(", ")
    return { table, columns, filterColumns: [...equality, ...(range === undefined ? [] : [range])], orderColumns: order, statement: `CREATE INDEX ${q(name)} ON ${target} (${list});`, notes }
  }
  return undefined
}
