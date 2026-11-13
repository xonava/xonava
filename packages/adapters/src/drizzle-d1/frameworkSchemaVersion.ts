import type { FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { assertAppliedFrameworkMigrations, FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, FRAMEWORK_SCHEMA_VERSION_TABLE, frameworkIdentifier, requiredFrameworkMigrations, type FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"
import { D1_FRAMEWORK_MIGRATIONS } from "./schema/frameworkSchema"

export { FRAMEWORK_SCHEMA_VERSION_CHECK_KEY } from "../drizzle-shared/frameworkSchema"
export type { FrameworkSchemaVersionOptions } from "../drizzle-shared/frameworkSchema"

/** The query surface the schema version check needs (a D1 database binding). */
export interface D1SchemaVersionDatabase { prepare(sql: string): { bind(...values: unknown[]): { all(): Promise<{ results?: unknown[] }> } } }

const rowsOf = async (database: D1SchemaVersionDatabase, sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> => ((await database.prepare(sql).bind(...values).all()).results ?? []) as Record<string, unknown>[]

/**
 * Reads the framework schema version table and throws a ConfigurationError naming the reference migrations that are not recorded
 * (by default every migration in {@link D1_FRAMEWORK_MIGRATIONS}), or saying that the table itself is missing.
 */
export async function assertD1FrameworkSchemaVersion(database: D1SchemaVersionDatabase, options: FrameworkSchemaVersionOptions = {}): Promise<void> {
  const table = frameworkIdentifier("D1", options.table ?? FRAMEWORK_SCHEMA_VERSION_TABLE, "table name")
  const required = requiredFrameworkMigrations("D1", options.requiredMigrations, D1_FRAMEWORK_MIGRATIONS)
  const found = await rowsOf(database, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)
  const applied = found.length > 0 ? (await rowsOf(database, `SELECT migration_id FROM "${table}"`)).map((row) => row.migration_id) : null
  assertAppliedFrameworkMigrations("D1", table, required, applied)
}

/**
 * The startup check that satisfies the `framework-schema-version` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks`. It runs {@link assertD1FrameworkSchemaVersion}.
 */
export function createD1FrameworkSchemaCheck(database: D1SchemaVersionDatabase, options: FrameworkSchemaVersionOptions = {}): FrameworkStartupCheck {
  return { key: FRAMEWORK_SCHEMA_VERSION_CHECK_KEY, check: () => assertD1FrameworkSchemaVersion(database, options) }
}
