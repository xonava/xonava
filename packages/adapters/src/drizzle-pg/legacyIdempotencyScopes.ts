import type { FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { frameworkIdentifier, runNamedSchemaCheck } from "../drizzle-shared/frameworkSchema"
import { isUniqueViolation } from "../drizzle-shared/errors"
import {
  assertNoLegacyScopes, legacyScopeBatchSize, legacyScopesCheckKey, legacyScopeTableNames, migrateLegacyScopes,
  type LegacyIdempotencyScopeMigrationResult, type LegacyIdempotencyScopeOptions, type LegacyScopeDialect, type LegacyScopePlan,
} from "../drizzle-shared/legacyIdempotencyScopes"
import { PG_FRAMEWORK_TABLES } from "./schema/frameworkSchema"

export type { LegacyIdempotencyScopeMigrationResult, LegacyScopeConflict, LegacyScopeConflictReason } from "../drizzle-shared/legacyIdempotencyScopes"

/** The query surface the migration and the check need (a `pg` Pool, PoolClient or Client). */
export interface PgLegacyScopeClient { query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null }> }

export interface PgLegacyIdempotencyScopeOptions extends LegacyIdempotencyScopeOptions {
  /** PostgreSQL schema holding the tables (default `public`). */
  readonly schema?: string
}

function pgPlan(options: PgLegacyIdempotencyScopeOptions): LegacyScopePlan {
  const schema = frameworkIdentifier("PostgreSQL", options.schema ?? "public", "schema name")
  const names = legacyScopeTableNames(options, { idempotency: PG_FRAMEWORK_TABLES.idempotencyReceipts, jobs: PG_FRAMEWORK_TABLES.jobs })
  const table = (name: string) => ({ name: frameworkIdentifier("PostgreSQL", name, "table name"), sql: `"${schema}"."${frameworkIdentifier("PostgreSQL", name, "table name")}"` })
  return { idempotencyTables: names.idempotency.map(table), jobs: names.jobs === undefined ? undefined : table(names.jobs), batchSize: legacyScopeBatchSize(options.batchSize) }
}

function pgDialect(client: PgLegacyScopeClient): LegacyScopeDialect {
  return {
    label: "PostgreSQL",
    placeholder: (index) => `$${index}`,
    column: (name) => `"${frameworkIdentifier("PostgreSQL", name, "column name")}"`,
    select: async (sql, params) => (await client.query(sql, [...params])).rows as Record<string, unknown>[],
    execute: async (sql, params) => (await client.query(sql, [...params])).rowCount ?? 0,
    classifyWriteError: (error) => (isUniqueViolation(error, "postgresql") ? "collision" : null),
  }
}

/**
 * One-time upgrade step for 0.5.0: rewrites every idempotency scope in the removed `tenant:` encoding to the execution scope id form
 * (`fscope:v1:...`), keeping the `:rest` suffix. It covers the idempotency receipts table (and `additionalIdempotencyTables`) and the
 * jobs table (`tenant:<tenant_id>` plus the bare `platform` / `system` scopes), reading and rewriting in bounded batches
 * (`batchSize`, default 500). A job row whose `tenant_id` and scope disagree is refused with a ConfigurationError.
 *
 * Run it once during a maintenance window after deploying 0.5.0 and before readiness (the startup check
 * `createPgLegacyIdempotencyScopeCheck` fails while a legacy row remains). It is idempotent and never deletes: when the rewritten
 * (scope, key) already exists, or the legacy scope cannot be parsed, the legacy row stays in place and is counted in `conflicts`
 * (the first ones are listed in `conflictSamples`); resolve those rows, then run it again.
 */
export async function migrateLegacyIdempotencyScopes(client: PgLegacyScopeClient, options: PgLegacyIdempotencyScopeOptions = {}): Promise<LegacyIdempotencyScopeMigrationResult> {
  return migrateLegacyScopes(pgDialect(client), pgPlan(options))
}

/**
 * Throws a ConfigurationError naming the tables (never values) that still hold a legacy idempotency scope row. One `LIMIT 1` probe per
 * table; `scope LIKE 'tenant:%'` uses the unique index only under the C collation, otherwise it scans once at startup.
 */
export async function assertNoLegacyIdempotencyScopes(client: PgLegacyScopeClient, options: PgLegacyIdempotencyScopeOptions = {}): Promise<void> {
  await assertNoLegacyScopes(pgDialect(client), pgPlan(options))
}

/**
 * The startup check that satisfies the `framework-idempotency-scopes` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks` next to the schema check. It fails closed, naming `migrateLegacyIdempotencyScopes`,
 * while any idempotency or job row still has a legacy scope.
 */
export function createPgLegacyIdempotencyScopeCheck(client: PgLegacyScopeClient, options: PgLegacyIdempotencyScopeOptions = {}): FrameworkStartupCheck {
  return { key: legacyScopesCheckKey(options.datasourceKey), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertNoLegacyIdempotencyScopes(client, options)) }
}
