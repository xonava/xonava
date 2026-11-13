import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { createMySqlFrameworkSchemaCheck } from "@xonava/adapters/drizzle-mysql"
import { MYSQL_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-mysql/schema"
import { mysqlCertificationUrl } from "./database.js"
import { applyShippedMySqlMigrations, mysqlMigrationStatements, mysqlPoolFor } from "./frameworkMigrations.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"
import { defineFrameworkSchemaReadinessScenarios } from "../shared/frameworkSchemaReadiness.js"

// Throwaway databases: other suites use the regular test database concurrently.
const MIGRATED = `rd_framework_migrated_${process.pid}`
const MISSING_ROWS = `rd_framework_missing_rows_${process.pid}`
const BEFORE_VERSION_TABLE = `rd_framework_before_version_${process.pid}`
const DATABASES = [MIGRATED, MISSING_ROWS, BEFORE_VERSION_TABLE]
const LAST_BEFORE_VERSION_TABLE = 6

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
    await pool(MISSING_ROWS).query("DELETE FROM xonava_schema_version WHERE migration_id IN ('0006_byte_exact_identifiers', '0007_schema_version')")
    await applyShippedMySqlMigrations(pool(BEFORE_VERSION_TABLE), LAST_BEFORE_VERSION_TABLE)
  })
  afterAll(async () => {
    for (const each of pools.values()) await each.end()
    for (const database of DATABASES) await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  })

  defineFrameworkSchemaReadinessScenarios({
    adapter: "@xonava/adapters/drizzle-mysql",
    migrated: () => createMySqlFrameworkSchemaCheck(pool(MIGRATED)),
    missingRows: () => createMySqlFrameworkSchemaCheck(pool(MISSING_ROWS)),
    missingRowsError: "MySQL framework schema is missing reference migrations: 0006_byte_exact_identifiers, 0007_schema_version (not recorded in xonava_schema_version)",
    beforeVersionTable: () => createMySqlFrameworkSchemaCheck(pool(BEFORE_VERSION_TABLE)),
    beforeVersionTableError: `MySQL framework schema version table xonava_schema_version is missing; apply the reference migrations (missing: ${MYSQL_FRAMEWORK_MIGRATIONS.join(", ")})`,
    applyVersionMigration: async () => {
      const versionFile = (await readShippedMigrations("mysql")).at(-1)!
      for (const statement of mysqlMigrationStatements(versionFile.sql)) await pool(BEFORE_VERSION_TABLE).query(statement)
    },
  })
})
