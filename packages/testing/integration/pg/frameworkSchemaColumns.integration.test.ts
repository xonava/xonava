import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { createPgFrameworkSchemaCheck, createPgSchemaGuard } from "@xonava/adapters/drizzle-pg"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineFrameworkSchemaColumnsScenarios, SCHEMA_DAMAGES, type SchemaDamage } from "../shared/frameworkSchemaColumns.js"

// Own schemas: other suites use the same server concurrently.
const schemaFor = (damage: SchemaDamage | undefined) => `eq_columns_${damage === undefined ? "intact" : damage.toLowerCase()}`
const SCHEMAS = [undefined, ...SCHEMA_DAMAGES].map(schemaFor)

const DAMAGE: Record<SchemaDamage, (schema: string) => string> = {
  droppedColumn: (schema) => `ALTER TABLE ${schema}.schedules DROP COLUMN last_error`,
  alteredType: (schema) => `ALTER TABLE ${schema}.jobs ALTER COLUMN priority TYPE bigint`,
  alteredNullability: (schema) => `ALTER TABLE ${schema}.schedules ALTER COLUMN last_error SET NOT NULL`,
  droppedPrimaryKey: (schema) => `ALTER TABLE ${schema}.tag_generations DROP CONSTRAINT tag_generations_pkey`,
  droppedTable: (schema) => `DROP TABLE ${schema}.tag_generations`,
}

describe("PostgreSQL: the opt-in column comparison against the shipped Drizzle schema", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 4 })
  beforeAll(async () => {
    for (const schema of SCHEMAS) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await applyShippedPgMigrations(pool, schema)
    }
    for (const damage of SCHEMA_DAMAGES) await pool.query(DAMAGE[damage](schemaFor(damage)))
  })
  afterAll(async () => {
    for (const schema of SCHEMAS) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  })

  defineFrameworkSchemaColumnsScenarios({
    database: "PostgreSQL",
    check: (damage, columns, datasourceKey) => createPgFrameworkSchemaCheck(pool, { schema: schemaFor(damage), columns, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    guard: (damage, columns, datasourceKey) => createPgSchemaGuard(pool, { schema: schemaFor(damage), columns, ...(datasourceKey === undefined ? {} : { datasourceKey }) }),
    differences: {
      droppedColumn: "missing columns: schedules.last_error",
      alteredType: "column types differ: jobs.priority",
      alteredNullability: "column nullability differs: schedules.last_error",
      droppedPrimaryKey: "primary keys differ: tag_generations",
      droppedTable: "missing tables: tag_generations",
    },
  })
})
