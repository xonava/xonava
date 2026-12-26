import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { createPgFrameworkSchemaCheck, createPgLegacyIdempotencyScopeCheck, createPgSchemaGuard } from "@xonava/adapters/drizzle-pg"
import { FRAMEWORK_DOMAINS } from "@xonava/adapters/migrate"
import { pgCertificationUrl } from "./database.js"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { defineFrameworkSchemaReadinessScenarios } from "../shared/frameworkSchemaReadiness.js"

// Own schemas: other suites use the same server concurrently.
const MIGRATED = "rd_framework_migrated"
const MISSING_ROWS = "rd_framework_missing_rows"
const EMPTY = "rd_framework_empty"
const SCHEMAS = [MIGRATED, MISSING_ROWS, EMPTY]

describe("PostgreSQL: READY requires the framework schema version check", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => {
    for (const schema of SCHEMAS) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await applyShippedPgMigrations(pool, MIGRATED)
    await applyShippedPgMigrations(pool, MISSING_ROWS)
    await pool.query(`DELETE FROM ${MISSING_ROWS}.xonava_schema_version WHERE migration_id IN ('jobs/0001_baseline', 'quotas/0001_baseline')`)
  })
  afterAll(async () => {
    for (const schema of SCHEMAS) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })

  defineFrameworkSchemaReadinessScenarios({
    adapter: "@xonava/adapters/drizzle-pg",
    migrated: (datasourceKey) => createPgFrameworkSchemaCheck(pool, { schema: MIGRATED, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    legacyScopes: (datasourceKey) => createPgLegacyIdempotencyScopeCheck(pool, { schema: MIGRATED, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRows: (datasourceKey) => createPgFrameworkSchemaCheck(pool, { schema: MISSING_ROWS, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRowsError: `PostgreSQL framework schema is missing the domains jobs, quotas (not recorded in ${MISSING_ROWS}.xonava_schema_version: jobs/0001_baseline, quotas/0001_baseline). Fix: run \`xonava migrate apply --yes\`, or name in \`domains\` only the domains this application uses.`,
    empty: (datasourceKey) => createPgFrameworkSchemaCheck(pool, { schema: EMPTY, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    migratedGuard: (datasourceKey) => createPgSchemaGuard(pool, { schema: MIGRATED, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    emptyGuard: (datasourceKey) => createPgSchemaGuard(pool, { schema: EMPTY, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    emptyError: `PostgreSQL framework schema version table ${EMPTY}.xonava_schema_version is missing, so this database holds no framework schema (needed: ${FRAMEWORK_DOMAINS.join(", ")}). Fix: run \`xonava migrate apply --yes\`, or name in \`domains\` only the domains this application uses.`,
    migrateEmpty: () => applyShippedPgMigrations(pool, EMPTY),
  })
})
