import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import { createDrizzlePgAuditRetention } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { defineAuditRetentionScenarios } from "../shared/auditRetention.js"

const SCHEMA = "df_audit_retention"
const audit = pgSchema(SCHEMA).table("audit", { id: text("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull(), action: text("action").notNull() })

describe("PostgreSQL audit retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.audit (id text PRIMARY KEY, created_at timestamptz NOT NULL, action text NOT NULL)`) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineAuditRetentionScenarios({
    label: "postgres",
    retention: createDrizzlePgAuditRetention(drizzle(pool) as never, audit),
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.audit`) },
    insert: async (id, ageMs) => { await pool.query(`INSERT INTO ${SCHEMA}.audit (id, created_at, action) VALUES ($1, now() - ($2 * interval '1 millisecond'), 'update')`, [id, ageMs]) },
    ids: async () => (await pool.query(`SELECT id FROM ${SCHEMA}.audit ORDER BY id`)).rows.map((row: { id: string }) => row.id),
  })
})
