/**
 * The one SQL tokenizer of the query monitor and of `xonava explain`. It reads a statement once, left to right (no backtracking), and
 * knows where each dialect puts a value, so that a shape can drop every one of them.
 */

export type SqlDialect = "postgres" | "mysql" | "sqlite"

export type SqlTokenKind = "word" | "quoted" | "string" | "number" | "param" | "punct"

export interface SqlToken {
  readonly kind: SqlTokenKind
  /** As written; for `string` and `quoted`, the whole literal with its quotes. */
  readonly text: string
  readonly start: number
  readonly end: number
  /** Whitespace or a comment stood before the token. */
  readonly gap: boolean
}

export interface SqlLexRules {
  readonly dialect: SqlDialect
  /** `?` is always a placeholder (a recorded shape writes one for every value); otherwise PostgreSQL reads it as an operator. */
  readonly questionIsParam?: boolean
}

export interface SqlLex {
  readonly tokens: readonly SqlToken[]
  /** At least one comment was dropped. */
  readonly comment: boolean
}

export type SqlLexFailure = "unterminated" | "ambiguous" | "character"

/** The text cannot be read without doubt, so nothing of it may be kept. The message never holds the statement. */
export class SqlLexError extends Error {
  constructor(readonly reason: SqlLexFailure) { super(`The statement cannot be tokenised (${reason})`); this.name = "SqlLexError" }
}

const SPACE = /[ \t\n\r\f\v]+/y
const WORD = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y
// Letters and digits that follow a digit belong to it (0x1F, 0b1, 1_000, 1e9, and a MySQL name that starts with a digit): all are masked.
const NUMBER = /(?:\d\w*(?:\.\w*)?|\.\d\w*)(?:(?<=[eE])[+-]\d+)?/y
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y
const NUMBERED = /\$\d+/y
const SQLITE_PARAM = /\?\d*|[:@$][A-Za-z0-9_]+/y
const OPERATOR = "=<>!+-*/%|&^~#@?:"
const PUNCT = "(),.;[]{}"

const at = (pattern: RegExp, sql: string, index: number): string | undefined => {
  pattern.lastIndex = index
  return pattern.exec(sql)?.[0]
}

/**
 * The end (exclusive) of a quoted run that opens at `open`. A doubled quote stands for one quote. With `escapes`, a backslash takes the
 * next character; without, a quote that follows an odd number of backslashes is ambiguous (the server's mode decides whether it closes
 * the literal), so the statement is refused.
 */
function quotedEnd(sql: string, open: number, close: string, escapes: boolean, strictBackslash: boolean): number {
  let backslashes = 0
  for (let i = open + 1; i < sql.length; i += 1) {
    const ch = sql[i]!
    if (ch === "\\") {
      if (escapes) { i += 1; continue }
      backslashes += 1
      continue
    }
    if (ch === close) {
      if (strictBackslash && backslashes % 2 === 1) throw new SqlLexError("ambiguous")
      if (sql[i + 1] === close) { i += 1; backslashes = 0; continue }
      return i + 1
    }
    backslashes = 0
  }
  throw new SqlLexError("unterminated")
}

/** The end of a `/* ... *\/` comment. PostgreSQL nests them; SQLite ends an unclosed one at the end of the text. */
function blockCommentEnd(sql: string, open: number, dialect: SqlDialect): number {
  let depth = 1
  for (let i = open + 2; i < sql.length; i += 1) {
    if (sql[i] === "*" && sql[i + 1] === "/") { depth -= 1; i += 1; if (depth === 0) return i + 1 }
    else if (dialect === "postgres" && sql[i] === "/" && sql[i + 1] === "*") { depth += 1; i += 1 }
  }
  if (dialect === "sqlite") return sql.length
  throw new SqlLexError("unterminated")
}

function lineEnd(sql: string, from: number): number {
  let i = from
  while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i += 1
  return i
}

