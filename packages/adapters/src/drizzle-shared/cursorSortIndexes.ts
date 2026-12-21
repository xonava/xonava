import { getTableName, type AnyColumn, type Table } from "drizzle-orm"
import { ConfigurationError } from "@xonava/core/domain"
import { cursorSortKeyText, type PredicateCompilerOptions } from "./predicateCompiler"

/** An entity as `defineDrizzleEntity` returns it: the part {@link cursorSortIndexSql} reads. */
export interface CursorSortIndexEntity {
  readonly definition: { readonly name: string; readonly pagination?: { readonly strategy: string; readonly uniqueFields?: readonly string[] } | undefined }
  readonly table: Table
  readonly columnMap: Readonly<Record<string, AnyColumn>>
}

export interface CursorSortIndexOptions extends Pick<PredicateCompilerOptions, "mysqlBinaryCollation"> {
  /** The PostgreSQL schema (or MySQL database) holding the table; defaults to the schema the Drizzle table was declared in, if any. */
  readonly schema?: string
}

const MAX_IDENTIFIER = 63

function indexName(table: string, column: string): string {
  const name = `${table}_${column}_cursor_idx`
  if (name.length > MAX_IDENTIFIER) throw new ConfigurationError(`The cursor sort index name "${name}" is longer than ${MAX_IDENTIFIER} characters. Fix: shorten the table or column name.`)
  return name
}

/**
 * The statements that create the index a cursor page on a text sort key needs. A cursor page orders and compares character data by code
 * point (`COLLATE "C"` on PostgreSQL, `CONVERT ... COLLATE utf8mb4_0900_bin` on MySQL), and an index built under the column's own collation
 * cannot serve that order, so without these every page reads and sorts all rows the filter matches. One statement is returned per
 * character column among the entity's declared `pagination.uniqueFields` (the field a cursor ordering ends with); the expression is the one
 * the repository sorts by. Numbers, temporal values and uuids need nothing (their own index serves them), nor does D1 (SQLite compares
 * text by code point). An entity without cursor pagination returns no statements. Run the statements through your own migration tool;
 * the PostgreSQL ones are `IF NOT EXISTS`, MySQL has no such form for an index.
 */
function statements(dialect: "postgres" | "mysql", entity: CursorSortIndexEntity, options: CursorSortIndexOptions): string[] {
  const pagination = entity.definition.pagination
  if (pagination?.strategy !== "cursor") return []
  const tableName = getTableName(entity.table)
  const schema = options.schema ?? ((entity.table as unknown as Record<symbol, unknown>)[Symbol.for("drizzle:Schema")] as string | undefined)
  const quote = (name: string) => (dialect === "postgres" ? `"${name.replaceAll("\"", "\"\"")}"` : `\`${name.replaceAll("`", "``")}\``)
  const qualified = schema === undefined ? quote(tableName) : `${quote(schema)}.${quote(tableName)}`
  const result: string[] = []
  for (const field of new Set(pagination.uniqueFields ?? [])) {
    const column = entity.columnMap[field]
    if (column === undefined) throw new ConfigurationError(`Entity "${entity.definition.name}" declares cursor unique field "${field}", which is not a column of table "${tableName}". Fix: declare the name of a column.`)
    const key = cursorSortKeyText(column, { dialect, ...(options.mysqlBinaryCollation === undefined ? {} : { mysqlBinaryCollation: options.mysqlBinaryCollation }) })
    if (key === undefined) continue
    const name = quote(indexName(tableName, column.name))
    result.push(dialect === "postgres" ? `CREATE INDEX IF NOT EXISTS ${name} ON ${qualified} (${key});` : `CREATE INDEX ${name} ON ${qualified} (${key});`)
  }
  return result
}

/** {@link statements} for PostgreSQL. */
export const pgCursorSortIndexSql = (entity: CursorSortIndexEntity, options: Omit<CursorSortIndexOptions, "mysqlBinaryCollation"> = {}): string[] => statements("postgres", entity, options)
/** {@link statements} for MySQL (8.0.13 or later: the index is a functional key part). */
export const mysqlCursorSortIndexSql = (entity: CursorSortIndexEntity, options: CursorSortIndexOptions = {}): string[] => statements("mysql", entity, options)
