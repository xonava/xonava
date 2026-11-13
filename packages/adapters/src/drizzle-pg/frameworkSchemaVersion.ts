import type { FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { assertAppliedFrameworkMigrations, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, requiredFrameworkMigrations, type FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
import { PG_FRAMEWORK_MIGRATIONS } from "./schema/frameworkSchema"

export { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY } from "../drizzle-shared/frameworkSchema"
export type { FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"

/** The query surface the schema version check needs (a `pg` Pool, PoolClient or Client). */
export interface PgSchemaVersionClient { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> }

export interface PgFrameworkSchemaVersionOptions extends FrameworkSchemaVersionOptions {
  /** PostgreSQL schema holding the version table (default `public`). */
  readonly schema?: string
}

/**
 * Reads the framework schema version table and throws a ConfigurationError naming the reference migrations that are not recorded
 * (by default every migration in {@link PG_FRAMEWORK_MIGRATIONS}), or saying that the table itself is missing.
 */
export async function assertPgFrameworkSchemaVersion(client: PgSchemaVersionClient, options: PgFrameworkSchemaVersionOptions = {}): Promise<void> {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const table = frameworkIdentifier("PostgreSQL", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const required = requiredFrameworkMigrations("PostgreSQL", options.requiredMigrations, PG_FRAMEWORK_MIGRATIONS)
  const qualified = `${schema}.${table}`
  const found = await client.query("SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS present", [schema, table])
  const present = (found.rows[0] as { present?: unknown } | undefined)?.present === true
  const applied = present ? (await client.query(`SELECT migration_id FROM "${schema}"."${table}"`)).rows.map((row) => (row as { migration_id: unknown }).migration_id) : null
  assertAppliedFrameworkMigrations("PostgreSQL", qualified, required, applied)
}

/**
 * The startup check that satisfies the `framework-schema-version` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks`. It runs {@link assertPgFrameworkSchemaVersion}.
 */
export function createPgFrameworkSchemaCheck(client: PgSchemaVersionClient, options: PgFrameworkSchemaVersionOptions = {}): FrameworkStartupCheck {
  return { key: FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, check: () => assertPgFrameworkSchemaVersion(client, options) }
}
