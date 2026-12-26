import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { createMySqlFrameworkSchemaCheck, createMySqlLegacyIdempotencyScopeCheck, createMySqlSchemaGuard } from "@xonava/adapters/drizzle-mysql"
import { FRAMEWORK_DOMAINS } from "@xonava/adapters/migrate"
import { mysqlCertificationUrl } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"
import { defineFrameworkSchemaReadinessScenarios } from "../shared/frameworkSchemaReadiness.js"

// Throwaway databases: other suites use the regular test database concurrently.
const MIGRATED = `rd_framework_migrated_${process.pid}`
const MISSING_ROWS = `rd_framework_missing_rows_${process.pid}`
const EMPTY = `rd_framework_empty_${process.pid}`
const DATABASES = [MIGRATED, MISSING_ROWS, EMPTY]

describe("MySQL: READY requires the framework schema version check", () => {
  const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
  const pools = new Map<string, Pool>()
  const pool = (database: string): Pool => pools.get(database)!
  beforeAll(async () => {
    for (const database of DATABASES) {
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
      await admin.query(`CREATE DATABASE \`${database}\``)
      pools.set(database, mysqlPoolFor(database))
    }
    await applyShippedMySqlMigrations(pool(MIGRATED))
    await applyShippedMySqlMigrations(pool(MISSING_ROWS))
    await pool(MISSING_ROWS).query("DELETE FROM xonava_schema_version WHERE migration_id IN ('jobs/0001_baseline', 'quotas/0001_baseline')")
  })
  afterAll(async () => {
    for (const each of pools.values()) await each.end()
    for (const database of DATABASES) await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  })

  defineFrameworkSchemaReadinessScenarios({
    adapter: "@xonava/adapters/drizzle-mysql",
    migrated: (datasourceKey) => createMySqlFrameworkSchemaCheck(pool(MIGRATED), { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    legacyScopes: (datasourceKey) => createMySqlLegacyIdempotencyScopeCheck(pool(MIGRATED), { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRows: (datasourceKey) => createMySqlFrameworkSchemaCheck(pool(MISSING_ROWS), { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRowsError: `MySQL framework schema is missing the domains jobs, quotas (not recorded in xonava_schema_version: jobs/0001_baseline, quotas/0001_baseline). Fix: run \`xonava migrate apply --yes\`, or name in \`domains\` only the domains this application uses.`,
    empty: (datasourceKey) => createMySqlFrameworkSchemaCheck(pool(EMPTY), { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    migratedGuard: (datasourceKey) => createMySqlSchemaGuard(pool(MIGRATED), { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    emptyGuard: (datasourceKey) => createMySqlSchemaGuard(pool(EMPTY), { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    emptyError: `MySQL framework schema version table xonava_schema_version is missing, so this database holds no framework schema (needed: ${FRAMEWORK_DOMAINS.join(", ")}). Fix: run \`xonava migrate apply --yes\`, or name in \`domains\` only the domains this application uses.`,
    migrateEmpty: () => applyShippedMySqlMigrations(pool(EMPTY)),
  })
})
