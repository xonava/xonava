import { getTableConfig, type MySqlTable } from "drizzle-orm/mysql-core"
import { createSchemaGuard, type FrameworkStartupCheck, type SchemaGuard } from "@xonava/core/bootstrap"
import { assertDomainsApplied, FRAMEWORK_SCHEMA_VERSION_TABLE, runNamedSchemaCheck, schemaCheckKey, tablesOfDomains, type FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
import { resolveFrameworkDomains } from "../drizzle-shared/frameworkDomains"
import { assertFrameworkColumnsMatch, baseSqlType, type ExpectedFrameworkTable, type LiveFrameworkColumn } from "../drizzle-shared/frameworkColumns"
import { mysqlIdentifier, mysqlQualifiedTable } from "./mysqlIdentifiers"
import { createMySqlFrameworkSchema, MYSQL_FRAMEWORK_MIGRATIONS, MYSQL_FRAMEWORK_TABLES, type MySqlFrameworkSchemaOptions } from "./schema/frameworkSchema"

export { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY } from "../drizzle-shared/frameworkSchema"
export type { FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
export { FRAMEWORK_DOMAIN_DEPENDENCIES, FRAMEWORK_DOMAINS, resolveFrameworkDomains, type FrameworkDomain } from "../drizzle-shared/frameworkDomains"

/** The query surface the schema version check needs (a `mysql2/promise` Pool, PoolConnection or Connection). */
export interface MySqlSchemaVersionClient { query(sql: string, values?: unknown[]): Promise<unknown> }

export interface MySqlFrameworkSchemaVersionOptions extends FrameworkSchemaVersionOptions {
  /** Database (MySQL schema) holding the version table (default: the connection's current database). */
  readonly database?: string
  /** Physical table name overrides, as given to `createMySqlFrameworkSchema` (only used with `columns: true`). */
  readonly tables?: MySqlFrameworkSchemaOptions["tables"]
}

const rowsOf = (result: unknown): Record<string, unknown>[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as Record<string, unknown>[]

/**
 * The migration ids recorded in the framework schema version table, or null when the table does not exist. This is the one reading
 * of "applied" that the schema check and `xonava migrate` share.
 */
export async function readMySqlFrameworkMigrations(client: MySqlSchemaVersionClient, options: Pick<MySqlFrameworkSchemaVersionOptions, "database" | "table"> = {}): Promise<readonly string[] | null> {
  const database = options.database === undefined ? undefined : mysqlIdentifier(options.database, "database name")
  const table = mysqlIdentifier(options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const found = rowsOf(await client.query("SELECT 1 AS present FROM information_schema.TABLES WHERE TABLE_SCHEMA=COALESCE(?,DATABASE()) AND TABLE_NAME=?", [database ?? null, table]))
  return found.length > 0 ? rowsOf(await client.query(`SELECT migration_id FROM ${mysqlQualifiedTable(table, database)}`)).map((row) => String(row.migration_id)) : null
}

/**
 * Reads the framework schema version table and throws a ConfigurationError naming the domains whose migrations are not
 * recorded (`domains`, by default every one), or saying that the table itself is missing.
 */
export async function assertMySqlFrameworkSchemaVersion(client: MySqlSchemaVersionClient, options: MySqlFrameworkSchemaVersionOptions = {}): Promise<void> {
  const database = options.database === undefined ? undefined : mysqlIdentifier(options.database, "database name")
  const table = mysqlIdentifier(options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  assertDomainsApplied("MySQL", database === undefined ? table : `${database}.${table}`, MYSQL_FRAMEWORK_MIGRATIONS, resolveFrameworkDomains(options.domains), await readMySqlFrameworkMigrations(client, options))
  if (options.columns === true) await assertMySqlFrameworkSchemaColumns(client, options)
}

const MYSQL_TYPE_ALIASES: Readonly<Record<string, string>> = { boolean: "tinyint(1)", bool: "tinyint(1)", integer: "int", "integer unsigned": "int unsigned" }
const normalizeMySqlType = (type: string): string => { const base = baseSqlType(type); return MYSQL_TYPE_ALIASES[base] ?? base }

/**
 * Compares the live catalog (information_schema) with the shipped Drizzle schema ({@link createMySqlFrameworkSchema}): every
 * framework table and column must exist with the same type, nullability and primary key. Throws a ConfigurationError that lists
 * table and column names only. Extra tables and columns are ignored.
 */
export async function assertMySqlFrameworkSchemaColumns(client: MySqlSchemaVersionClient, options: MySqlFrameworkSchemaVersionOptions = {}): Promise<void> {
  const database = options.database === undefined ? undefined : mysqlIdentifier(options.database, "database name")
  const version = mysqlIdentifier(options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const shipped = createMySqlFrameworkSchema({ ...(database === undefined ? {} : { database }), tables: { ...options.tables, schemaVersion: version } })
  const expected = tablesOfDomains("mysql", shipped, MYSQL_FRAMEWORK_TABLES, resolveFrameworkDomains(options.domains)).map((table): ExpectedFrameworkTable => {
    const config = getTableConfig(table as MySqlTable)
    const keys = new Set([...config.columns.filter((column) => column.primary), ...(config.primaryKeys[0]?.columns ?? [])].map((column) => column.name))
    return { name: config.name, columns: config.columns.map((column) => ({ name: column.name, type: column.getSQLType(), notNull: column.notNull, primaryKey: keys.has(column.name) })) }
  })
  const live = new Map<string, Map<string, LiveFrameworkColumn>>()
  const rows = rowsOf(await client.query("SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type, IS_NULLABLE AS is_nullable, COLUMN_KEY AS column_key FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=COALESCE(?,DATABASE())", [database ?? null]))
  for (const row of rows as { table_name: string; column_name: string; column_type: string; is_nullable: string; column_key: string }[]) {
    let columns = live.get(row.table_name)
    if (columns === undefined) live.set(row.table_name, columns = new Map())
    columns.set(row.column_name, { type: String(row.column_type), notNull: row.is_nullable === "NO", primaryKey: row.column_key === "PRI" })
  }
  assertFrameworkColumnsMatch("MySQL", expected, live, normalizeMySqlType)
}

/**
 * The startup check that satisfies the `framework-schema-version` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks`. It runs {@link assertMySqlFrameworkSchemaVersion}.
 */
export function createMySqlFrameworkSchemaCheck(client: MySqlSchemaVersionClient, options: MySqlFrameworkSchemaVersionOptions = {}): FrameworkStartupCheck {
  return { key: schemaCheckKey(options.datasourceKey), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertMySqlFrameworkSchemaVersion(client, options)) }
}

/**
 * A startup guard for `CRUD()` and the stores (their `schemaGuard` option), and, through its `startupCheck`, for readiness. It runs
 * {@link assertMySqlFrameworkSchemaVersion} before the first operation and remembers success: no query is added afterwards. A
 * failed check is not remembered, so every call fails closed until the schema is fixed.
 */
export function createMySqlSchemaGuard(client: MySqlSchemaVersionClient, options: MySqlFrameworkSchemaVersionOptions = {}): SchemaGuard {
  return createSchemaGuard({ ...(options.datasourceKey === undefined ? {} : { datasourceKey: options.datasourceKey }), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertMySqlFrameworkSchemaVersion(client, options)) })
}