/** Where a comment that starts at `i` ends, or `undefined` when none starts there. */
function commentEnd(sql: string, i: number, dialect: SqlDialect): number | undefined {
  const ch = sql[i]
  const next = sql[i + 1]
  // MySQL reads `--` as a comment only before a space or a control character; `a--1` is a subtraction there.
  if (ch === "-" && next === "-" && (dialect !== "mysql" || i + 2 >= sql.length || sql.charCodeAt(i + 2) <= 32)) return lineEnd(sql, i)
  if (ch === "#" && dialect === "mysql") return lineEnd(sql, i)
  if (ch === "/" && next === "*") {
    // MySQL runs the text of `/*! ... */`, where a `*/` inside a string does not end it.
    if (dialect === "mysql" && sql[i + 2] === "!") throw new SqlLexError("ambiguous")
    return blockCommentEnd(sql, i, dialect)
  }
  return undefined
}

export function lexSql(sql: string, rules: SqlLexRules): SqlLex {
  const { dialect } = rules
  const tokens: SqlToken[] = []
  let comment = false
  let gap = false
  let i = 0
  const push = (kind: SqlTokenKind, end: number): void => {
    tokens.push({ kind, text: sql.slice(i, end), start: i, end, gap })
    gap = false
    i = end
  }
  while (i < sql.length) {
    const ch = sql[i]!
    const space = at(SPACE, sql, i)
    if (space !== undefined) { gap = true; i += space.length; continue }
    const skip = commentEnd(sql, i, dialect)
    if (skip !== undefined) { comment = true; gap = true; i = skip; continue }
    // The framework's own `LIKE $1 ESCAPE '\'` on PostgreSQL. Only here is a lone backslash read as the whole literal: under the old
    // backslash mode this statement is a syntax error, so no server that runs it reads it another way.
    if (dialect === "postgres" && sql.startsWith("'\\'", i) && sql[i + 3] !== "'" && tokens[tokens.length - 1]?.text.toUpperCase() === "ESCAPE") { push("string", i + 3); continue }
    if (ch === "'") { push("string", quotedEnd(sql, i, "'", false, dialect !== "sqlite")); continue }
    if (ch === "\"") {
      if (dialect === "mysql") push("string", quotedEnd(sql, i, "\"", false, true))
      else push("quoted", quotedEnd(sql, i, "\"", false, false))
      continue
    }
    if (ch === "`" && dialect !== "postgres") { push("quoted", quotedEnd(sql, i, "`", false, false)); continue }
    if (ch === "[" && dialect === "sqlite") { push("quoted", quotedEnd(sql, i, "]", false, false)); continue }
    // Prefixed literals: E'..' (backslash escapes), B'..', X'..', N'..' and U&'..'.
    const second = sql[i + 1]
    if (second === "'" && "eEbBxXnN".includes(ch)) {
      const escapes = dialect === "postgres" && (ch === "e" || ch === "E")
      push("string", quotedEnd(sql, i + 1, "'", escapes, !escapes && dialect !== "sqlite"))
      continue
    }
    if (dialect === "postgres" && (ch === "u" || ch === "U") && second === "&" && sql[i + 2] === "'") { push("string", quotedEnd(sql, i + 2, "'", false, true)); continue }
    if (ch === "$" && dialect === "postgres") {
      const numbered = at(NUMBERED, sql, i)
      if (numbered !== undefined) { push("param", i + numbered.length); continue }
      const tag = at(DOLLAR_TAG, sql, i)
      if (tag === undefined) throw new SqlLexError("character")
      const close = sql.indexOf(tag, i + tag.length)
      if (close === -1) throw new SqlLexError("unterminated")
      push("string", close + tag.length)
      continue
    }
    if (dialect === "sqlite" && (ch === "?" || ch === ":" || ch === "@" || ch === "$")) {
      const param = at(SQLITE_PARAM, sql, i)
      if (param !== undefined) { push("param", i + param.length); continue }
    }
    if (ch === "?" && (dialect === "mysql" || rules.questionIsParam === true)) { push("param", i + 1); continue }
    const number = at(NUMBER, sql, i)
    if (number !== undefined) { push("number", i + number.length); continue }
    const word = at(WORD, sql, i)
    if (word !== undefined) { push("word", i + word.length); continue }
    if (PUNCT.includes(ch)) { push("punct", i + 1); continue }
    if (OPERATOR.includes(ch)) {
      let end = i + 1
      while (end < sql.length && OPERATOR.includes(sql[end]!) && !(sql[end] === "?" && (dialect !== "postgres" || rules.questionIsParam === true)) && commentEnd(sql, end, dialect) === undefined) end += 1
      push("punct", end)
      continue
    }
    throw new SqlLexError("character")
  }
  return { tokens, comment }
}
