import pg from "pg"
import { afterAll, beforeAll, describe } from "vitest"
import { drizzle } from "drizzle-orm/node-postgres"
import { pgSchema, text, timestamp } from "drizzle-orm/pg-core"
import type { OutboxDeliveryKey, OutboxDeliveryRecord } from "@xonava/core/events"
import { PgAtomicRecordBackend, createDrizzlePgOutboxStore, createDrizzlePgOutboxTableRetention } from "@xonava/adapters/drizzle-pg"
import { pgCertificationUrl } from "./database.js"
import { OUTBOX_RETENTION_SCOPE, defineOutboxTableRetentionScenarios } from "../shared/outboxTableRetention.js"

const SCHEMA = "df_outbox_retention"
const outbox = pgSchema(SCHEMA).table("outbox", { id: text("id").primaryKey(), idempotencyScope: text("idempotency_scope").notNull(), createdAt: timestamp("created_at", { withTimezone: true }).notNull() })

describe("PostgreSQL outbox table retention", () => {
  const pool = new pg.Pool({ connectionString: pgCertificationUrl(), max: 8 })
  const delivery = createDrizzlePgOutboxStore(new PgAtomicRecordBackend<OutboxDeliveryKey, OutboxDeliveryRecord>({ pool, table: `${SCHEMA}.delivery_records`, encodeKey: (key) => `${key.scopeId}:${key.messageId}` }))
  beforeAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}; CREATE TABLE ${SCHEMA}.outbox (id text PRIMARY KEY, idempotency_scope text NOT NULL, created_at timestamptz NOT NULL); CREATE TABLE ${SCHEMA}.delivery_records (record_key text PRIMARY KEY, record jsonb NOT NULL, revision bigint NOT NULL DEFAULT 0)`) })
  afterAll(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await pool.end() })
  defineOutboxTableRetentionScenarios({
    label: "postgres",
    retention: createDrizzlePgOutboxTableRetention(drizzle(pool) as never, outbox, { delivery }),
    delivery,
    reset: async () => { await pool.query(`TRUNCATE ${SCHEMA}.outbox, ${SCHEMA}.delivery_records`) },
    insert: async (id, ageMs) => { await pool.query(`INSERT INTO ${SCHEMA}.outbox (id, idempotency_scope, created_at) VALUES ($1, $2, now() - ($3 * interval '1 millisecond'))`, [id, OUTBOX_RETENTION_SCOPE, ageMs]) },
    ids: async () => (await pool.query(`SELECT id FROM ${SCHEMA}.outbox ORDER BY id`)).rows.map((row: { id: string }) => row.id),
  })
})
