import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { createDrizzlePgAuditRetention } from "@xonava/adapters/drizzle-pg"
import { createPgFrameworkSchema } from "@xonava/adapters/drizzle-pg/schema"
import { applyShippedPgMigrations } from "./frameworkMigrations.js"
import { pgCertificationUrl } from "./database.js"
import { defineAuditRetentionScenarios } from "../shared/auditRetention.js"

const SCHEMA = "df_audit_retention"
// The table is the shipped one: the reference migrations applied to a schema of their own, mapped with the adapter's Drizzle schema.
const { auditRecords: audit } = createPgFrameworkSchema({ schema: SCHEMA })

describe("PostgreSQL audit retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await applyShippedPgMigrations(pool, SCHEMA, ["audit"]) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineAuditRetentionScenarios({
    label: "postgres",
    retention: createDrizzlePgAuditRetention(drizzle(pool) as never, audit),
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.audit_records`) },
    insert: async (id, ageMs) => { await pool.query(`INSERT INTO ${SCHEMA}.audit_records (id, created_at, action, resource_type, resource_id, actor_id, actor_type) VALUES ($1, now() - ($2 * interval '1 millisecond'), 'update', 'item', 'item-1', 'actor-1', 'human')`, [id, ageMs]) },
    ids: async () => (await pool.query(`SELECT id FROM ${SCHEMA}.audit_records ORDER BY id`)).rows.map((row: { id: string }) => row.id),
  })
})
