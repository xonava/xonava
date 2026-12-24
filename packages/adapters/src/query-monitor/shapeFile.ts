import type { SqlDialect } from "./lexer"
import { MAX_STATEMENT_LENGTH, unplannableReason } from "./shape"

export const QUERY_SHAPES_FORMAT = "xonava.query-shapes"
export const QUERY_SHAPES_VERSION = 1
export const MAX_SHAPE_FILE_BYTES = 8 * 1024 * 1024
export const MAX_SHAPE_FILE_QUERIES = 10_000

export interface RecordedShape {
  readonly dialect: SqlDialect
  readonly scope: { readonly kind: "http" | "operation" | "job" | "unattributed"; readonly key: string }
  readonly shape: string
  readonly calls: number
  readonly errors: number
  readonly totalMs: number
  readonly maxMs: number
  readonly rows: number
}

export interface QueryShapeFile {
  readonly format: typeof QUERY_SHAPES_FORMAT
  readonly version: typeof QUERY_SHAPES_VERSION
  /** The monitor's threshold: `explain --from` plans the shapes that reached it. */
  readonly slowMs: number
  readonly queries: readonly RecordedShape[]
}

export class ShapeFileError extends Error {
  constructor(message: string) { super(message); this.name = "ShapeFileError" }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const DIALECTS: ReadonlySet<string> = new Set(["postgres", "mysql", "sqlite"])
const KINDS: ReadonlySet<string> = new Set(["http", "operation", "job", "unattributed"])
// A scope key is printed: no control character, so it cannot forge lines or move the cursor of a terminal.
const KEY = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]{1,200}$/
const NUMBERS = ["calls", "errors", "totalMs", "maxMs", "rows"] as const

/**
 * Reads an exported shape file. The file is treated as hostile: anything unknown, any statement that is not one plain plannable shape
 * and any unknown version refuses the whole file. No message quotes its content.
 */
export function parseShapeFile(text: string): QueryShapeFile {
  const refuse = (what: string): never => { throw new ShapeFileError(`The query shape file was refused: ${what}. Fix: pass a file written from monitor.exportShapes(), unchanged.`) }
  if (text.length > MAX_SHAPE_FILE_BYTES) refuse("it is too large")
  let value: unknown
  try { value = JSON.parse(text) } catch { refuse("it is not JSON") }
  if (!isRecord(value) || value.format !== QUERY_SHAPES_FORMAT) refuse("it is not a query shape file")
  const file = value as Record<string, unknown>
  if (file.version !== QUERY_SHAPES_VERSION) refuse(`it has an unknown version (this command reads version ${QUERY_SHAPES_VERSION})`)
  if (typeof file.slowMs !== "number" || !Number.isFinite(file.slowMs) || file.slowMs < 0) refuse("slowMs is not a number")
  if (!Array.isArray(file.queries) || file.queries.length > MAX_SHAPE_FILE_QUERIES) refuse("queries is not a list of a plausible size")
  const queries = (file.queries as unknown[]).map((entry, index): RecordedShape => {
    const where = `entry ${index + 1}`
    if (!isRecord(entry) || !isRecord(entry.scope)) return refuse(`${where} is not a query`)
    const { dialect, scope, shape } = entry as { dialect: unknown; scope: Record<string, unknown>; shape: unknown }
    if (typeof dialect !== "string" || !DIALECTS.has(dialect)) return refuse(`${where} has an unknown dialect`)
    if (typeof scope.kind !== "string" || !KINDS.has(scope.kind) || typeof scope.key !== "string" || !KEY.test(scope.key)) return refuse(`${where} has no valid route or operation`)
    if (typeof shape !== "string" || shape.length > MAX_STATEMENT_LENGTH) return refuse(`${where} has no statement shape`)
    const reason = unplannableReason(shape, dialect as SqlDialect)
    if (reason !== undefined) return refuse(`${where} is not a statement shape that can be planned (${reason})`)
    if (NUMBERS.some((name) => typeof entry[name] !== "number" || !Number.isFinite(entry[name]) || (entry[name] as number) < 0)) return refuse(`${where} has a count that is not a number`)
    return {
      dialect: dialect as SqlDialect, scope: { kind: scope.kind as RecordedShape["scope"]["kind"], key: scope.key }, shape,
      calls: entry.calls as number, errors: entry.errors as number, totalMs: entry.totalMs as number, maxMs: entry.maxMs as number, rows: entry.rows as number,
    }
  })
  return { format: QUERY_SHAPES_FORMAT, version: QUERY_SHAPES_VERSION, slowMs: file.slowMs as number, queries }
}
