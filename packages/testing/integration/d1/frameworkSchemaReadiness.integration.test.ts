import { Miniflare, convertV4MiniflareOptions } from "miniflare"
import { afterAll, beforeAll, describe } from "vitest"
import { createD1FrameworkSchemaCheck, createD1LegacyIdempotencyScopeCheck, createD1SchemaGuard } from "@xonava/adapters/drizzle-d1"
import { FRAMEWORK_DOMAINS } from "@xonava/adapters/migrate"
import { applyShippedD1Migrations } from "./frameworkMigrations.js"
import { defineFrameworkSchemaReadinessScenarios } from "../shared/frameworkSchemaReadiness.js"

type D1 = Awaited<ReturnType<Miniflare["getD1Database"]>>

describe("D1: READY requires the framework schema version check", () => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default { fetch() { return new Response(null) } }", compatibilityDate: "2025-09-01", d1Databases: { MIGRATED: "readiness-migrated", MISSING_ROWS: "readiness-missing-rows", EMPTY: "readiness-before-version" } }))
  let migrated: D1
  let missingRows: D1
  let empty: D1
  beforeAll(async () => {
    migrated = await mf.getD1Database("MIGRATED")
    missingRows = await mf.getD1Database("MISSING_ROWS")
    empty = await mf.getD1Database("EMPTY")
    await applyShippedD1Migrations(migrated)
    await applyShippedD1Migrations(missingRows)
    await missingRows.exec("DELETE FROM xonava_schema_version WHERE migration_id IN ('jobs/0001_baseline', 'quotas/0001_baseline')")
  })
  afterAll(async () => { await mf.dispose() })

  defineFrameworkSchemaReadinessScenarios({
    adapter: "@xonava/adapters/drizzle-d1",
    migrated: (datasourceKey) => createD1FrameworkSchemaCheck(migrated, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    legacyScopes: (datasourceKey) => createD1LegacyIdempotencyScopeCheck(migrated, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRows: (datasourceKey) => createD1FrameworkSchemaCheck(missingRows, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    missingRowsError: `D1 framework schema is missing the domains jobs, quotas (not recorded in xonava_schema_version: jobs/0001_baseline, quotas/0001_baseline). Fix: run \`xonava migrate apply --yes\`, or name in \`domains\` only the domains this application uses.`,
    empty: (datasourceKey) => createD1FrameworkSchemaCheck(empty, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    migratedGuard: (datasourceKey) => createD1SchemaGuard(migrated, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    emptyGuard: (datasourceKey) => createD1SchemaGuard(empty, { ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    emptyError: `D1 framework schema version table xonava_schema_version is missing, so this database holds no framework schema (needed: ${FRAMEWORK_DOMAINS.join(", ")}). Fix: run \`xonava migrate apply --yes\`, or name in \`domains\` only the domains this application uses.`,
    migrateEmpty: () => applyShippedD1Migrations(empty),
  })
})
