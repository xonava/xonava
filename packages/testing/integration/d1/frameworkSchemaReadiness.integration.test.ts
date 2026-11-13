import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe } from "vitest"
import { createD1FrameworkSchemaCheck } from "@xonava/adapters/drizzle-d1"
import { D1_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-d1/schema"
import { applyShippedD1Migrations, d1MigrationStatements } from "./frameworkMigrations.js"
import { readShippedMigrations } from "../shared/frameworkSchemaShape.js"
import { defineFrameworkSchemaReadinessScenarios } from "../shared/frameworkSchemaReadiness.js"

type D1 = Awaited<ReturnType<Miniflare["getD1Database"]>>
const LAST_BEFORE_VERSION_TABLE = 5

describe("D1: READY requires the framework schema version check", () => {
  const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response(null) } }", compatibilityDate: "2025-09-01", d1Databases: { MIGRATED: "readiness-migrated", MISSING_ROWS: "readiness-missing-rows", BEFORE_VERSION_TABLE: "readiness-before-version" } })
  let migrated: D1
  let missingRows: D1
  let beforeVersionTable: D1
  beforeAll(async () => {
    migrated = await mf.getD1Database("MIGRATED")
    missingRows = await mf.getD1Database("MISSING_ROWS")
    beforeVersionTable = await mf.getD1Database("BEFORE_VERSION_TABLE")
    await applyShippedD1Migrations(migrated)
    await applyShippedD1Migrations(missingRows)
    await missingRows.exec("DELETE FROM xonava_schema_version WHERE migration_id IN ('0004_lease_records', '0006_schema_version')")
    await applyShippedD1Migrations(beforeVersionTable, LAST_BEFORE_VERSION_TABLE)
  })
  afterAll(async () => { await mf.dispose() })

  defineFrameworkSchemaReadinessScenarios({
    adapter: "@xonava/adapters/drizzle-d1",
    migrated: () => createD1FrameworkSchemaCheck(migrated),
    missingRows: () => createD1FrameworkSchemaCheck(missingRows),
    missingRowsError: "D1 framework schema is missing reference migrations: 0004_lease_records, 0006_schema_version (not recorded in xonava_schema_version)",
    beforeVersionTable: () => createD1FrameworkSchemaCheck(beforeVersionTable),
    beforeVersionTableError: `D1 framework schema version table xonava_schema_version is missing; apply the reference migrations (missing: ${D1_FRAMEWORK_MIGRATIONS.join(", ")})`,
    applyVersionMigration: async () => {
      const versionFile = (await readShippedMigrations("d1")).at(-1)!
      for (const statement of d1MigrationStatements(versionFile.sql)) await beforeVersionTable.exec(statement)
    },
  })
})
