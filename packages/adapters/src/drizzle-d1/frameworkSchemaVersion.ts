import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core"
import { createSchemaGuard, type FrameworkStartupCheck, type SchemaGuard } from "@xonava/core/bootstrap"
import { assertDomainsApplied, FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, runNamedSchemaCheck, schemaCheckKey, tablesOfDomains, type FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
import { resolveFrameworkDomains } from "../drizzle-shared/frameworkDomains"
import { assertFrameworkColumnsMatch, baseSqlType, type ExpectedFrameworkTable, type LiveFrameworkColumn } from "../drizzle-shared/frameworkColumns"
import { createD1FrameworkSchema, D1_FRAMEWORK_MIGRATIONS, D1_FRAMEWORK_TABLES, type D1FrameworkSchemaOptions } from "./schema/frameworkSchema"

export { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY } from "../drizzle-shared/frameworkSchema"
export type { FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
export { FRAMEWORK_DOMAIN_DEPENDENCIES, FRAMEWORK_DOMAINS, resolveFrameworkDomains, type FrameworkDomain } from "../drizzle-shared/frameworkDomains"

export interface D1FrameworkSchemaVersionOptions extends FrameworkSchemaVersionOptions {
  /** Physical table name overrides, as given to `createD1FrameworkSchema` (only used with `columns: true`). */
  readonly tables?: D1FrameworkSchemaOptions["tables"]
}

/** The query surface the schema version check needs (a D1 database binding). */
export interface D1SchemaVersionDatabase { prepare(sql: string): { bind(...values: unknown[]): { all(): Promise<{ results?: unknown[] }> } } }

const rowsOf = async (database: D1SchemaVersionDatabase, sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> => ((await database.prepare(sql).bind(...values).all()).results ?? []) as Record<string, unknown>[]

/**
 * The migration ids recorded in the framework schema version table, or null when the table does not exist. This is the one reading
 * of "applied" that the schema check and `xonava migrate` share.
 */
export async function readD1FrameworkMigrations(database: D1SchemaVersionDatabase, options: Pick<D1FrameworkSchemaVersionOptions, "table"> = {}): Promise<readonly string[] | null> {
  const table = frameworkIdentifier("D1", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const found = await rowsOf(database, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)
  return found.length > 0 ? (await rowsOf(database, `SELECT migration_id FROM "${table}"`)).map((row) => String(row.migration_id)) : null
}

/**
 * Reads the framework schema version table and throws a ConfigurationError naming the domains whose migrations are not
 * recorded (`domains`, by default every one), or saying that the table itself is missing.
 */
export async function assertD1FrameworkSchemaVersion(database: D1SchemaVersionDatabase, options: D1FrameworkSchemaVersionOptions = {}): Promise<void> {
  const table = frameworkIdentifier("D1", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  assertDomainsApplied("D1", table, D1_FRAMEWORK_MIGRATIONS, resolveFrameworkDomains(options.domains), await readD1FrameworkMigrations(database, options))
  if (options.columns === true) await assertD1FrameworkSchemaColumns(database, options)
}

/**
 * Compares the live catalog (`pragma_table_info`) with the shipped Drizzle schema ({@link createD1FrameworkSchema}): every framework
 * table and column must exist with the same type, nullability and primary key. Throws a ConfigurationError that lists table and
 * column names only. Extra tables and columns are ignored.
 */
export async function assertD1FrameworkSchemaColumns(database: D1SchemaVersionDatabase, options: D1FrameworkSchemaVersionOptions = {}): Promise<void> {
  const version = frameworkIdentifier("D1", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const shipped = createD1FrameworkSchema({ tables: { ...options.tables, schemaVersion: version } })
  const expected = tablesOfDomains("d1", shipped, D1_FRAMEWORK_TABLES, resolveFrameworkDomains(options.domains)).map((table): ExpectedFrameworkTable => {
    const config = getTableConfig(table as SQLiteTable)
    const keys = new Set([...config.columns.filter((column) => column.primary), ...(config.primaryKeys[0]?.columns ?? [])].map((column) => column.name))
    return { name: config.name, columns: config.columns.map((column) => ({ name: column.name, type: column.getSQLType(), notNull: column.notNull, primaryKey: keys.has(column.name) })) }
  })
  const live = new Map<string, Map<string, LiveFrameworkColumn>>()
  for (const table of expected) {
    const rows = await rowsOf(database, `SELECT name, type, "notnull" AS not_null, pk FROM pragma_table_info('${frameworkIdentifier("D1", table.name, "table name")}')`)
    if (rows.length === 0) continue
    live.set(table.name, new Map(rows.map((row): [string, LiveFrameworkColumn] => [String(row.name), { type: String(row.type), notNull: Number(row.not_null) === 1, primaryKey: Number(row.pk) > 0 }])))
  }
  assertFrameworkColumnsMatch("D1", expected, live, baseSqlType)
}

/**
 * The startup check that satisfies the `framework-schema-version` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks`. It runs {@link assertD1FrameworkSchemaVersion}.
 */
export function createD1FrameworkSchemaCheck(database: D1SchemaVersionDatabase, options: D1FrameworkSchemaVersionOptions = {}): FrameworkStartupCheck {
  return { key: schemaCheckKey(options.datasourceKey), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertD1FrameworkSchemaVersion(database, options)) }
}

/**
 * A startup guard for `CRUD()` and the stores (their `schemaGuard` option), and, through its `startupCheck`, for readiness. It runs
 * {@link assertD1FrameworkSchemaVersion} before the first operation and remembers success: no query is added afterwards. A failed
 * check is not remembered, so every call fails closed until the schema is fixed.
 */
export function createD1SchemaGuard(database: D1SchemaVersionDatabase, options: D1FrameworkSchemaVersionOptions = {}): SchemaGuard {
  return createSchemaGuard({ ...(options.datasourceKey === undefined ? {} : { datasourceKey: options.datasourceKey }), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertD1FrameworkSchemaVersion(database, options)) })
}
