import type { FrameworkStartupCheck } from "@xonava/core/bootstrap"
import { frameworkIdentifier, runNamedSchemaCheck } from "../drizzle-shared/frameworkSchema"
import { isUniqueViolation } from "../drizzle-shared/errors"
import {
  assertNoLegacyScopes, legacyScopeBatchSize, legacyScopesCheckKey, legacyScopeTableNames, migrateLegacyScopes,
  type LegacyIdempotencyScopeMigrationResult, type LegacyIdempotencyScopeOptions, type LegacyScopeDialect, type LegacyScopePlan,
} from "../drizzle-shared/legacyIdempotencyScopes"
import { D1_FRAMEWORK_TABLES } from "./schema/frameworkSchema"

export type { LegacyIdempotencyScopeMigrationResult, LegacyScopeConflict, LegacyScopeConflictReason } from "../drizzle-shared/legacyIdempotencyScopes"

/** The statement surface the migration and the check need (a D1 database binding). */
export interface D1LegacyScopeDatabase {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      all(): Promise<{ results?: unknown[] }>
      run(): Promise<{ meta?: { changes?: number } }>
    }
  }
}

export type D1LegacyIdempotencyScopeOptions = LegacyIdempotencyScopeOptions

function d1Plan(options: D1LegacyIdempotencyScopeOptions): LegacyScopePlan {
  const names = legacyScopeTableNames(options, { idempotency: D1_FRAMEWORK_TABLES.idempotencyReceipts, jobs: D1_FRAMEWORK_TABLES.jobs })
  const table = (name: string) => ({ name: frameworkIdentifier("D1", name, "table name"), sql: `"${frameworkIdentifier("D1", name, "table name")}"` })
  return { idempotencyTables: names.idempotency.map(table), jobs: names.jobs === undefined ? undefined : table(names.jobs), batchSize: legacyScopeBatchSize(options.batchSize) }
}

function d1Dialect(database: D1LegacyScopeDatabase): LegacyScopeDialect {
  return {
    label: "D1",
    placeholder: () => "?",
    column: (name) => `"${frameworkIdentifier("D1", name, "column name")}"`,
    select: async (sql, params) => ((await database.prepare(sql).bind(...params).all()).results ?? []) as Record<string, unknown>[],
    execute: async (sql, params) => (await database.prepare(sql).bind(...params).run()).meta?.changes ?? 0,
    classifyWriteError: (error) => (isUniqueViolation(error, "d1") ? "collision" : null),
  }
}

/**
 * One-time upgrade step for 0.5.0: rewrites every idempotency scope in the removed `tenant:` encoding to the execution scope id form
 * (`fscope:v1:...`), keeping the `:rest` suffix. It covers the idempotency receipts table (and `additionalIdempotencyTables`) and the
 * jobs table (`tenant:<tenant_id>` plus the bare `platform` / `system` scopes), reading and rewriting in bounded batches
 * (`batchSize`, default 500). A job row whose `tenant_id` and scope disagree is refused with a ConfigurationError.
 *
 * Run it once during a maintenance window after deploying 0.5.0 and before readiness (the startup check
 * `createD1LegacyIdempotencyScopeCheck` fails while a legacy row remains). It is idempotent and never deletes: when the rewritten
 * (scope, key) already exists, or the legacy scope cannot be parsed, the legacy row stays in place and is counted in `conflicts`
 * (the first ones are listed in `conflictSamples`); resolve those rows, then run it again.
 */
export async function migrateLegacyIdempotencyScopes(database: D1LegacyScopeDatabase, options: D1LegacyIdempotencyScopeOptions = {}): Promise<LegacyIdempotencyScopeMigrationResult> {
  return migrateLegacyScopes(d1Dialect(database), d1Plan(options))
}

/** Throws a ConfigurationError naming the tables (never values) that still hold a legacy idempotency scope row (one `LIMIT 1` probe per table). */
export async function assertNoLegacyIdempotencyScopes(database: D1LegacyScopeDatabase, options: D1LegacyIdempotencyScopeOptions = {}): Promise<void> {
  await assertNoLegacyScopes(d1Dialect(database), d1Plan(options))
}

/**
 * The startup check that satisfies the `framework-idempotency-scopes` readiness requirement of a plan with a datasource: pass it to
 * `FrameworkRuntimeRegistry.readyAfterStartupChecks` next to the schema check. It fails closed, naming `migrateLegacyIdempotencyScopes`,
 * while any idempotency or job row still has a legacy scope.
 */
export function createD1LegacyIdempotencyScopeCheck(database: D1LegacyScopeDatabase, options: D1LegacyIdempotencyScopeOptions = {}): FrameworkStartupCheck {
  return { key: legacyScopesCheckKey(options.datasourceKey), check: () => runNamedSchemaCheck(options.datasourceKey, () => assertNoLegacyIdempotencyScopes(database, options)) }
}
