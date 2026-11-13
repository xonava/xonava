import type { FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { assertAppliedFrameworkMigrations, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, FRAMEWORK_SCHEMA_VERSION_TABLE, requiredFrameworkMigrations, type FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
import { mysqlIdentifier, mysqlQualifiedTable } from "./mysqlIdentifiers"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "./schema/frameworkSchema"

export { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY } from "../drizzle-shared/frameworkSchema"
export type { FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"

/** The query surface the schema version check needs (a `mysql2/promise` Pool, PoolConnection or Connection). */
export interface MySqlSchemaVersionClient { query(sql: string, values?: unknown[]): Promise<unknown> }

export interface MySqlFrameworkSchemaVersionOptions extends FrameworkSchemaVersionOptions {
  /** Database (MySQL schema) holding the version table (default: the connection's current database). */
  readonly database?: string
}

const rowsOf = (result: unknown): Record<string, unknown>[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as Record<string, unknown>[]

/**
 * Reads the framework schema version table and throws a ConfigurationError naming the reference migrations that are not recorded
 * (by default every migration in {@link MYSQL_FRAMEWORK_MIGRATIONS}), or saying that the table itself is missing.
 */
export async function assertMySqlFrameworkSchemaVersion(client: MySqlSchemaVersionClient, options: MySqlFrameworkSchemaVersionOptions = {}): Promise<void> {
  const database = options.database === undefined ? undefined : mysqlIdentifier(options.database, "database name")
  const table = mysqlIdentifier(options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const required = requiredFrameworkMigrations("MySQL", options.requiredMigrations, MYSQL_FRAMEWORK_MIGRATIONS)
  const found = rowsOf(await client.query("SELECT 1 AS present FROM information_schema.TABLES WHERE TABLE_SCHEMA=COALESCE(?,DATABASE()) AND TABLE_NAME=?", [database ?? null, table]))
  const applied = found.length > 0 ? rowsOf(await client.query(`SELECT migration_id FROM ${mysqlQualifiedTable(table, database)}`)).map((row) => row.migration_id) : null
  assertAppliedFrameworkMigrations("MySQL", database === undefined ? table : `${database}.${table}`, required, applied)
}

/**
 * The startup check that satisfies the `framework-schema-version` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks`. It runs {@link assertMySqlFrameworkSchemaVersion}.
 */
export function createMySqlFrameworkSchemaCheck(client: MySqlSchemaVersionClient, options: MySqlFrameworkSchemaVersionOptions = {}): FrameworkStartupCheck {
  return { key: FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, check: () => assertMySqlFrameworkSchemaVersion(client, options) }
}
