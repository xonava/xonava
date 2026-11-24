import mysql from "mysql2/promise"
import type { Pool } from "mysql2/promise"
import { afterAll, beforeAll, describe } from "vitest"
import { createMySqlFrameworkSchemaCheck, createMySqlSchemaGuard } from "@xonava/adapters/drizzle-mysql"
import { mysqlCertificationUrl } from "./database.js"
import { applyShippedMySqlMigrations, mysqlPoolFor } from "./frameworkMigrations.js"
import { defineFrameworkSchemaColumnsScenarios, SCHEMA_DAMAGES, type SchemaDamage } from "../shared/frameworkSchemaColumns.js"

// Throwaway databases: other suites use the regular test database concurrently.
const databaseFor = (damage: SchemaDamage | undefined) => `eq_columns_${damage === undefined ? "intact" : damage.toLowerCase()}_${process.pid}`
const DATABASES = [undefined, ...SCHEMA_DAMAGES].map(databaseFor)

const DAMAGE: Record<SchemaDamage, string> = {
  droppedColumn: "ALTER TABLE schedules DROP COLUMN last_error",
  alteredType: "ALTER TABLE jobs MODIFY priority BIGINT NOT NULL DEFAULT 0",
  alteredNullability: "ALTER TABLE schedules MODIFY last_error TEXT NOT NULL",
  droppedPrimaryKey: "ALTER TABLE cache_generations DROP PRIMARY KEY",
  droppedTable: "DROP TABLE cache_generations",
}

describe("MySQL: the opt-in column comparison against the shipped Drizzle schema", () => {
  const admin = mysql.createPool({ uri: mysqlCertificationUrl(), connectionLimit: 2 })
  const pools = new Map<string, Pool>()
  const pool = (damage: SchemaDamage | undefined): Pool => pools.get(databaseFor(damage))!
  beforeAll(async () => {
    for (const database of DATABASES) {
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
      await admin.query(`CREATE DATABASE \`${database}\``)
      pools.set(database, mysqlPoolFor(database))
      await applyShippedMySqlMigrations(pools.get(database)!)
    }
    for (const damage of SCHEMA_DAMAGES) await pool(damage).query(DAMAGE[damage])
  })
  afterAll(async () => {
    for (const each of pools.values()) await each.end()
    for (const database of DATABASES) await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  })

  defineFrameworkSchemaColumnsScenarios({
    database: "MySQL",
    check: (damage, columns, datasourceKey) => createMySqlFrameworkSchemaCheck(pool(damage), { columns, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    guard: (damage, columns, datasourceKey) => createMySqlSchemaGuard(pool(damage), { columns, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    differences: {
      droppedColumn: "missing columns: schedules.last_error",
      alteredType: "column types differ: jobs.priority",
      alteredNullability: "column nullability differs: schedules.last_error",
      droppedPrimaryKey: "primary keys differ: cache_generations",
      droppedTable: "missing tables: cache_generations",
    },
  })
})
