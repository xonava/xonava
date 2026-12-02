import type { FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { runNamedSchemaCheck } from "../drizzle-shared/frameworkSchema"
import { isUniqueViolation } from "../drizzle-shared/errors"
import {
  assertNoLegacyScopes, legacyScopeBatchSize, legacyScopesCheckKey, legacyScopeTableNames, migrateLegacyScopes,
  type LegacyIdempotencyScopeMigrationResult, type LegacyIdempotencyScopeOptions, type LegacyScopeDialect, type LegacyScopePlan,
} from "../drizzle-shared/legacyIdempotencyScopes"
import { MYSQL_FRAMEWORK_TABLES } from "./schema/frameworkSchema"
import { mysqlIdentifier, mysqlQualifiedTable } from "./mysqlIdentifiers"

export type { LegacyIdempotencyScopeMigrationResult, LegacyScopeConflict, LegacyScopeConflictReason } from "../drizzle-shared/legacyIdempotencyScopes"

/** The query surface the migration and the check need (a `mysql2/promise` Pool, PoolConnection or Connection). */
export interface MySqlLegacyScopeClient { query(sql: string, values?: unknown[]): Promise<unknown> }

export interface MySqlLegacyIdempotencyScopeOptions extends LegacyIdempotencyScopeOptions {
  /** Database (MySQL schema) holding the tables (default: the connection's current database). */
  readonly database?: string
}

function mysqlPlan(options: MySqlLegacyIdempotencyScopeOptions): LegacyScopePlan {
  const database = options.database === undefined ? undefined : mysqlIdentifier(options.database, "database name")
  const names = legacyScopeTableNames(options, { idempotency: MYSQL_FRAMEWORK_TABLES.idempotency, jobs: MYSQL_FRAMEWORK_TABLES.jobs })
  const table = (name: string) => ({ name: mysqlIdentifier(name, "table name"), sql: mysqlQualifiedTable(name, database) })
  return { idempotencyTables: names.idempotency.map(table), jobs: names.jobs === undefined ? undefined : table(names.jobs), batchSize: legacyScopeBatchSize(options.batchSize) }
}

const rowsOf = (result: unknown): Record<string, unknown>[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as Record<string, unknown>[]
const affectedOf = (result: unknown): number => {
  const header = Array.isArray(result) ? result[0] : result
  const affected = (header as { affectedRows?: unknown } | null | undefined)?.affectedRows
  return typeof affected === "number" ? affected : 0
}
const isDataTooLong = (error: unknown): boolean => {
  for (let current: unknown = error, depth = 0; current !== null && typeof current === "object" && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    const code = (current as { code?: unknown; errno?: unknown }).code ?? (current as { errno?: unknown }).errno
    if (code === "ER_DATA_TOO_LONG" || code === 1406 || code === "1406") return true
  }
  return false
}

function mysqlDialect(client: MySqlLegacyScopeClient): LegacyScopeDialect {
  return {
    label: "MySQL",
    placeholder: () => "?",
    column: (name) => `\`${mysqlIdentifier(name, "column name")}\``,
    select: async (sql, params) => rowsOf(await client.query(sql, [...params])),
    execute: async (sql, params) => affectedOf(await client.query(sql, [...params])),
    classifyWriteError: (error) => (isUniqueViolation(error, "mysql") ? "collision" : isDataTooLong(error) ? "too-long" : null),
  }
}

/**
 * One-time upgrade step for 0.5.0: rewrites every idempotency scope in the removed `tenant:` encoding to the execution scope id form
 * (`fscope:v1:...`), keeping the `:rest` suffix. It covers the idempotency receipts table (and `additionalIdempotencyTables`) and the
 * jobs table (`tenant:<tenant_id>` plus the bare `platform` / `system` scopes), reading and rewriting in bounded batches
 * (`batchSize`, default 500). A job row whose `tenant_id` and scope disagree is refused with a ConfigurationError.
 *
 * Run it once during a maintenance window after deploying 0.5.0 and before readiness (the startup check
 * `createMySqlLegacyIdempotencyScopeCheck` fails while a legacy row remains). It is idempotent and never deletes: when the rewritten
 * (scope, key) already exists, does not fit the column, or the legacy scope cannot be parsed, the legacy row stays in place and is
 * counted in `conflicts` (the first ones are listed in `conflictSamples`); resolve those rows, then run it again.
 */
export async function migrateLegacyIdempotencyScopes(client: MySqlLegacyScopeClient, options: MySqlLegacyIdempotencyScopeOptions = {}): Promise<LegacyIdempotencyScopeMigrationResult> {
  return migrateLegacyScopes(mysqlDialect(client), mysqlPlan(options))
}

/** Throws a ConfigurationError naming the tables (never values) that still hold a legacy idempotency scope row (one `LIMIT 1` probe per table). */
export async function assertNoLegacyIdempotencyScopes(client: MySqlLegacyScopeClient, options: MySqlLegacyIdempotencyScopeOptions = {}): Promise<void> {
  await assertNoLegacyScopes(mysqlDialect(client), mysqlPlan(options))
}

/**
 * The startup check that satisfies the `framework-idempotency-scopes` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks` next to the schema check. It fails closed, naming `migrateLegacyIdempotencyScopes`,
 * while any idempotency or job row still has a legacy scope.
 */
export function createMySqlLegacyIdempotencyScopeCheck(client: MySqlLegacyScopeClient, options: MySqlLegacyIdempotencyScopeOptions = {}): FrameworkStartupCheck {
  return { key: legacyScopesCheckKey(options.datasourceKey), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertNoLegacyIdempotencyScopes(client, options)) }
}
