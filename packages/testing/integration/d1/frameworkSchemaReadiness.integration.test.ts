import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { afterAll, beforeAll, describe } from "vitest"
import { createD1FrameworkSchemaCheck, createD1LegacyIdempotencyScopeCheck, createD1SchemaGuard } from "@xonava/adapters/drizzle-d1"
import { D1_FRAMEWORK_MIGRATIONS } from "@xonava/adapters/drizzle-d1/schema"
import { applyShippedD1Migrations } from "./frameworkMigrations.js"
import { defineFrameworkSchemaReadinessScenarios } from "../shared/frameworkSchemaReadiness.js"

type D1 = Awaited<ReturnType<Miniflare["getD1Database"]>>
const LAST_BEFORE_VERSION_TABLE = 5

describe("D1: READY requires the framework schema version check", () => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default { fetch() { return new Response(null) } }", compatibilityDate: "2025-09-01", d1Databases: { MIGRATED: "readiness-migrated", MISSING_ROWS: "readiness-missing-rows", BEFORE_VERSION_TABLE: "readiness-before-version" } }))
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
    migrated: (datasourceKey) => createD1FrameworkSchemaCheck(migrated, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    legacyScopes: (datasourceKey) => createD1LegacyIdempotencyScopeCheck(migrated, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRows: (datasourceKey) => createD1FrameworkSchemaCheck(missingRows, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRowsError: "D1 framework schema is missing reference migrations: 0004_lease_records, 0006_schema_version (not recorded in xonava_schema_version). Fix: apply the reference migrations.",
    beforeVersionTable: (datasourceKey) => createD1FrameworkSchemaCheck(beforeVersionTable, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    migratedGuard: (datasourceKey) => createD1SchemaGuard(migrated, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    beforeVersionTableGuard: (datasourceKey) => createD1SchemaGuard(beforeVersionTable, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    beforeVersionTableError: `D1 framework schema version table xonava_schema_version is missing, so the schema version cannot be verified (missing: ${D1_FRAMEWORK_MIGRATIONS.join(", ")}). Fix: apply the reference migrations.`,
    // The version migration and every later reference file (each records itself).
    applyVersionMigration: async () => { await applyShippedD1Migrations(beforeVersionTable, Number.POSITIVE_INFINITY, LAST_BEFORE_VERSION_TABLE) },
  })
})
