import { ConfigurationError } from "@xonava/core/domain"
import { lexSql, SqlLexError, type SqlToken } from "../query-monitor/lexer"

/** What the text of one statement says about how it must run. */
export interface StatementShape {
  /** The statement changes no row; it may run outside a write transaction. */
  readonly readOnly: boolean
  /** `EXPLAIN` or `EXPLAIN QUERY PLAN`. */
  readonly explains: boolean
  /** How many values it needs. libSQL binds NULL for a missing value and ignores a surplus one, so the count is checked here. */
  readonly parameters: number
}

const TRANSACTION_CONTROL = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"])
const CONNECTION_STATE = new Set(["ATTACH", "DETACH"])
const WRITE_WORDS = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE"])
/** The pragmas that only read the catalog. Any other one may change a connection, and the client picks a connection per call. */
const CATALOG_PRAGMAS = new Set(["TABLE_INFO", "TABLE_XINFO", "TABLE_LIST", "INDEX_LIST", "INDEX_INFO", "INDEX_XINFO", "FOREIGN_KEY_LIST", "FOREIGN_KEY_CHECK"])

function tokensOf(sql: string): readonly SqlToken[] {
  try {
    return lexSql(sql, { dialect: "sqlite" }).tokens
  } catch (error) {
    if (!(error instanceof SqlLexError)) throw error
    throw new ConfigurationError(`The libSQL adapter cannot read this statement (${error.reason}), so it cannot tell how to run it. Fix: correct the SQL text; every quote and comment must be closed.`)
  }
}

function parameterCount(tokens: readonly SqlToken[]): number {
  let highest = 0
  for (const token of tokens) {
    if (token.kind !== "param") continue
    if (!token.text.startsWith("?")) throw new ConfigurationError("Named parameters are not supported: bind() takes values by position. Fix: write ? or ?1, ?2 in the statement.")
    highest = token.text === "?" ? highest + 1 : Math.max(highest, Number(token.text.slice(1)))
  }
  return highest
}

/** `WITH ... SELECT` reads and `WITH ... INSERT` writes; `replace(...)` is a function, not a statement. */
const writesAfterWith = (tokens: readonly SqlToken[]): boolean =>
  tokens.some((token, i) => token.kind === "word" && WRITE_WORDS.has(token.text.toUpperCase()) && tokens[i + 1]?.text !== "(")

function analyse(sql: string): StatementShape {
  const all = tokensOf(sql)
  let end = all.length
  while (end > 0 && all[end - 1]!.text === ";") end -= 1
  const tokens = all.slice(0, end)
  const word = (i: number): string => (tokens[i]?.kind === "word" ? tokens[i]!.text.toUpperCase() : "")
  const first = word(0)
  if (first === "") throw new ConfigurationError("The statement is empty or does not start with a keyword. Fix: pass one SQL statement.")
  if (TRANSACTION_CONTROL.has(first)) throw new ConfigurationError(`${first} is not supported: the client may run the next statement on another connection. Fix: pass the statements to batch(), which commits all of them or none.`)
  if (CONNECTION_STATE.has(first)) throw new ConfigurationError(`${first} is not supported: it changes one connection, and the client picks a connection per call. Fix: open a client for the other database.`)
  const trigger = first === "CREATE" && (word(1) === "TRIGGER" || ((word(1) === "TEMP" || word(1) === "TEMPORARY") && word(2) === "TRIGGER")) && word(tokens.length - 1) === "END"
  if (!trigger && tokens.some((token) => token.kind === "punct" && token.text === ";")) throw new ConfigurationError("The text holds more than one statement, and libSQL would run only the first. Fix: prepare each statement and pass them to batch().")
  if (first === "PRAGMA" && (!CATALOG_PRAGMAS.has(word(1)) || tokens.some((token) => token.text === "="))) throw new ConfigurationError("This PRAGMA is not supported: it can change one connection, and the client picks a connection per call. Fix: set it when the database or the client is created; only the pragmas that read the catalog run here.")
  const readOnly = first === "SELECT" || first === "VALUES" || first === "EXPLAIN" || first === "PRAGMA" || (first === "WITH" && !writesAfterWith(tokens))
  return { readOnly, explains: first === "EXPLAIN", parameters: parameterCount(tokens) }
}

const MAX_REMEMBERED = 1_000
const remembered = new Map<string, StatementShape>()

/** The shape of a statement. Drizzle sends the same text for every call, so recent answers are kept (at most `MAX_REMEMBERED`). */
export function statementShape(sql: string): StatementShape {
  const known = remembered.get(sql)
  if (known !== undefined) return known
  const shape = analyse(sql)
  if (remembered.size >= MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!)
  remembered.set(sql, shape)
  return shape
}
