import { ConfigurationError } from "@xonava/core/domain"

/** One column the shipped Drizzle framework schema declares. */
export interface ExpectedFrameworkColumn {
  readonly name: string
  /** Drizzle's SQL type for the column (e.g. `bigint`, `varchar(255)`, `timestamp with time zone`). */
  readonly type: string
  readonly notNull: boolean
  readonly primaryKey: boolean
}

/** One table the shipped Drizzle framework schema declares. */
export interface ExpectedFrameworkTable {
  readonly name: string
  readonly columns: readonly ExpectedFrameworkColumn[]
}

/** One column as the live catalog reports it. */
export interface LiveFrameworkColumn {
  readonly type: string
  readonly notNull: boolean
  readonly primaryKey: boolean
}

/** Live columns by table name, then by column name. A table that is absent from the catalog is absent from the map. */
export type LiveFrameworkTables = ReadonlyMap<string, ReadonlyMap<string, LiveFrameworkColumn>>

/**
 * Compares the live catalog with the shipped schema and throws a ConfigurationError that lists table and column names only (never
 * types, defaults or values): missing tables, missing columns, columns whose type or nullability differ, and tables whose
 * primary key differs. Extra live tables and columns are not differences: applications add their own. `normalizeType` maps both
 * sides' type spellings to one form.
 */
export function assertFrameworkColumnsMatch(database: string, expected: readonly ExpectedFrameworkTable[], live: LiveFrameworkTables, normalizeType: (type: string) => string): void {
  const missingTables: string[] = []
  const missingColumns: string[] = []
  const typeDiffers: string[] = []
  const nullabilityDiffers: string[] = []
  const keyDiffers: string[] = []
  for (const table of expected) {
    const columns = live.get(table.name)
    if (columns === undefined) { missingTables.push(table.name); continue }
    for (const column of table.columns) {
      const found = columns.get(column.name)
      const label = `${table.name}.${column.name}`
      if (found === undefined) { missingColumns.push(label); continue }
      if (normalizeType(found.type) !== normalizeType(column.type)) typeDiffers.push(label)
      // A primary key column is NOT NULL whatever the declaration says, and SQLite does not report it.
      if (!column.primaryKey && !found.primaryKey && found.notNull !== column.notNull) nullabilityDiffers.push(label)
    }
    const wanted = table.columns.filter((column) => column.primaryKey).map((column) => column.name).sort()
    const actual = [...columns].filter(([, column]) => column.primaryKey).map(([name]) => name).sort()
    if (wanted.length !== actual.length || wanted.some((name, index) => name !== actual[index])) keyDiffers.push(table.name)
  }
  const parts = [
    missingTables.length > 0 ? `missing tables: ${missingTables.join(", ")}` : "",
    missingColumns.length > 0 ? `missing columns: ${missingColumns.join(", ")}` : "",
    typeDiffers.length > 0 ? `column types differ: ${typeDiffers.join(", ")}` : "",
    nullabilityDiffers.length > 0 ? `column nullability differs: ${nullabilityDiffers.join(", ")}` : "",
    keyDiffers.length > 0 ? `primary keys differ: ${keyDiffers.join(", ")}` : "",
  ].filter(Boolean)
  if (parts.length > 0) throw new ConfigurationError(`${database} framework schema differs from the shipped schema (${parts.join("; ")}). Fix: apply the reference migrations, or correct the datasource configuration.`)
}

/** Lower-cases, collapses whitespace, and drops the CHARACTER SET and COLLATE clauses of a SQL type (sizes are kept). */
export function baseSqlType(type: string): string {
  return String(type).toLowerCase().replace(/\s+/g, " ").replace(/ (character set|charset) \w+/g, "").replace(/ collate \w+/g, "").trim()
}
