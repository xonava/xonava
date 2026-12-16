import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { createPgFrameworkSchemaCheck, createPgLegacyIdempotencyScopeCheck, createPgSchemaGuard } from "@xonava/adapters/drizzle-pg"
import { PG_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-pg/schema"
import { pgCertificationUrl } from "./database.js"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { defineFrameworkSchemaReadinessScenarios } from "../shared/frameworkSchemaReadiness.js"

// Own schemas: other suites use the same server concurrently.
const MIGRATED = "rd_framework_migrated"
const MISSING_ROWS = "rd_framework_missing_rows"
const BEFORE_VERSION_TABLE = "rd_framework_before_version"
const SCHEMAS = [MIGRATED, MISSING_ROWS, BEFORE_VERSION_TABLE]
const LAST_BEFORE_VERSION_TABLE = 5

describe("PostgreSQL: READY requires the framework schema version check", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => {
    for (const schema of SCHEMAS) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await applyShippedPgMigrations(pool, MIGRATED)
    await applyShippedPgMigrations(pool, MISSING_ROWS)
    await pool.query(`DELETE FROM ${MISSING_ROWS}.xonava_schema_version WHERE migration_id IN ('0003_job_partition_head_index', '0006_schema_version')`)
    await applyShippedPgMigrations(pool, BEFORE_VERSION_TABLE, LAST_BEFORE_VERSION_TABLE)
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
    missingRowsError: `PostgreSQL framework schema is missing reference migrations: 0003_job_partition_head_index, 0006_schema_version (not recorded in ${MISSING_ROWS}.xonava_schema_version). Fix: apply the reference migrations.`,
    beforeVersionTable: (datasourceKey) => createPgFrameworkSchemaCheck(pool, { schema: BEFORE_VERSION_TABLE, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    migratedGuard: (datasourceKey) => createPgSchemaGuard(pool, { schema: MIGRATED, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    beforeVersionTableGuard: (datasourceKey) => createPgSchemaGuard(pool, { schema: BEFORE_VERSION_TABLE, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    beforeVersionTableError: `PostgreSQL framework schema version table ${BEFORE_VERSION_TABLE}.xonava_schema_version is missing, so the schema version cannot be verified (missing: ${PG_FRAMEWORK_MIGRATIONS.join(", ")}). Fix: apply the reference migrations.`,
    applyVersionMigration: () => applyShippedPgMigrations(pool, BEFORE_VERSION_TABLE),
  })
})
