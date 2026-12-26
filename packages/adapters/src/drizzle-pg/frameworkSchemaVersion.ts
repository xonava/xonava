import { getTableConfig, type PgTable } from "drizzle-orm/pg-core"
import { createSchemaGuard, type FrameworkStartupCheck, type SchemaGuard } from "@xonava/core/bootstrap"
import { assertDomainsApplied, FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, runNamedSchemaCheck, schemaCheckKey, tablesOfDomains, type FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
import { resolveFrameworkDomains } from "../drizzle-shared/frameworkDomains"
import { assertFrameworkColumnsMatch, baseSqlType, type ExpectedFrameworkTable, type LiveFrameworkColumn } from "../drizzle-shared/frameworkColumns"
import { createPgFrameworkSchema, PG_FRAMEWORK_MIGRATIONS, PG_FRAMEWORK_TABLES, type PgFrameworkSchemaOptions } from "./schema/frameworkSchema"

export { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY } from "../drizzle-shared/frameworkSchema"
export type { FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
export { FRAMEWORK_DOMAIN_DEPENDENCIES, FRAMEWORK_DOMAINS, resolveFrameworkDomains, type FrameworkDomain } from "../drizzle-shared/frameworkDomains"

/** The query surface the schema version check needs (a `pg` Pool, PoolClient or Client). */
export interface PgSchemaVersionClient { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> }

export interface PgFrameworkSchemaVersionOptions extends FrameworkSchemaVersionOptions {
  /** PostgreSQL schema holding the version table (default `public`). */
  readonly schema?: string
  /** Physical table name overrides, as given to `createPgFrameworkSchema` (only used with `columns: true`). */
  readonly tables?: PgFrameworkSchemaOptions["tables"]
}

/**
 * The migration ids recorded in the framework schema version table, or null when the table does not exist. This is the one reading
 * of "applied" that the schema check and `xonava migrate` share.
 */
export async function readPgFrameworkMigrations(client: PgSchemaVersionClient, options: Pick<PgFrameworkSchemaVersionOptions, "schema" | "table"> = {}): Promise<readonly string[] | null> {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const table = frameworkIdentifier("PostgreSQL", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const found = await client.query("SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS present", [schema, table])
  const present = (found.rows[0] as { present?: unknown } | undefined)?.present === true
  return present ? (await client.query(`SELECT migration_id FROM "${schema}"."${table}"`)).rows.map((row) => String((row as { migration_id: unknown }).migration_id)) : null
}

/**
 * Reads the framework schema version table and throws a ConfigurationError naming the domains whose migrations are not
 * recorded (`domains`, by default every one), or saying that the table itself is missing.
 */
export async function assertPgFrameworkSchemaVersion(client: PgSchemaVersionClient, options: PgFrameworkSchemaVersionOptions = {}): Promise<void> {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const table = frameworkIdentifier("PostgreSQL", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  assertDomainsApplied("PostgreSQL", `${schema}.${table}`, PG_FRAMEWORK_MIGRATIONS, resolveFrameworkDomains(options.domains), await readPgFrameworkMigrations(client, options))
  if (options.columns === true) await assertPgFrameworkSchemaColumns(client, options)
}

const PG_TYPE_ALIASES: Readonly<Record<string, string>> = { varchar: "character varying", char: "character", int: "integer", int4: "integer", int8: "bigint", bool: "boolean", timestamptz: "timestamp with time zone" }
const normalizePgType = (type: string): string => { const base = baseSqlType(String(type).replace(/\(\s*\d+(\s*,\s*\d+)?\s*\)/g, "")); return PG_TYPE_ALIASES[base] ?? base }

/** The catalog query behind {@link assertPgFrameworkSchemaColumns}: one row per live column of the schema's ordinary tables. */
const PG_COLUMNS_SQL = `SELECT c.relname AS table_name, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
    COALESCE(a.attnum = ANY (i.indkey), false) AS primary_key
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
  WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`

/**
 * Compares the live catalog (pg_catalog) with the shipped Drizzle schema ({@link createPgFrameworkSchema}): every framework table
 * and column must exist with the same type, nullability and primary key. Throws a ConfigurationError that lists table and column
 * names only. Extra tables and columns are ignored.
 */
export async function assertPgFrameworkSchemaColumns(client: PgSchemaVersionClient, options: PgFrameworkSchemaVersionOptions = {}): Promise<void> {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const version = frameworkIdentifier("PostgreSQL", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const shipped = createPgFrameworkSchema({ schema, tables: { ...options.tables, schemaVersion: version } })
  const expected = tablesOfDomains("postgres", shipped, PG_FRAMEWORK_TABLES, resolveFrameworkDomains(options.domains)).map((table): ExpectedFrameworkTable => {
    const config = getTableConfig(table as PgTable)
    const keys = new Set([...config.columns.filter((column) => column.primary), ...(config.primaryKeys[0]?.columns ?? [])].map((column) => column.name))
    return { name: config.name, columns: config.columns.map((column) => ({ name: column.name, type: column.getSQLType(), notNull: column.notNull, primaryKey: keys.has(column.name) })) }
  })
  const live = new Map<string, Map<string, LiveFrameworkColumn>>()
  for (const row of (await client.query(PG_COLUMNS_SQL, [schema])).rows as { table_name: string; column_name: string; type: string; not_null: boolean; primary_key: boolean }[]) {
    let columns = live.get(row.table_name)
    if (columns === undefined) live.set(row.table_name, columns = new Map())
    columns.set(row.column_name, { type: row.type, notNull: row.not_null, primaryKey: row.primary_key })
  }
  assertFrameworkColumnsMatch("PostgreSQL", expected, live, normalizePgType)
}

/**
 * The startup check that satisfies the `framework-schema-version` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks`. It runs {@link assertPgFrameworkSchemaVersion}.
 */
export function createPgFrameworkSchemaCheck(client: PgSchemaVersionClient, options: PgFrameworkSchemaVersionOptions = {}): FrameworkStartupCheck {
  return { key: schemaCheckKey(options.datasourceKey), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertPgFrameworkSchemaVersion(client, options)) }
}

/**
 * A startup guard for `CRUD()` and the stores (their `schemaGuard` option), and, through its `startupCheck`, for readiness. It runs
 * {@link assertPgFrameworkSchemaVersion} before the first operation and remembers success: no query is added afterwards. A failed
 * check is not remembered, so every call fails closed until the schema is fixed.
 */
export function createPgSchemaGuard(client: PgSchemaVersionClient, options: PgFrameworkSchemaVersionOptions = {}): SchemaGuard {
  return createSchemaGuard({ ...(options.datasourceKey === undefined ? {} : { datasourceKey: options.datasourceKey }), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertPgFrameworkSchemaVersion(client, options)) })
}
